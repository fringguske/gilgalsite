-- Lorry loads: ballast, blocks, sand and anything else measured in tonnes can be asked for in trips.
-- The Contractor asks for e.g. 2 trips; the Finance Officer orders 2 trips priced per trip or per tonne; the
-- Storekeeper records the trips that arrived and the tonnes on their delivery notes (that is what goes into
-- stock); the Finance Officer records the tonnes on the invoice, and any difference is shown to the CEO.
-- Run once in the Supabase SQL Editor before the app update is deployed. Safe to run again. Changes no data.
BEGIN;

SET LOCAL search_path TO public;

-- 1. The request: "Trips" when asked for in trips (a whole number of them); empty means the material's own unit.
ALTER TABLE "Requisitions" ADD COLUMN IF NOT EXISTS "QuantityUnit" varchar(10);
ALTER TABLE "Requisitions" DROP CONSTRAINT IF EXISTS "CK_Requisitions_QuantityUnit";
ALTER TABLE "Requisitions" ADD CONSTRAINT "CK_Requisitions_QuantityUnit" CHECK (
    "QuantityUnit" IS NULL
    OR ("QuantityUnit" = 'Trips' AND "Quantity" >= 1 AND "Quantity" = trunc("Quantity")));

-- Once decided, the unit of a request cannot change: orders, deliveries and invoices follow it.
CREATE OR REPLACE FUNCTION constructionms_guard_requisition_quantity_unit() RETURNS trigger AS $$
BEGIN
    IF NEW."QuantityUnit" IS DISTINCT FROM OLD."QuantityUnit" AND OLD."Status" IN ('Approved', 'Rejected') THEN
        RAISE EXCEPTION 'The unit of a decided request cannot change';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "TR_Requisitions_QuantityUnitFixed" ON "Requisitions";
CREATE TRIGGER "TR_Requisitions_QuantityUnitFixed" BEFORE UPDATE OF "QuantityUnit" ON "Requisitions"
    FOR EACH ROW EXECUTE FUNCTION constructionms_guard_requisition_quantity_unit();

-- 2. The agreed price: per trip, or per tonne with the tonnes a trip is expected to carry. The order's unit
--    price stays a price per trip (the estimate, for per tonne), so order totals and budgets work as before.
ALTER TABLE "SupplierQuotes" ADD COLUMN IF NOT EXISTS "PriceBasis" varchar(10);
ALTER TABLE "SupplierQuotes" ADD COLUMN IF NOT EXISTS "PricePerTonne" numeric(18,2);
ALTER TABLE "SupplierQuotes" ADD COLUMN IF NOT EXISTS "EstimatedTonnesPerTrip" numeric(18,3);
ALTER TABLE "SupplierQuotes" DROP CONSTRAINT IF EXISTS "CK_SupplierQuotes_PriceBasis";
ALTER TABLE "SupplierQuotes" ADD CONSTRAINT "CK_SupplierQuotes_PriceBasis" CHECK (
    ("PriceBasis" IS NULL AND "PricePerTonne" IS NULL AND "EstimatedTonnesPerTrip" IS NULL)
    OR ("PriceBasis" = 'PerTrip' AND "PricePerTonne" IS NULL AND "EstimatedTonnesPerTrip" IS NULL)
    OR ("PriceBasis" = 'PerTonne' AND "PricePerTonne" > 0 AND "EstimatedTonnesPerTrip" > 0
        AND "UnitPrice" = round("PricePerTonne" * "EstimatedTonnesPerTrip", 2)));

-- 3. The delivery: the tonnes on the delivery notes of the trips accepted. These go into stock.
ALTER TABLE "GoodsReceipts" ADD COLUMN IF NOT EXISTS "AcceptedTonnes" numeric(18,3);
ALTER TABLE "GoodsReceipts" DROP CONSTRAINT IF EXISTS "CK_GoodsReceipts_AcceptedTonnes";
ALTER TABLE "GoodsReceipts" ADD CONSTRAINT "CK_GoodsReceipts_AcceptedTonnes" CHECK (
    "AcceptedTonnes" IS NULL OR ("AcceptedTonnes" > 0 AND "AcceptedQuantity" > 0));

CREATE OR REPLACE FUNCTION constructionms_validate_goods_receipt_tonnes() RETURNS trigger AS $$
DECLARE
    by_trip boolean;
BEGIN
    SELECT requisition."QuantityUnit" = 'Trips' INTO by_trip
    FROM "PurchaseOrderLines" line
    JOIN "Requisitions" requisition ON requisition."Id" = line."RequisitionId"
    WHERE line."Id" = NEW."PurchaseOrderLineId";
    IF COALESCE(by_trip, FALSE) THEN
        IF NEW."DeliveredQuantity" <> trunc(NEW."DeliveredQuantity") OR NEW."AcceptedQuantity" <> trunc(NEW."AcceptedQuantity") THEN
            RAISE EXCEPTION 'Trips are counted in whole trips';
        END IF;
        IF NEW."AcceptedQuantity" > 0 AND NEW."AcceptedTonnes" IS NULL THEN
            RAISE EXCEPTION 'Trips accepted into the store need the tonnes on their delivery notes';
        END IF;
    ELSIF NEW."AcceptedTonnes" IS NOT NULL THEN
        RAISE EXCEPTION 'Tonnes are recorded only for deliveries ordered in trips';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "TR_GoodsReceipts_Tonnes" ON "GoodsReceipts";
CREATE TRIGGER "TR_GoodsReceipts_Tonnes" BEFORE INSERT ON "GoodsReceipts"
    FOR EACH ROW EXECUTE FUNCTION constructionms_validate_goods_receipt_tonnes();

-- 4. The invoice: the tonnes it charges for, and the price per tonne when the order was priced per tonne.
ALTER TABLE "SupplierInvoices" ADD COLUMN IF NOT EXISTS "Tonnes" numeric(18,3);
ALTER TABLE "SupplierInvoices" ADD COLUMN IF NOT EXISTS "PricePerTonne" numeric(18,2);
ALTER TABLE "SupplierInvoices" DROP CONSTRAINT IF EXISTS "CK_SupplierInvoices_Tonnes";
ALTER TABLE "SupplierInvoices" ADD CONSTRAINT "CK_SupplierInvoices_Tonnes" CHECK (
    ("Tonnes" IS NULL OR "Tonnes" > 0)
    AND ("PricePerTonne" IS NULL OR ("PricePerTonne" > 0 AND "Tonnes" IS NOT NULL)));

DROP TRIGGER IF EXISTS "TR_SupplierInvoices_SourceImmutable" ON "SupplierInvoices";
CREATE TRIGGER "TR_SupplierInvoices_SourceImmutable"
    BEFORE UPDATE OF "InvoiceNumber", "PurchaseOrderId", "ProjectId", "SupplierId",
        "Quantity", "UnitPrice", "Amount", "DocumentReference", "CapturedByUserId", "CapturedAt",
        "Tonnes", "PricePerTonne"
    ON "SupplierInvoices"
    FOR EACH ROW EXECUTE FUNCTION constructionms_reject_evidence_mutation();

-- 5. Same hardening as every other function: not callable through the Data API.
DO $revoke$
DECLARE
    api_role text;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated']
    LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON FUNCTION constructionms_guard_requisition_quantity_unit() FROM %I', api_role);
            EXECUTE format('REVOKE ALL ON FUNCTION constructionms_validate_goods_receipt_tonnes() FROM %I', api_role);
        END IF;
    END LOOP;
END
$revoke$;

COMMIT;
