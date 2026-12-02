-- Removes the transcriber phrase "not explicitly stated on page" from imported material history
-- notes and review notes. Run once in the Supabase SQL Editor; safe to run again.
-- Each changed record keeps a before/after copy in its change history.
BEGIN;
SET LOCAL search_path TO public;

WITH ceo AS (
    SELECT u."Id"
    FROM "Users" u
    JOIN "Roles" r ON r."Id" = u."RoleId"
    WHERE r."RoleName" = 'CEO' AND u."IsActive"
    ORDER BY u."Id"
    LIMIT 1
)
UPDATE "HistoricalMaterialEntries" entry SET
    "Notes" = NULLIF(btrim(regexp_replace(entry."Notes",
        '\s*;?\s*not explicitly stated on (the )?page\.?', '', 'gi'), ' ;'), ''),
    "ReviewNote" = NULLIF(btrim(regexp_replace(entry."ReviewNote",
        '\s*;?\s*not explicitly stated on (the )?page\.?', '', 'gi'), ' ;'), ''),
    "UpdatedAt" = clock_timestamp(),
    "UpdatedByUserId" = COALESCE((SELECT "Id" FROM ceo), entry."RecordedByUserId"),
    "UpdatedRole" = CASE WHEN EXISTS (SELECT 1 FROM ceo) THEN 'CEO' ELSE entry."RecordedRole" END,
    "ChangeReason" = 'Removed the transcriber phrase "not explicitly stated on page" from the notes'
WHERE entry."Notes" ~* 'not explicitly stated on (the )?page'
   OR entry."ReviewNote" ~* 'not explicitly stated on (the )?page';

SELECT count(*) AS "Records still containing the phrase"
FROM "HistoricalMaterialEntries"
WHERE "Notes" ~* 'not explicitly stated' OR "ReviewNote" ~* 'not explicitly stated';
COMMIT;
