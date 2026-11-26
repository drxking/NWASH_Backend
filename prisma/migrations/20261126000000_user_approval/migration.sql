BEGIN;
CREATE TYPE "ApprovalStatus" AS ENUM ('pending', 'approved', 'rejected');
-- One-time backfill only. Disabled state remains independently enforced.
ALTER TABLE users ADD COLUMN approval_status "ApprovalStatus" NOT NULL DEFAULT 'approved',
 ADD COLUMN approval_updated_at TIMESTAMPTZ(3),
 ADD COLUMN approval_updated_by UUID,
 ADD COLUMN approval_reason VARCHAR(2000);
ALTER TABLE users ALTER COLUMN approval_status SET DEFAULT 'pending';
CREATE TABLE approval_audits (
 id UUID PRIMARY KEY, actor_id UUID NOT NULL, target_id UUID NOT NULL,
 old_status "ApprovalStatus" NOT NULL, new_status "ApprovalStatus" NOT NULL,
 reason VARCHAR(2000), timestamp TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 request_id UUID NOT NULL
);
CREATE INDEX approval_audits_target_id_timestamp_idx ON approval_audits(target_id, timestamp);
CREATE INDEX users_approval_status_created_at_id_idx ON users(approval_status, created_at DESC, id DESC);
COMMIT;
