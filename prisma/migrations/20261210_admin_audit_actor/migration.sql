-- CreateEnum
CREATE TYPE "AuditActorType" AS ENUM ('USER', 'ADMIN', 'SYSTEM');

-- AlterTable
ALTER TABLE "audit_logs" ADD COLUMN     "actor_type" "AuditActorType" NOT NULL DEFAULT 'USER',
ADD COLUMN     "admin_email" TEXT,
ADD COLUMN     "admin_id" TEXT,
ALTER COLUMN "user_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "feature_flags" ADD COLUMN     "updated_by_admin_id" TEXT;

-- CreateIndex
CREATE INDEX "audit_logs_target_id_created_at_idx" ON "audit_logs"("target_id", "created_at");

-- Admin actions recorded before this migration (Klecx accounts with role ADMIN):
-- they keep user_id (the Klecx admin account) and are marked as admin actions.
UPDATE "audit_logs" SET "actor_type" = 'ADMIN'
WHERE "action" LIKE 'ADMIN\_%' OR "action" IN ('FEATURE_PAUSED', 'FEATURE_RESUMED');
