-- Export approval_audits and approval fields before this destructive rollback.
BEGIN;
DROP TABLE approval_audits;
DROP INDEX users_approval_status_created_at_id_idx;
ALTER TABLE users DROP COLUMN approval_status, DROP COLUMN approval_updated_at,
 DROP COLUMN approval_updated_by, DROP COLUMN approval_reason;
DROP TYPE "ApprovalStatus";
COMMIT;
