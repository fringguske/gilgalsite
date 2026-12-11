-- The Administrator may add budget areas and revise project budgets, and may work as the CEO.
-- Whatever the Administrator decides is recorded as the Administrator's: a budget as 'AdministratorApproval' (never as a
-- CEO approval), and every approval event with the role 'Administrator', never 'CEO'.
-- Run once in the Supabase SQL Editor before the app update is deployed. Safe to run again. Changes no data.
BEGIN;

SET LOCAL search_path TO public;

ALTER TABLE "ProjectBudgets" DROP CONSTRAINT IF EXISTS "CK_ProjectBudgets_ApprovalSource";
ALTER TABLE "ProjectBudgets" ADD CONSTRAINT "CK_ProjectBudgets_ApprovalSource" CHECK (
    ("ApprovalSource" IN ('CEOApproval', 'AdministratorApproval') AND "ApprovedByUserId" IS NOT NULL)
    OR ("ApprovalSource" = 'LegacyImport' AND "ApprovedByUserId" IS NULL));

-- A period may be closed or returned by the CEO or by an Administrator working as the CEO (recorded as Administrator).
-- Same function as before; only the role allowed on the closing decision changes.
CREATE OR REPLACE FUNCTION public.constructionms_validate_operational_period_consistency()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
    period_id bigint;
    period_record record;
    latest_event text;
    expected_event text;
    event_count integer;
    maximum_sequence integer;
    submitter_role text;
    trigger_event_type text;
    trigger_actor integer;
BEGIN
    IF TG_TABLE_NAME = 'OperationalPeriods' THEN
        period_id := NEW."Id";
    ELSIF TG_TABLE_NAME = 'OperationalPeriodEvents' THEN
        period_id := NEW."OperationalPeriodId";
        trigger_event_type := NEW."EventType";
        trigger_actor := NEW."ActorUserId";
    ELSE
        RETURN NULL;
    END IF;

    SELECT * INTO period_record
    FROM "OperationalPeriods"
    WHERE "Id" = period_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Operational period for event was not found';
    END IF;
    submitter_role := CASE period_record."Scope"
        WHEN 'Inventory' THEN 'Supervisor'
        ELSE 'Finance Officer'
    END;

    IF TG_TABLE_NAME = 'OperationalPeriodEvents' THEN
        IF (
            trigger_event_type IN ('Opened', 'CloseSubmitted')
            AND NOT constructionms_actor_has_project_role(
                trigger_actor, submitter_role, period_record."ProjectId")
        ) OR (
            trigger_event_type IN ('Closed', 'CloseReturned')
            AND NOT constructionms_actor_has_project_role(
                trigger_actor, 'CEO', period_record."ProjectId")
        ) THEN
            RAISE EXCEPTION 'Operational-period event actor is not active in the required project role';
        END IF;
    END IF;

    SELECT COUNT(*), MAX("SequenceNumber")
    INTO event_count, maximum_sequence
    FROM "OperationalPeriodEvents"
    WHERE "OperationalPeriodId" = period_id;
    IF event_count = 0 OR maximum_sequence <> event_count THEN
        RAISE EXCEPTION 'Operational-period event sequence must start at one without gaps';
    END IF;
    IF EXISTS (
        WITH ordered AS (
            SELECT event."SequenceNumber", event."EventType", event."ActorUserId",
                   event."ActorRole", event."OccurredAt",
                   lag(event."EventType") OVER (ORDER BY event."SequenceNumber") AS prior_type,
                   lag(event."ActorUserId") OVER (ORDER BY event."SequenceNumber") AS prior_actor,
                   lag(event."OccurredAt") OVER (ORDER BY event."SequenceNumber") AS prior_time
            FROM "OperationalPeriodEvents" event
            WHERE event."OperationalPeriodId" = period_id
        )
        SELECT 1
        FROM ordered event
        WHERE (
            event."SequenceNumber" = 1
            AND (
                event."EventType" <> 'Opened'
                OR event."ActorUserId" <> period_record."CreatedByUserId"
                OR event."ActorRole" <> submitter_role
            )
        ) OR (
            event."SequenceNumber" > 1
            AND NOT (
                (
                    event.prior_type IN ('Opened', 'CloseReturned')
                    AND event."EventType" = 'CloseSubmitted'
                    AND event."ActorRole" = submitter_role
                ) OR (
                    event.prior_type = 'CloseSubmitted'
                    AND event."EventType" IN ('Closed', 'CloseReturned')
                    AND event."ActorRole" IN ('CEO', 'Administrator')
                    AND event."ActorUserId" <> event.prior_actor
                )
            )
        ) OR (
            event.prior_time IS NOT NULL
            AND event."OccurredAt" < event.prior_time
        )
    ) THEN
        RAISE EXCEPTION 'Operational-period event history is invalid or violates segregation of duties';
    END IF;

    expected_event := CASE period_record."Status"
        WHEN 'Open' THEN 'Opened'
        WHEN 'AwaitingClose' THEN 'CloseSubmitted'
        WHEN 'Closed' THEN 'Closed'
        WHEN 'Returned' THEN 'CloseReturned'
    END;
    SELECT "EventType"
    INTO latest_event
    FROM "OperationalPeriodEvents"
    WHERE "OperationalPeriodId" = period_id
    ORDER BY "SequenceNumber" DESC
    LIMIT 1;
    IF latest_event IS DISTINCT FROM expected_event THEN
        RAISE EXCEPTION 'Operational-period status is missing its matching latest event';
    END IF;
    RETURN NULL;
END;
$function$;

COMMIT;
