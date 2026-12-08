-- The Finance Officer approves material requests (the CEO still can), and the CEO is told about every new
-- request, what the Finance Officer approves or rejects, and every payment and petty cash handed out.
-- Run once in the Supabase SQL Editor before the app update is deployed. Safe to run again.
-- Needs upgrade-push-notifications.sql.
BEGIN;

SET LOCAL search_path TO public;

-- Notices the CEO receives to keep an eye on Finance are recorded as "Oversight".
ALTER TABLE "InAppNotifications" DROP CONSTRAINT IF EXISTS "CK_InAppNotifications_RecipientReason";
ALTER TABLE "InAppNotifications" ADD CONSTRAINT "CK_InAppNotifications_RecipientReason"
    CHECK ("RecipientReason" IN ('TaskAssignee', 'Requester', 'Submitter', 'AffectedUser', 'SecurityConfirmation',
                                 'Escalation', 'SelfTest', 'Oversight'));

-- Only events from now on reach the CEO this way, so earlier ones do not arrive all at once.
ALTER TABLE "NotificationDispatchState" ADD COLUMN IF NOT EXISTS "OversightBaselineAt" timestamp with time zone;
UPDATE "NotificationDispatchState" SET "OversightBaselineAt" = now() WHERE "Id" = 1 AND "OversightBaselineAt" IS NULL;

-- The role descriptions shown when giving someone access.
UPDATE "Roles" SET "Description" = CASE "RoleName"
    WHEN 'CEO' THEN 'Approves purchase orders and payments, can also approve material requests, and can record payments'
    WHEN 'Finance Officer' THEN 'Approves material requests, places purchase orders, records and matches supplier invoices, and pays once the CEO approves'
    ELSE "Description" END
WHERE "RoleName" IN ('CEO', 'Finance Officer');

COMMIT;
