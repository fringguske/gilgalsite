-- Existing Supabase projects: run this file once in SQL Editor before deploying the app.
-- Requires upgrade-material-history.sql. Safe to run again.
--
-- Historical records become correctable: every change keeps who, when, why and the
-- full before/after copy in "HistoricalMaterialEntryRevisions". Records are voided,
-- never deleted. Transfers between buildings, vehicles, people and review flags are
-- stored so the whole paper register can be imported, not only the clean rows.
BEGIN;
SET LOCAL search_path TO public;

ALTER TABLE "HistoricalMaterialEntries"
    ADD COLUMN IF NOT EXISTS "TransferredIn" numeric(15,3),
    ADD COLUMN IF NOT EXISTS "TransferredOut" numeric(15,3),
    ADD COLUMN IF NOT EXISTS "CounterpartProjectId" integer REFERENCES "Projects" ("Id"),
    ADD COLUMN IF NOT EXISTS "Counterpart" varchar(150),
    ADD COLUMN IF NOT EXISTS "Vehicle" varchar(40),
    ADD COLUMN IF NOT EXISTS "Person" varchar(100),
    ADD COLUMN IF NOT EXISTS "SourceRef" varchar(120),
    ADD COLUMN IF NOT EXISTS "NeedsReview" boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "ReviewNote" varchar(500),
    ADD COLUMN IF NOT EXISTS "ImportBatch" varchar(40),
    ADD COLUMN IF NOT EXISTS "UpdatedAt" timestamptz,
    ADD COLUMN IF NOT EXISTS "UpdatedByUserId" integer REFERENCES "Users" ("Id"),
    ADD COLUMN IF NOT EXISTS "UpdatedRole" varchar(80),
    ADD COLUMN IF NOT EXISTS "ChangeReason" varchar(300),
    ADD COLUMN IF NOT EXISTS "VoidedAt" timestamptz,
    ADD COLUMN IF NOT EXISTS "VoidedByUserId" integer REFERENCES "Users" ("Id"),
    ADD COLUMN IF NOT EXISTS "VoidReason" varchar(300);

-- A record whose date could not be read is kept, flagged for review, until someone fills it in.
ALTER TABLE "HistoricalMaterialEntries" ALTER COLUMN "RecordDate" DROP NOT NULL;

-- Replace the unnamed checks from the first version with named ones that know about transfers and review flags.
DO $drop_checks$
DECLARE item record;
BEGIN
    FOR item IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = '"HistoricalMaterialEntries"'::regclass AND contype = 'c'
          AND conname NOT LIKE 'CK\_HistoricalMaterialEntries\_%'
          AND (pg_get_constraintdef(oid) ILIKE '%greatest%'
            OR pg_get_constraintdef(oid) ILIKE '%num_nonnulls%'
            OR pg_get_constraintdef(oid) ILIKE '%RecordedRole%')
    LOOP
        EXECUTE format('ALTER TABLE "HistoricalMaterialEntries" DROP CONSTRAINT %I', item.conname);
    END LOOP;
END
$drop_checks$;

ALTER TABLE "HistoricalMaterialEntries"
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_Transfers",
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_Content",
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_MaterialForQuantities",
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_Date",
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_CounterpartProject",
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_Void",
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_RecordedRole",
    DROP CONSTRAINT IF EXISTS "CK_HistoricalMaterialEntries_UpdatedRole";
ALTER TABLE "HistoricalMaterialEntries"
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_Transfers"
        CHECK (coalesce("TransferredIn", 0) >= 0 AND coalesce("TransferredOut", 0) >= 0),
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_Content" CHECK ("NeedsReview" OR coalesce(
        greatest("Ordered", "Received", "Used", "TransferredIn", "TransferredOut", "Paid"), 0) > 0),
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_MaterialForQuantities" CHECK (
        num_nonnulls("Ordered", "Received", "Used", "TransferredIn", "TransferredOut") = 0
        OR ("Material" IS NOT NULL AND "Unit" IS NOT NULL)),
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_Date" CHECK ("RecordDate" IS NOT NULL OR "NeedsReview"),
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_CounterpartProject" CHECK ("CounterpartProjectId" IS NULL
        OR ("TransferredOut" IS NOT NULL AND "CounterpartProjectId" <> "ProjectId")),
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_Void" CHECK (
        ("VoidedAt" IS NULL) = ("VoidedByUserId" IS NULL)
        AND ("VoidedAt" IS NULL OR length(btrim(coalesce("VoidReason", ''))) >= 3)),
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_RecordedRole"
        CHECK ("RecordedRole" IN ('CEO', 'Finance Officer', 'Storekeeper')),
    ADD CONSTRAINT "CK_HistoricalMaterialEntries_UpdatedRole"
        CHECK ("UpdatedRole" IS NULL OR "UpdatedRole" IN ('CEO', 'Finance Officer', 'Storekeeper'));

-- Duplicates are judged among active records only, so a voided import can be imported again after a fix.
DO $unique$
DECLARE item record;
BEGIN
    FOR item IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = '"HistoricalMaterialEntries"'::regclass AND contype = 'u'
    LOOP
        EXECUTE format('ALTER TABLE "HistoricalMaterialEntries" DROP CONSTRAINT %I', item.conname);
    END LOOP;
