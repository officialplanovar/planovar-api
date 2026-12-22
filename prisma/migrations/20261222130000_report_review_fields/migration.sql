-- Add review-tracking fields to content reports so the admin moderation
-- queue can record who actioned a report, when, and with what note.
ALTER TABLE "public"."content_reports"
  ADD COLUMN "reviewed_by_id" TEXT,
  ADD COLUMN "reviewed_at" TIMESTAMP(3),
  ADD COLUMN "resolution_note" TEXT;
