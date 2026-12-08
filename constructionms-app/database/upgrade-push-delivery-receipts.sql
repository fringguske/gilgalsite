-- Phone notifications: know whether each push reached the device, and send it again if not. Run once in the
-- Supabase SQL Editor before the app update is deployed. Safe to run again. Needs upgrade-push-notifications.sql.
--
--   * Each push now carries a receipt the phone sends back when it shows the notification. The push records
--     when that happened, and a push the phone never confirmed is sent again (a few times, then marked
--     "not confirmed").
--   * Devices remember when they last confirmed a push.
--   * The sender remembers where it stopped, so a long run never leaves the same people out every time.
BEGIN;

SET LOCAL search_path TO public;

ALTER TABLE "PushDeliveries"
    ADD COLUMN IF NOT EXISTS "DeliveredAt" timestamp with time zone,
    ADD COLUMN IF NOT EXISTS "ResendCount" integer NOT NULL DEFAULT 0;

ALTER TABLE "PushDeliveries" DROP CONSTRAINT IF EXISTS "CK_PushDeliveries_Status";
ALTER TABLE "PushDeliveries" ADD CONSTRAINT "CK_PushDeliveries_Status"
    CHECK ("Status" IN ('Queued', 'Sending', 'Retrying', 'Accepted', 'Delivered', 'Unconfirmed', 'Failed', 'Expired', 'Skipped'));
ALTER TABLE "PushDeliveries" DROP CONSTRAINT IF EXISTS "CK_PushDeliveries_ResendCount";
ALTER TABLE "PushDeliveries" ADD CONSTRAINT "CK_PushDeliveries_ResendCount" CHECK ("ResendCount" >= 0);

CREATE INDEX IF NOT EXISTS "IX_PushDeliveries_AwaitingReceipt"
    ON "PushDeliveries" ("AcceptedAt") WHERE "Status" = 'Accepted';

ALTER TABLE "PushSubscriptions" ADD COLUMN IF NOT EXISTS "LastReceiptAt" timestamp with time zone;

ALTER TABLE "NotificationDispatchState"
    ADD COLUMN IF NOT EXISTS "LastPassStartedAt" timestamp with time zone,
    ADD COLUMN IF NOT EXISTS "ReconcileCursor" integer NOT NULL DEFAULT 0;

COMMIT;