END
$unique$;
CREATE UNIQUE INDEX IF NOT EXISTS "UX_HistoricalMaterialEntries_ActiveFingerprint"
    ON "HistoricalMaterialEntries" ("ProjectId", "Fingerprint") WHERE "VoidedAt" IS NULL;

CREATE INDEX IF NOT EXISTS "IX_HistoricalMaterialEntries_Counterpart"
    ON "HistoricalMaterialEntries" ("CounterpartProjectId") WHERE "CounterpartProjectId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "IX_HistoricalMaterialEntries_ImportBatch"
    ON "HistoricalMaterialEntries" ("ImportBatch") WHERE "ImportBatch" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "HistoricalMaterialEntryRevisions" (
    "Id" bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "EntryId" integer NOT NULL REFERENCES "HistoricalMaterialEntries" ("Id"),
    "ChangedByUserId" integer NOT NULL REFERENCES "Users" ("Id"),
    "ChangedRole" varchar(80) NOT NULL,
    "ChangedAt" timestamptz NOT NULL,
    "Reason" varchar(300) NOT NULL,
    "Before" jsonb NOT NULL,
    "After" jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS "IX_HistoricalMaterialEntryRevisions_Entry"
    ON "HistoricalMaterialEntryRevisions" ("EntryId", "ChangedAt" DESC);
ALTER TABLE "HistoricalMaterialEntryRevisions" ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS "TR_HistoricalMaterialEntryRevisions_AppendOnly" ON "HistoricalMaterialEntryRevisions";
CREATE TRIGGER "TR_HistoricalMaterialEntryRevisions_AppendOnly" BEFORE UPDATE OR DELETE ON "HistoricalMaterialEntryRevisions"
    FOR EACH ROW EXECUTE FUNCTION constructionms_reject_evidence_mutation();

-- Who recorded a row, when, in which import, and its duplicate fingerprint never change.
-- Every other change must say who made it, when and why; the trigger below keeps the copy.
CREATE OR REPLACE FUNCTION constructionms_guard_history_update() RETURNS trigger AS $$
BEGIN
    IF NEW."Id" <> OLD."Id" OR NEW."Fingerprint" <> OLD."Fingerprint"
       OR NEW."RecordedByUserId" <> OLD."RecordedByUserId" OR NEW."RecordedRole" <> OLD."RecordedRole"
       OR NEW."RecordedAt" <> OLD."RecordedAt" OR NEW."ImportBatch" IS DISTINCT FROM OLD."ImportBatch" THEN
        RAISE EXCEPTION 'The recorder, recording time, import and fingerprint of a historical record cannot change';
    END IF;
    IF NEW."UpdatedByUserId" IS NULL OR NEW."UpdatedRole" IS NULL OR NEW."UpdatedAt" IS NULL
       OR NEW."UpdatedAt" IS NOT DISTINCT FROM OLD."UpdatedAt"
       OR length(btrim(coalesce(NEW."ChangeReason", ''))) < 3 THEN
        RAISE EXCEPTION 'A change to a historical record must say who made it, when and why';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION constructionms_record_history_revision() RETURNS trigger AS $$
BEGIN
    INSERT INTO "HistoricalMaterialEntryRevisions"
        ("EntryId", "ChangedByUserId", "ChangedRole", "ChangedAt", "Reason", "Before", "After")
    VALUES (NEW."Id", NEW."UpdatedByUserId", NEW."UpdatedRole", NEW."UpdatedAt", NEW."ChangeReason",
            to_jsonb(OLD), to_jsonb(NEW));
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "TR_HistoricalMaterialEntries_AppendOnly" ON "HistoricalMaterialEntries";
CREATE OR REPLACE FUNCTION constructionms_reject_history_delete() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'Historical records cannot be deleted; void them instead so the change stays visible';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "TR_HistoricalMaterialEntries_NoDelete" ON "HistoricalMaterialEntries";
CREATE TRIGGER "TR_HistoricalMaterialEntries_NoDelete" BEFORE DELETE ON "HistoricalMaterialEntries"
    FOR EACH ROW EXECUTE FUNCTION constructionms_reject_history_delete();
DROP TRIGGER IF EXISTS "TR_HistoricalMaterialEntries_GuardUpdate" ON "HistoricalMaterialEntries";
CREATE TRIGGER "TR_HistoricalMaterialEntries_GuardUpdate" BEFORE UPDATE ON "HistoricalMaterialEntries"
    FOR EACH ROW EXECUTE FUNCTION constructionms_guard_history_update();
DROP TRIGGER IF EXISTS "TR_HistoricalMaterialEntries_Revision" ON "HistoricalMaterialEntries";
CREATE TRIGGER "TR_HistoricalMaterialEntries_Revision" AFTER UPDATE ON "HistoricalMaterialEntries"
    FOR EACH ROW EXECUTE FUNCTION constructionms_record_history_revision();

DO $revoke$
DECLARE api_role text;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON TABLE "HistoricalMaterialEntryRevisions" FROM %I', api_role);
            EXECUTE format('REVOKE ALL ON SEQUENCE "HistoricalMaterialEntryRevisions_Id_seq" FROM %I', api_role);
        END IF;
    END LOOP;
END
$revoke$;
COMMIT;
