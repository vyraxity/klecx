-- AlterTable
ALTER TABLE "account_deletions" ADD COLUMN     "last_attempt_at" TIMESTAMP(3),
ADD COLUMN     "last_error_code" TEXT;

-- CreateTable
CREATE TABLE "data_export_allowances" (
    "user_id" TEXT NOT NULL,
    "granted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "admin_id" TEXT,

    CONSTRAINT "data_export_allowances_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE INDEX "account_deletions_purged_at_idx" ON "account_deletions"("purged_at");

-- AddForeignKey
ALTER TABLE "data_export_allowances" ADD CONSTRAINT "data_export_allowances_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
