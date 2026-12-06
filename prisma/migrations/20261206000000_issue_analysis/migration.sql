ALTER TABLE "issues"
  ADD COLUMN "analysis_status" TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN "analysis_result" JSONB,
  ADD COLUMN "analysis_attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "analysis_next_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "analysis_lease" UUID,
  ADD COLUMN "analysis_error" TEXT,
  ADD COLUMN "analyzed_at" TIMESTAMPTZ(3);
ALTER TABLE "issues" ADD CONSTRAINT "issues_analysis_status_check"
  CHECK ("analysis_status" IN ('pending', 'processing', 'completed', 'partial', 'failed'));
CREATE INDEX "issues_analysis_status_analysis_next_at_idx" ON "issues"("analysis_status", "analysis_next_at");
