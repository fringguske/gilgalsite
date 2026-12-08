-- Top-ups from the budget no longer wait for the CEO: the Finance Officer records the money released into a
-- cash account and it is posted at once ("Released"), within what is left of the building's budget. The CEO is
-- told about every one. Top-ups already waiting keep their approval step.
-- Run once in the Supabase SQL Editor before the app update is deployed. Safe to run again.
-- Needs upgrade-cash-top-ups-and-mpesa.sql.
BEGIN;

SET LOCAL search_path TO public;

ALTER TABLE "CashTopUps" DROP CONSTRAINT IF EXISTS "CK_CashTopUps_Status";
ALTER TABLE "CashTopUps" ADD CONSTRAINT "CK_CashTopUps_Status"
    CHECK ("Status" IN ('AwaitingApproval', 'Approved', 'Rejected', 'Released'));

-- Approved or declined by someone other than the recorder; or released by the Finance Officer when recorded.
ALTER TABLE "CashTopUps" DROP CONSTRAINT IF EXISTS "CK_CashTopUps_Decision";
ALTER TABLE "CashTopUps" ADD CONSTRAINT "CK_CashTopUps_Decision" CHECK (
    ("Status" = 'AwaitingApproval' AND "DecidedByUserId" IS NULL AND "DecidedAt" IS NULL)
    OR ("Status" IN ('Approved', 'Rejected') AND "DecidedByUserId" IS NOT NULL AND "DecidedAt" IS NOT NULL
        AND "DecidedByUserId" <> "RequestedByUserId" AND "DecidedAt" >= "RequestedAt")
    OR ("Status" = 'Released' AND "DecidedByUserId" = "RequestedByUserId" AND "DecidedAt" = "RequestedAt"));

-- A released top-up is final when recorded; one waiting is decided once. Nothing is changed or deleted after.
CREATE OR REPLACE FUNCTION constructionms_guard_cash_top_up()
RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Cash top-ups cannot be deleted';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW."Status" NOT IN ('AwaitingApproval', 'Released') THEN
            RAISE EXCEPTION 'A cash top-up starts waiting for approval or released';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD."Status" <> 'AwaitingApproval' OR NEW."Status" NOT IN ('Approved', 'Rejected') THEN
        RAISE EXCEPTION 'Cash top-up status transition is invalid';
    END IF;
    IF NEW."TopUpNumber" IS DISTINCT FROM OLD."TopUpNumber"
       OR NEW."ProjectId" IS DISTINCT FROM OLD."ProjectId"
       OR NEW."CashAccountName" IS DISTINCT FROM OLD."CashAccountName"
       OR NEW."Amount" IS DISTINCT FROM OLD."Amount"
       OR NEW."Method" IS DISTINCT FROM OLD."Method"
       OR NEW."ExternalReference" IS DISTINCT FROM OLD."ExternalReference"
       OR NEW."Notes" IS DISTINCT FROM OLD."Notes"
       OR NEW."RequestedByUserId" IS DISTINCT FROM OLD."RequestedByUserId"
       OR NEW."RequestedAt" IS DISTINCT FROM OLD."RequestedAt" THEN
        RAISE EXCEPTION 'A cash top-up cannot be changed once recorded';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Every cashbook line must match the record it comes from; money released from the budget may now come from a
-- released top-up as well as an approved one.
CREATE OR REPLACE FUNCTION constructionms_validate_cash_account_projection()
RETURNS trigger AS $$
DECLARE
    cash_account_id bigint;
    account_record record;
    ledger_project_id integer;
    ledger_balance numeric(18,2);
    ledger_posted_at timestamp with time zone;
    source_project_id integer;
    source_amount numeric(18,2);
    source_actor integer;
    source_at timestamp with time zone;
    source_number text;
    source_account_name text;
    source_count integer;
    source_found boolean;
