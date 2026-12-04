BEGIN;

ALTER TABLE "StockLedgerEntries"
    ADD COLUMN IF NOT EXISTS "IssueDate" date,
    ADD COLUMN IF NOT EXISTS "IssuedTo" varchar(150);

ALTER TABLE "StockLedgerEntries" DROP CONSTRAINT IF EXISTS "CK_StockLedgerEntries_DirectIssue";
ALTER TABLE "StockLedgerEntries" ADD CONSTRAINT "CK_StockLedgerEntries_DirectIssue" CHECK (
    ("ReferenceType" = 'DirectMaterialIssue' AND "MovementType" = 'Issue'
        AND "QuantityDelta" < 0 AND "IssueDate" IS NOT NULL AND "IssuedTo" IS NOT NULL
        AND btrim("IssuedTo") <> '')
    OR ("ReferenceType" <> 'DirectMaterialIssue' AND "IssueDate" IS NULL AND "IssuedTo" IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS "UX_StockLedgerEntries_DirectIssueSubmission"
    ON "StockLedgerEntries" ("ActorUserId", "ReferenceNumber")
    WHERE "ReferenceType" = 'DirectMaterialIssue';

COMMIT;
