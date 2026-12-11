-- Backoffice Step 3.2 review: point-in-time values of a usage snapshot are
-- only trustworthy when they were read on that day. NULL = not captured.
ALTER TABLE "usage_snapshot_daily" ADD COLUMN "captured_at" TIMESTAMP(3);
