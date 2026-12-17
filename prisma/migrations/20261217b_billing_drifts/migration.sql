-- CreateTable
CREATE TABLE "billing_drifts" (
    "id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "provider_subscription_id" TEXT NOT NULL,
    "reasons" TEXT[],
    "local_status" "SubStatus" NOT NULL,
    "local_plan" "PlanKey" NOT NULL,
    "local_interval" TEXT NOT NULL,
    "local_cancel_at_period_end" BOOLEAN NOT NULL,
    "local_period_end" TIMESTAMP(3),
    "provider_status" TEXT,
    "provider_plan" "PlanKey",
    "provider_interval" TEXT,
    "provider_period_end" TIMESTAMP(3),
    "detected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "resolution" TEXT,
    "resolved_by_admin_id" TEXT,
    "resolve_reason" TEXT,

    CONSTRAINT "billing_drifts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "billing_drifts_resolved_at_detected_at_idx" ON "billing_drifts"("resolved_at", "detected_at" DESC);

-- CreateIndex
CREATE INDEX "billing_drifts_subscription_id_resolved_at_idx" ON "billing_drifts"("subscription_id", "resolved_at");
