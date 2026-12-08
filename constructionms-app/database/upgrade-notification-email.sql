BEGIN;

CREATE TABLE IF NOT EXISTS "NotificationEmailDeliveries" (
    "InAppNotificationId" bigint PRIMARY KEY REFERENCES "InAppNotifications" ("Id") ON DELETE RESTRICT,
    "Status" varchar(12) NOT NULL DEFAULT 'Queued' CHECK ("Status" IN ('Queued', 'Sending', 'Sent', 'Failed', 'Skipped')),
    "AttemptCount" integer NOT NULL DEFAULT 0 CHECK ("AttemptCount" >= 0),
    "NextAttemptAt" timestamp with time zone NOT NULL DEFAULT now(),
    "CompletedAt" timestamp with time zone
);

-- While Sending, NextAttemptAt is the time at which an abandoned claim can be retried.
CREATE INDEX IF NOT EXISTS "IX_NotificationEmailDeliveries_Due"
    ON "NotificationEmailDeliveries" ("NextAttemptAt", "InAppNotificationId")
    WHERE "Status" IN ('Queued', 'Sending');

ALTER TABLE "NotificationEmailDeliveries" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "NotificationEmailDeliveries" FROM PUBLIC;

DO $email_notifications$
DECLARE
    api_role text;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
    LOOP
        IF to_regrole(api_role) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON "NotificationEmailDeliveries" FROM %I', api_role);
        END IF;
    END LOOP;
END
$email_notifications$;

COMMIT;
