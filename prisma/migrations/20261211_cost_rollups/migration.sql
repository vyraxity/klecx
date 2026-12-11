-- CreateTable
CREATE TABLE "cost_daily" (
    "id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "kind" "GenKind" NOT NULL,
    "model_key" TEXT NOT NULL,
    "payer_plan" "PlanKey" NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "failed_calls" INTEGER NOT NULL DEFAULT 0,
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "output_tokens" BIGINT NOT NULL DEFAULT 0,
    "thought_tokens" BIGINT NOT NULL DEFAULT 0,
    "audio_input_tokens" BIGINT NOT NULL DEFAULT 0,
    "searches" INTEGER NOT NULL DEFAULT 0,
    "search_queries" INTEGER NOT NULL DEFAULT 0,
    "audio_seconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "images" INTEGER NOT NULL DEFAULT 0,
    "provider_cost_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "credits_charged" BIGINT NOT NULL DEFAULT 0,
    "list_value_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "realized_value_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "distinct_payers" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "cost_daily_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cost_daily_accounts" (
    "id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "billed_account_id" TEXT NOT NULL,
    "user_id" TEXT,
    "payer_plan" "PlanKey" NOT NULL DEFAULT 'FREE',
    "payer_interval" TEXT,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "provider_cost_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "credits_charged" BIGINT NOT NULL DEFAULT 0,
    "list_value_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "realized_value_micro_usd" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "cost_daily_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cost_daily_user_breakdown" (
    "id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "user_id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "kind" "GenKind" NOT NULL,
    "model_key" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "failed_calls" INTEGER NOT NULL DEFAULT 0,
    "provider_cost_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "credits_charged" BIGINT NOT NULL DEFAULT 0,
    "list_value_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "realized_value_micro_usd" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "cost_daily_user_breakdown_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "revenue_daily" (
    "id" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "plan" TEXT NOT NULL,
    "interval" TEXT NOT NULL DEFAULT '',
    "gross_revenue_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "tax_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "refunds_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "refund_tax_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "disputes_micro_usd" BIGINT NOT NULL DEFAULT 0,
    "fee_micro_usd" BIGINT,
    "payment_count" INTEGER NOT NULL DEFAULT 0,
    "refund_count" INTEGER NOT NULL DEFAULT 0,
    "dispute_count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "revenue_daily_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_snapshot_daily" (
    "day" DATE NOT NULL,
    "attachment_bytes" BIGINT NOT NULL DEFAULT 0,
    "attachment_count" INTEGER NOT NULL DEFAULT 0,
    "speech_cache_bytes" BIGINT NOT NULL DEFAULT 0,
    "speech_cache_entries" INTEGER NOT NULL DEFAULT 0,
    "speech_cache_seconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "export_bytes" BIGINT NOT NULL DEFAULT 0,
    "support_screenshot_bytes" BIGINT NOT NULL DEFAULT 0,
    "emails_sent" INTEGER NOT NULL DEFAULT 0,
    "emails_notification" INTEGER NOT NULL DEFAULT 0,
    "emails_auth" INTEGER NOT NULL DEFAULT 0,
    "active_accounts" INTEGER NOT NULL DEFAULT 0,
    "paying_lite_month" INTEGER NOT NULL DEFAULT 0,
    "paying_lite_year" INTEGER NOT NULL DEFAULT 0,
    "paying_standard_month" INTEGER NOT NULL DEFAULT 0,
    "paying_standard_year" INTEGER NOT NULL DEFAULT 0,
    "paying_pro_month" INTEGER NOT NULL DEFAULT 0,
    "paying_pro_year" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "usage_snapshot_daily_pkey" PRIMARY KEY ("day")
);

-- CreateTable
CREATE TABLE "email_send_daily" (
    "day" DATE NOT NULL,
    "template" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "email_send_daily_pkey" PRIMARY KEY ("day","template")
);

-- CreateIndex
CREATE INDEX "cost_daily_day_idx" ON "cost_daily"("day");

-- CreateIndex
CREATE UNIQUE INDEX "cost_daily_day_kind_model_key_payer_plan_key" ON "cost_daily"("day", "kind", "model_key", "payer_plan");

-- CreateIndex
CREATE INDEX "cost_daily_accounts_day_provider_cost_micro_usd_idx" ON "cost_daily_accounts"("day", "provider_cost_micro_usd" DESC);

-- CreateIndex
CREATE INDEX "cost_daily_accounts_billed_account_id_day_idx" ON "cost_daily_accounts"("billed_account_id", "day");

-- CreateIndex
CREATE INDEX "cost_daily_accounts_day_payer_plan_payer_interval_idx" ON "cost_daily_accounts"("day", "payer_plan", "payer_interval");

-- CreateIndex
CREATE UNIQUE INDEX "cost_daily_accounts_day_billed_account_id_key" ON "cost_daily_accounts"("day", "billed_account_id");

-- CreateIndex
CREATE INDEX "cost_daily_user_breakdown_user_id_day_idx" ON "cost_daily_user_breakdown"("user_id", "day");

-- CreateIndex
CREATE INDEX "cost_daily_user_breakdown_day_idx" ON "cost_daily_user_breakdown"("day");

-- CreateIndex
CREATE UNIQUE INDEX "cost_daily_user_breakdown_day_user_id_scope_kind_model_key_key" ON "cost_daily_user_breakdown"("day", "user_id", "scope", "kind", "model_key");

-- CreateIndex
CREATE INDEX "revenue_daily_day_idx" ON "revenue_daily"("day");

-- CreateIndex
CREATE UNIQUE INDEX "revenue_daily_day_plan_interval_key" ON "revenue_daily"("day", "plan", "interval");

-- CreateIndex
CREATE INDEX "email_send_daily_day_idx" ON "email_send_daily"("day");
