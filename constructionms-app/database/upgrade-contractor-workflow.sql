-- Simpler roles. Run once in the Supabase SQL Editor before the app update is deployed. Safe to run again.
--
--   Contractor (was Supervisor): raises material requests, receives materials from the store,
--     records use, asks for transfers and petty cash.
--   CEO: approves material requests, purchase orders and payments, and can record a payment himself.
--   Finance Officer: places purchase orders, records and matches supplier invoices, pays once the
--     CEO approves.
--   Storekeeper: receives deliveries, issues to the Contractor, counts stock.
--   Procurement Officer: no longer used. Engineer: kept, but no step waits for him.
--
-- The database checks who may do each step through one function. After this script a step meant for
-- the Foreman also accepts the Contractor, a step meant for the Supervisor is the CEO's, and a step
-- meant for the Procurement Officer is the Finance Officer's. The CEO may also approve opening stock
-- he verified himself.
BEGIN;

DO $check$
BEGIN
    IF EXISTS (SELECT 1 FROM "Roles" WHERE "RoleName" = 'Supervisor')
       AND EXISTS (SELECT 1 FROM "Roles" WHERE "RoleName" = 'Contractor') THEN
        RAISE EXCEPTION 'Both a Supervisor and a Contractor role exist. Resolve that before running this script.';
    END IF;
END
$check$;

UPDATE "Roles" SET "RoleName" = 'Contractor' WHERE "RoleName" = 'Supervisor';

UPDATE "Roles" SET "Description" = CASE "RoleName"
    WHEN 'Contractor' THEN 'Raises material requests, receives materials from the store, records use, asks for transfers and petty cash'
    WHEN 'CEO' THEN 'Approves material requests, purchase orders and payments, and can record payments'
    WHEN 'Finance Officer' THEN 'Places purchase orders, records and matches supplier invoices, and pays once the CEO approves'
    WHEN 'Storekeeper' THEN 'Receives deliveries, issues materials to the Contractor and counts stock'
    WHEN 'Procurement Officer' THEN 'No longer used; buying is done by the Finance Officer'
    WHEN 'Engineer' THEN 'Not part of the current flow'
    WHEN 'Foreman' THEN 'Not part of the current flow; the Contractor raises requests'
    ELSE "Description" END
WHERE "RoleName" IN ('Contractor', 'CEO', 'Finance Officer', 'Storekeeper', 'Procurement Officer', 'Engineer', 'Foreman');

CREATE OR REPLACE FUNCTION constructionms_actor_has_project_role(
    actor_user_id integer,
    expected_role text,
    project_id integer)
RETURNS boolean AS $$
    SELECT EXISTS (
        SELECT 1
        FROM "Users" actor
        JOIN "Roles" role ON role."Id" = actor."RoleId"
        WHERE actor."Id" = actor_user_id
          AND actor."IsActive"
          AND (
            role."RoleName" = 'Administrator'
            OR (
                role."RoleName" = ANY (CASE expected_role
                    WHEN 'Foreman' THEN ARRAY['Foreman', 'Contractor']
                    WHEN 'Supervisor' THEN ARRAY['CEO']
                    WHEN 'Procurement Officer' THEN ARRAY['Finance Officer']
                    ELSE ARRAY[expected_role] END)
                AND (
                    role."RoleName" = 'CEO'
                    OR EXISTS (
                        SELECT 1
                        FROM "UserProjectAssignments" assignment
                        WHERE assignment."UserId" = actor_user_id
                          AND assignment."ProjectId" = project_id
                          AND assignment."IsActive"
                    )
                )
            )
          )
    );
$$ LANGUAGE sql STABLE;

-- Opening stock: the CEO now verifies and approves in one step, so the approver may be the verifier.
-- The person who sent the stock still cannot approve it.
CREATE OR REPLACE FUNCTION constructionms_validate_opening_position_consistency()
RETURNS trigger AS $$
DECLARE
    batch_id bigint;
    batch_record record;
    inventory_line_count integer;
    cash_line_count integer;
    verification_outcome text;
    verification_actor integer;
    verification_at timestamp with time zone;
    decision_outcome text;
    decision_actor integer;
    decision_at timestamp with time zone;
    posting_actor integer;
    posting_at timestamp with time zone;
    opening_ledger_count integer;
