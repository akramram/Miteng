-- The template the meeting's current summary was written with, so the meeting
-- page preselects it instead of the default. NULL for older summaries.
ALTER TABLE summary_processes ADD COLUMN template_id TEXT;
