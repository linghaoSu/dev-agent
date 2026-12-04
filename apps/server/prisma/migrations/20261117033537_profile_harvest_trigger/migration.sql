-- Project profile phase 2 (docs/design/project-profile-design.md §3.2, §3.4):
-- the PROFILE_HARVEST trigger of the daily harvesting task. Only the value:
-- PostgreSQL's ADD VALUE cannot share a transaction with a statement using it.
-- AlterEnum
ALTER TYPE "TriggerType" ADD VALUE 'PROFILE_HARVEST';
