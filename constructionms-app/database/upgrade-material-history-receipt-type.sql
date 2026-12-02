-- Existing Supabase projects: run this file once in SQL Editor before deploying the app.
-- Requires upgrade-material-history-v2.sql. Safe to run again.
--
-- 1. Adds an optional receipt type to material history records.
-- 2. Fills in "Delivery note" for active records imported from delivery-note rows of the
--    paper register (their notes say "Document: ... delivery note"). Only blank receipt
--    types are filled, so a type already chosen by hand is never overwritten. No record
--    is deleted, and each filled record keeps a before/after copy in its change history.
BEGIN;
SET LOCAL search_path TO public;

ALTER TABLE "HistoricalMaterialEntries" ADD COLUMN IF NOT EXISTS "ReceiptType" varchar(30);
ALTER TABLE "HistoricalMaterialEntries" DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_ReceiptType";
ALTER TABLE "HistoricalMaterialEntries" ADD CONSTRAINT "CK_HistoricalMaterialEntries_ReceiptType"
    CHECK ("ReceiptType" IS NULL OR "ReceiptType" IN ('Sales receipt', 'Invoice receipt', 'Delivery note'));

WITH ceo AS (
    SELECT u."Id"
    FROM "Users" u
    JOIN "Roles" r ON r."Id" = u."RoleId"
    WHERE r."RoleName" = 'CEO' AND u."IsActive"
    ORDER BY u."Id"
    LIMIT 1
)
UPDATE "HistoricalMaterialEntries" entry SET
    "ReceiptType" = 'Delivery note',
    "UpdatedAt" = clock_timestamp(),
    "UpdatedByUserId" = COALESCE((SELECT "Id" FROM ceo), entry."RecordedByUserId"),
    "UpdatedRole" = CASE WHEN EXISTS (SELECT 1 FROM ceo) THEN 'CEO' ELSE entry."RecordedRole" END,
    "ChangeReason" = 'Receipt type filled in from the paper register: delivery note'
WHERE entry."ReceiptType" IS NULL
  AND entry."VoidedAt" IS NULL
  AND entry."Notes" ~* 'Document:[^;]*delivery note';

SELECT count(*) FILTER (WHERE "ReceiptType" = 'Delivery note') AS "Delivery note",
       count(*) FILTER (WHERE "ReceiptType" = 'Invoice receipt') AS "Invoice receipt",
       count(*) FILTER (WHERE "ReceiptType" = 'Sales receipt') AS "Sales receipt",
       count(*) FILTER (WHERE "ReceiptType" IS NULL) AS "Not recorded"
FROM "HistoricalMaterialEntries"
WHERE "VoidedAt" IS NULL;
COMMIT;
