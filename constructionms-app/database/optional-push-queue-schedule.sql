-- =============================================================================
-- OPTIONAL (recommended): send phone notifications that are due again every minute.
--
-- A push that hit a temporary error, or that a phone has not confirmed within
-- NOTIFY_RESEND_AFTER_MINUTES (10 by default), is sent again by this job. Without
-- it, that happens when someone has the app open or makes a change, and at the
-- daily Vercel cron.
--
-- Run once in the Supabase SQL Editor, replacing the two placeholders:
--   https://YOUR-APP.vercel.app  -> your deployed site address
--   YOUR-CRON-SECRET             -> the CRON_SECRET value set in Vercel
-- Safe to run again (it replaces the earlier copy of the job).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'gilgalsite-push-queue';

SELECT cron.schedule(
    'gilgalsite-push-queue',
    '* * * * *',
    $$
    SELECT net.http_get(
        url := 'https://YOUR-APP.vercel.app/api/cron/push-queue',
        headers := jsonb_build_object('Authorization', 'Bearer YOUR-CRON-SECRET'),
        timeout_milliseconds := 55000
    );
    $$
);
