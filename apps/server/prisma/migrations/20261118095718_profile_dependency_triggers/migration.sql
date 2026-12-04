-- Project profile phase 3 (docs/design/project-profile-design.md §3.3, §3.4):
-- the PROFILE_DEPENDENCY_SCAN (manifest / symbol / export scans) and
-- PROFILE_CHANGE_NOTICE (change-notice draft) triggers. Only the values:
-- PostgreSQL's ADD VALUE cannot share a transaction with a statement using it.
-- AlterEnum
ALTER TYPE "TriggerType" ADD VALUE 'PROFILE_DEPENDENCY_SCAN';
ALTER TYPE "TriggerType" ADD VALUE 'PROFILE_CHANGE_NOTICE';
