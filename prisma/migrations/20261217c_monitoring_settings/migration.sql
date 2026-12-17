-- CreateTable
CREATE TABLE "monitoring_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_by_admin_id" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "monitoring_settings_pkey" PRIMARY KEY ("key")
);
