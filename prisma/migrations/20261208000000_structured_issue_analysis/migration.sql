-- Reassess existing v2 results so the new field table is populated. Keep photo
-- findings in analysis_result; the worker reuses them when the models match.
UPDATE "issues"
SET "analysis_status" = 'pending',
    "analysis_attempts" = 0,
    "analysis_next_at" = CURRENT_TIMESTAMP,
    "analysis_lease" = NULL,
    "analysis_error" = NULL
WHERE "analysis_status" IN ('completed', 'partial')
  AND "analysis_result"->>'schemaVersion' = '2';
