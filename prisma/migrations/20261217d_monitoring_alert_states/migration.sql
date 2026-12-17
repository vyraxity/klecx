-- Backoffice Step 6.3: acknowledge and snooze monitoring alerts; mark alerts that stopped firing.
ALTER TABLE "monitoring_alerts" ADD COLUMN "cleared_at" TIMESTAMP(3),
ADD COLUMN "acknowledged_at" TIMESTAMP(3),
ADD COLUMN "acknowledged_by_admin_id" TEXT,
ADD COLUMN "ack_note" TEXT,
ADD COLUMN "snoozed_until" TIMESTAMP(3),
ADD COLUMN "snoozed_by_admin_id" TEXT,
ADD COLUMN "snooze_reason" TEXT;

-- Alerts the hourly checks haven't seen for two hours have stopped firing.
UPDATE "monitoring_alerts" SET "cleared_at" = "last_seen_at" WHERE "last_seen_at" < now() - interval '2 hours';