BEGIN
    IF TG_TABLE_NAME = 'OpeningPositionBatches' THEN
        batch_id := NEW."Id";
    ELSIF TG_TABLE_NAME IN (
        'OpeningPositionVerifications',
        'OpeningPositionDecisions',
        'OpeningPositionPostings') THEN
        batch_id := NEW."OpeningPositionBatchId";
    ELSIF TG_TABLE_NAME = 'StockLedgerEntries' THEN
        IF NEW."MovementType" IS DISTINCT FROM 'OpeningBalance'
           OR NEW."ReferenceType" IS DISTINCT FROM 'OpeningPosition' THEN
            RETURN NULL;
        END IF;
        batch_id := NEW."ReferenceId";
    ELSIF TG_TABLE_NAME = 'CashLedgerEntries' THEN
        IF NEW."EntryType" IS DISTINCT FROM 'OpeningBalance'
           OR NEW."ReferenceType" IS DISTINCT FROM 'OpeningPosition' THEN
            RETURN NULL;
        END IF;
        batch_id := NEW."ReferenceId";
    ELSE
        RETURN NULL;
    END IF;

    SELECT * INTO batch_record
    FROM "OpeningPositionBatches"
    WHERE "Id" = batch_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Opening-position source for control record was not found';
    END IF;

    SELECT COUNT(*) INTO inventory_line_count
    FROM "OpeningInventoryLines"
    WHERE "OpeningPositionBatchId" = batch_id;
    SELECT COUNT(*) INTO cash_line_count
    FROM "OpeningCashLines"
    WHERE "OpeningPositionBatchId" = batch_id;

    IF (batch_record."PositionType" = 'Inventory'
            AND (inventory_line_count = 0 OR cash_line_count <> 0))
       OR (batch_record."PositionType" = 'Cash'
            AND (cash_line_count = 0 OR inventory_line_count <> 0)) THEN
        RAISE EXCEPTION 'Opening-position lines do not match the batch type';
    END IF;

    SELECT "Outcome", "VerifiedByUserId", "VerifiedAt"
    INTO verification_outcome, verification_actor, verification_at
    FROM "OpeningPositionVerifications"
    WHERE "OpeningPositionBatchId" = batch_id;
    SELECT "Outcome", "DecidedByUserId", "DecidedAt"
    INTO decision_outcome, decision_actor, decision_at
    FROM "OpeningPositionDecisions"
    WHERE "OpeningPositionBatchId" = batch_id;
    SELECT "PostedByUserId", "PostedAt"
    INTO posting_actor, posting_at
    FROM "OpeningPositionPostings"
    WHERE "OpeningPositionBatchId" = batch_id;

    IF verification_actor IS NOT NULL
       AND (
            verification_actor = batch_record."SubmittedByUserId"
            OR verification_at < batch_record."SubmittedAt"
       ) THEN
        RAISE EXCEPTION 'Opening-position verification is not independent or authorized';
    END IF;
    IF TG_TABLE_NAME = 'OpeningPositionVerifications' THEN
        IF NOT constructionms_actor_has_project_role(
            verification_actor, 'Supervisor', batch_record."ProjectId") THEN
            RAISE EXCEPTION 'Opening-position verifier is not active in the required project role';
        END IF;
    END IF;
    IF decision_actor IS NOT NULL
       AND (
            decision_actor = batch_record."SubmittedByUserId"
            OR decision_at < COALESCE(verification_at, batch_record."SubmittedAt")
       ) THEN
        RAISE EXCEPTION 'Opening-position submitter cannot verify or approve the same batch';
    END IF;
    IF TG_TABLE_NAME = 'OpeningPositionDecisions' THEN
        IF NOT constructionms_actor_has_project_role(
            decision_actor, 'CEO', batch_record."ProjectId") THEN
            RAISE EXCEPTION 'Opening-position decision actor is not active in the required project role';
        END IF;
    END IF;

    IF batch_record."Status" = 'AwaitingVerification' THEN
        IF batch_record."PositionType" <> 'Inventory'
           OR verification_outcome IS NOT NULL
           OR decision_outcome IS NOT NULL
           OR posting_actor IS NOT NULL THEN
            RAISE EXCEPTION 'Opening-position verification state is inconsistent';
        END IF;
    ELSIF batch_record."Status" = 'AwaitingApproval' THEN
        IF decision_outcome IS NOT NULL OR posting_actor IS NOT NULL
           OR (batch_record."PositionType" = 'Inventory' AND verification_outcome IS DISTINCT FROM 'Verified')
           OR (batch_record."PositionType" = 'Cash' AND verification_outcome IS NOT NULL) THEN
            RAISE EXCEPTION 'Opening-position approval state is inconsistent';
        END IF;
    ELSIF batch_record."Status" = 'Approved' THEN
        IF decision_outcome IS DISTINCT FROM 'Approved'
           OR posting_actor IS DISTINCT FROM decision_actor
           OR posting_at IS DISTINCT FROM decision_at
           OR (batch_record."PositionType" = 'Inventory' AND verification_outcome IS DISTINCT FROM 'Verified')
           OR (batch_record."PositionType" = 'Cash' AND verification_outcome IS NOT NULL) THEN
            RAISE EXCEPTION 'Approved opening position is missing its verification, decision, or posting';
        END IF;
    ELSIF batch_record."Status" = 'Rejected' THEN
        IF posting_actor IS NOT NULL OR NOT COALESCE((
            (batch_record."PositionType" = 'Inventory' AND (
                verification_outcome = 'Rejected'
                OR (verification_outcome = 'Verified' AND decision_outcome = 'Rejected')
            ))
            OR (batch_record."PositionType" = 'Cash' AND decision_outcome = 'Rejected')
        ), FALSE) THEN
            RAISE EXCEPTION 'Rejected opening position is missing its matching decision';
        END IF;
    END IF;

    IF batch_record."PositionType" = 'Inventory' THEN
        SELECT COUNT(*) INTO opening_ledger_count
        FROM "StockLedgerEntries"
        WHERE "MovementType" = 'OpeningBalance'
          AND "ReferenceType" = 'OpeningPosition'
          AND "ReferenceId" = batch_id;
        IF batch_record."Status" = 'Approved' AND (
            opening_ledger_count <> inventory_line_count
            OR EXISTS (
                SELECT 1
                FROM "OpeningInventoryLines" line
                WHERE line."OpeningPositionBatchId" = batch_id
                  AND 1 <> (
                    SELECT COUNT(*)
                    FROM "StockLedgerEntries" ledger
                    WHERE ledger."MovementType" = 'OpeningBalance'
                      AND ledger."ReferenceType" = 'OpeningPosition'
                      AND ledger."ReferenceId" = batch_id
                      AND ledger."ProjectId" = batch_record."ProjectId"
                      AND ledger."MaterialId" = line."MaterialId"
                      AND ledger."QuantityDelta" = line."Quantity"
                      AND ledger."BalanceAfter" = line."Quantity"
                      AND ledger."ReferenceNumber" = batch_record."BatchNumber"
                      AND ledger."ActorUserId" = decision_actor
                      AND ledger."OccurredAt" = decision_at
                  )
            )
        ) THEN
            RAISE EXCEPTION 'Approved opening stock is missing an exact ledger posting';
        ELSIF batch_record."Status" <> 'Approved' AND opening_ledger_count <> 0 THEN
            RAISE EXCEPTION 'Unapproved opening stock cannot have ledger postings';
        END IF;
    ELSE
        SELECT COUNT(*) INTO opening_ledger_count
        FROM "CashLedgerEntries"
        WHERE "EntryType" = 'OpeningBalance'
          AND "ReferenceType" = 'OpeningPosition'
          AND "ReferenceId" = batch_id;
        IF batch_record."Status" = 'Approved' AND (
            opening_ledger_count <> cash_line_count
            OR EXISTS (
                SELECT 1
                FROM "OpeningCashLines" line
                WHERE line."OpeningPositionBatchId" = batch_id
                  AND 1 <> (
                    SELECT COUNT(*)
                    FROM "CashLedgerEntries" ledger
                    JOIN "CashAccounts" account
                      ON account."Id" = ledger."CashAccountId"
                    WHERE ledger."EntryType" = 'OpeningBalance'
                      AND ledger."ReferenceType" = 'OpeningPosition'
                      AND ledger."ReferenceId" = batch_id
                      AND ledger."ProjectId" = batch_record."ProjectId"
                      AND account."ProjectId" = batch_record."ProjectId"
                      AND lower(btrim(account."Name")) = lower(btrim(line."AccountName"))
                      AND ledger."AmountDelta" = line."Amount"
                      AND ledger."BalanceAfter" = line."Amount"
                      AND ledger."ReferenceNumber" = batch_record."BatchNumber"
                      AND ledger."PostedByUserId" = decision_actor
                      AND ledger."PostedAt" = decision_at
                  )
            )
        ) THEN
            RAISE EXCEPTION 'Approved opening cash is missing an exact ledger posting';
        ELSIF batch_record."Status" <> 'Approved' AND opening_ledger_count <> 0 THEN
            RAISE EXCEPTION 'Unapproved opening cash cannot have ledger postings';
        END IF;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

COMMIT;

-- Report (shown in the SQL Editor results).
SELECT 'Role' AS item, r."RoleName" AS name, count(u."Id") FILTER (WHERE u."IsActive")::int AS active_users
FROM "Roles" r LEFT JOIN "Users" u ON u."RoleId" = r."Id"
GROUP BY r."Id", r."RoleName"
UNION ALL
SELECT 'Still a Procurement Officer: give them another role in Team access', u."FullName", 1
FROM "Users" u JOIN "Roles" r ON r."Id" = u."RoleId"
WHERE r."RoleName" = 'Procurement Officer' AND u."IsActive"
ORDER BY 1, 2;
