-- The Administrator may add budget areas and revise project budgets, alongside the CEO.
-- A revision saved by the Administrator is recorded as 'AdministratorApproval' (never as a CEO approval), keeps
-- the Administrator as the person who set it, and the CEO is notified of it.
-- Run once in the Supabase SQL Editor before the app update is deployed. Safe to run again. Changes no data.
BEGIN;

SET LOCAL search_path TO public;

ALTER TABLE "ProjectBudgets" DROP CONSTRAINT IF EXISTS "CK_ProjectBudgets_ApprovalSource";
ALTER TABLE "ProjectBudgets" ADD CONSTRAINT "CK_ProjectBudgets_ApprovalSource" CHECK (
    ("ApprovalSource" IN ('CEOApproval', 'AdministratorApproval') AND "ApprovedByUserId" IS NOT NULL)
    OR ("ApprovalSource" = 'LegacyImport' AND "ApprovedByUserId" IS NULL));

COMMIT;