BEGIN
    IF TG_TABLE_NAME = 'CashAccounts' THEN
        cash_account_id := NEW."Id";
    ELSIF TG_TABLE_NAME = 'CashLedgerEntries' THEN
        cash_account_id := NEW."CashAccountId";
    ELSE
        RETURN NULL;
    END IF;

    SELECT * INTO account_record
    FROM "CashAccounts"
    WHERE "Id" = cash_account_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Cash account for ledger entry was not found';
    END IF;
    IF EXISTS (
        WITH ordered AS (
            SELECT ledger."Id", ledger."ProjectId", ledger."AmountDelta",
                   ledger."BalanceAfter", ledger."PostedAt",
                   lag(ledger."BalanceAfter") OVER (ORDER BY ledger."Id") AS prior_balance,
                   lag(ledger."PostedAt") OVER (ORDER BY ledger."Id") AS prior_posted_at
            FROM "CashLedgerEntries" ledger
            WHERE ledger."CashAccountId" = cash_account_id
        )
        SELECT 1 FROM ordered ledger
        WHERE ledger."ProjectId" <> account_record."ProjectId"
           OR ledger."BalanceAfter"
                <> COALESCE(ledger.prior_balance, 0) + ledger."AmountDelta"
           OR (ledger.prior_posted_at IS NOT NULL
               AND ledger."PostedAt" < ledger.prior_posted_at)
    ) THEN
        RAISE EXCEPTION 'Cash ledger is not a continuous project-scoped running balance';
    END IF;

    SELECT "ProjectId", "BalanceAfter", "PostedAt"
    INTO ledger_project_id, ledger_balance, ledger_posted_at
    FROM "CashLedgerEntries"
    WHERE "CashAccountId" = cash_account_id
    ORDER BY "Id" DESC
    LIMIT 1;
    IF NOT FOUND
       OR ledger_project_id <> account_record."ProjectId"
       OR ledger_balance <> account_record."Balance"
       OR ledger_posted_at <> account_record."UpdatedAt" THEN
        RAISE EXCEPTION 'Cash-account balance must equal its latest immutable ledger entry';
    END IF;

    IF TG_TABLE_NAME = 'CashLedgerEntries' THEN
        IF NEW."EntryType" = 'OpeningBalance' THEN
            IF NEW."ReferenceType" <> 'OpeningPosition' THEN
                RAISE EXCEPTION 'Opening cash entry has an invalid source type';
            END IF;
        ELSIF NEW."EntryType" = 'ControlledCorrection' THEN
            IF NEW."ReferenceType" <> 'ControlledCorrection' THEN
                RAISE EXCEPTION 'Cash correction entry has an invalid source type';
            END IF;
        ELSIF NEW."EntryType" = 'SupplierPayment'
              AND NEW."ReferenceType" = 'Payment' THEN
            SELECT invoice."ProjectId", -payment."Amount", payment."PaidByUserId",
                   payment."PaidAt", payment."PaymentNumber"
            INTO source_project_id, source_amount, source_actor, source_at, source_number
            FROM "Payments" payment
            JOIN "PaymentAuthorizations" payment_authorization
              ON payment_authorization."Id" = payment."PaymentAuthorizationId"
            JOIN "SupplierInvoices" invoice
              ON invoice."Id" = payment_authorization."SupplierInvoiceId"
            WHERE payment."Id" = NEW."ReferenceId";
            source_found := FOUND;
            SELECT COUNT(*) INTO source_count
            FROM "CashLedgerEntries"
            WHERE "EntryType" = 'SupplierPayment'
              AND "ReferenceType" = 'Payment'
              AND "ReferenceId" = NEW."ReferenceId";
            IF NOT source_found OR source_count <> 1
               OR NEW."ProjectId" <> source_project_id
               OR NEW."AmountDelta" <> source_amount
               OR NEW."PostedByUserId" <> source_actor
               OR NEW."PostedAt" <> source_at
               OR NEW."ReferenceNumber" <> source_number THEN
                RAISE EXCEPTION 'Supplier-payment cash entry does not match its payment';
            END IF;
        ELSIF NEW."EntryType" = 'PettyCashDisbursement'
              AND NEW."ReferenceType" = 'PettyCashDisbursement' THEN
            SELECT request."ProjectId", -disbursement."Amount",
                   disbursement."DisbursedByUserId", disbursement."DisbursedAt",
                   disbursement."DisbursementNumber"
            INTO source_project_id, source_amount, source_actor, source_at, source_number
            FROM "PettyCashDisbursements" disbursement
            JOIN "PettyCashRequests" request
              ON request."Id" = disbursement."PettyCashRequestId"
            WHERE disbursement."Id" = NEW."ReferenceId";
            source_found := FOUND;
            SELECT COUNT(*) INTO source_count
            FROM "CashLedgerEntries"
            WHERE "EntryType" = 'PettyCashDisbursement'
              AND "ReferenceType" = 'PettyCashDisbursement'
              AND "ReferenceId" = NEW."ReferenceId";
            IF NOT source_found OR source_count <> 1
               OR NEW."ProjectId" <> source_project_id
               OR NEW."AmountDelta" <> source_amount
               OR NEW."PostedByUserId" <> source_actor
               OR NEW."PostedAt" <> source_at
               OR NEW."ReferenceNumber" <> source_number THEN
                RAISE EXCEPTION 'Petty-cash entry does not match its disbursement';
            END IF;
        ELSIF NEW."EntryType" = 'CashReturn'
              AND NEW."ReferenceType" = 'PettyCashReconciliation' THEN
            SELECT request."ProjectId", reconciliation."AmountReturned",
                   reconciliation."ReviewedByUserId", reconciliation."ReviewedAt",
                   reconciliation."ReconciliationNumber"
            INTO source_project_id, source_amount, source_actor, source_at, source_number
            FROM "PettyCashReconciliations" reconciliation
            JOIN "PettyCashRequests" request
              ON request."Id" = reconciliation."PettyCashRequestId"
            WHERE reconciliation."Id" = NEW."ReferenceId"
              AND reconciliation."Status" = 'Approved'
              AND reconciliation."AmountReturned" > 0;
            source_found := FOUND;
            SELECT COUNT(*) INTO source_count
            FROM "CashLedgerEntries"
            WHERE "EntryType" = 'CashReturn'
              AND "ReferenceType" = 'PettyCashReconciliation'
              AND "ReferenceId" = NEW."ReferenceId";
            IF NOT source_found OR source_count <> 1
               OR NEW."ProjectId" <> source_project_id
               OR NEW."AmountDelta" <> source_amount
               OR NEW."PostedByUserId" <> source_actor
               OR NEW."PostedAt" <> source_at
               OR NEW."ReferenceNumber" <> source_number THEN
                RAISE EXCEPTION 'Cash-return entry does not match its approved petty-cash reconciliation';
            END IF;
        ELSIF NEW."EntryType" = 'BudgetRelease'
              AND NEW."ReferenceType" = 'CashTopUp' THEN
            SELECT top_up."ProjectId", top_up."Amount", top_up."DecidedByUserId",
                   top_up."DecidedAt", top_up."TopUpNumber", top_up."CashAccountName"
            INTO source_project_id, source_amount, source_actor, source_at, source_number, source_account_name
            FROM "CashTopUps" top_up
            WHERE top_up."Id" = NEW."ReferenceId"
              AND top_up."Status" IN ('Approved', 'Released');
            source_found := FOUND;
            SELECT COUNT(*) INTO source_count
            FROM "CashLedgerEntries"
            WHERE "EntryType" = 'BudgetRelease'
              AND "ReferenceType" = 'CashTopUp'
              AND "ReferenceId" = NEW."ReferenceId";
            IF NOT source_found OR source_count <> 1
               OR NEW."ProjectId" <> source_project_id
               OR NEW."AmountDelta" <> source_amount
               OR NEW."PostedByUserId" <> source_actor
               OR NEW."PostedAt" <> source_at
               OR NEW."ReferenceNumber" <> source_number
               OR lower(btrim(account_record."Name")) <> lower(btrim(source_account_name)) THEN
                RAISE EXCEPTION 'Budget-release cash entry does not match its top-up';
            END IF;
        ELSIF NEW."EntryType" = 'TransactionCost'
              AND NEW."ReferenceType" = 'Payment' THEN
            SELECT invoice."ProjectId", -payment."TransactionCost", payment."PaidByUserId",
                   payment."PaidAt", payment."PaymentNumber"
            INTO source_project_id, source_amount, source_actor, source_at, source_number
            FROM "Payments" payment
            JOIN "PaymentAuthorizations" payment_authorization
              ON payment_authorization."Id" = payment."PaymentAuthorizationId"
            JOIN "SupplierInvoices" invoice
              ON invoice."Id" = payment_authorization."SupplierInvoiceId"
            WHERE payment."Id" = NEW."ReferenceId"
              AND payment."TransactionCost" > 0;
            source_found := FOUND;
            SELECT COUNT(*) INTO source_count
            FROM "CashLedgerEntries"
            WHERE "EntryType" = 'TransactionCost'
              AND "ReferenceType" = 'Payment'
              AND "ReferenceId" = NEW."ReferenceId";
            IF NOT source_found OR source_count <> 1
               OR NEW."ProjectId" <> source_project_id
               OR NEW."AmountDelta" <> source_amount
               OR NEW."PostedByUserId" <> source_actor
               OR NEW."PostedAt" <> source_at
               OR NEW."ReferenceNumber" <> source_number THEN
                RAISE EXCEPTION 'Transaction-cost cash entry does not match its payment';
            END IF;
        ELSIF NEW."EntryType" = 'TransactionCost'
              AND NEW."ReferenceType" = 'PettyCashDisbursement' THEN
            SELECT request."ProjectId", -disbursement."TransactionCost",
                   disbursement."DisbursedByUserId", disbursement."DisbursedAt",
                   disbursement."DisbursementNumber"
            INTO source_project_id, source_amount, source_actor, source_at, source_number
            FROM "PettyCashDisbursements" disbursement
            JOIN "PettyCashRequests" request
              ON request."Id" = disbursement."PettyCashRequestId"
            WHERE disbursement."Id" = NEW."ReferenceId"
              AND disbursement."TransactionCost" > 0;
            source_found := FOUND;
            SELECT COUNT(*) INTO source_count
            FROM "CashLedgerEntries"
            WHERE "EntryType" = 'TransactionCost'
              AND "ReferenceType" = 'PettyCashDisbursement'
              AND "ReferenceId" = NEW."ReferenceId";
            IF NOT source_found OR source_count <> 1
               OR NEW."ProjectId" <> source_project_id
               OR NEW."AmountDelta" <> source_amount
               OR NEW."PostedByUserId" <> source_actor
               OR NEW."PostedAt" <> source_at
               OR NEW."ReferenceNumber" <> source_number THEN
                RAISE EXCEPTION 'Transaction-cost cash entry does not match its petty-cash handover';
            END IF;
        ELSE
            RAISE EXCEPTION 'Cash-ledger entry type and source type are inconsistent';
        END IF;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DO $revoke$
DECLARE
    api_role text;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated']
    LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON FUNCTION constructionms_guard_cash_top_up() FROM %I', api_role);
            EXECUTE format('REVOKE ALL ON FUNCTION constructionms_validate_cash_account_projection() FROM %I', api_role);
        END IF;
    END LOOP;
END
$revoke$;

COMMIT;
