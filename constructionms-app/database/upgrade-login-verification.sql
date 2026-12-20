-- Run in the Supabase SQL Editor before deploying the new sign-in flow.
-- If "EmailVerificationCodes" does not exist yet, run upgrade-email-verification.sql first.
BEGIN;

ALTER TABLE public."EmailVerificationCodes"
    DROP CONSTRAINT IF EXISTS "CK_EmailVerificationCodes_Purpose",
    ADD CONSTRAINT "CK_EmailVerificationCodes_Purpose"
        CHECK ("Purpose" IN ('ChangePassword', 'VerifyEmail', 'ResetPassword', 'Login'));

COMMIT;
