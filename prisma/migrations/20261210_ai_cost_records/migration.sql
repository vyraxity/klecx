-- CreateTable
CREATE TABLE "ai_cost_records" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,
    "finished_at" TIMESTAMP(3),
    "kind" "GenKind" NOT NULL,
    "status" "GenStatus" NOT NULL,
    "model_key" TEXT NOT NULL,
    "provider_model_id" TEXT NOT NULL,
    "billed_account_id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "payer_plan" "PlanKey" NOT NULL,
    "payer_interval" TEXT,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "audio_input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "thought_tokens" INTEGER NOT NULL DEFAULT 0,
    "searches" INTEGER NOT NULL DEFAULT 0,
    "search_queries" INTEGER NOT NULL DEFAULT 0,
    "search_input_tokens" INTEGER NOT NULL DEFAULT 0,
    "search_output_tokens" INTEGER NOT NULL DEFAULT 0,
    "audio_seconds" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "chars" INTEGER NOT NULL DEFAULT 0,
    "images" INTEGER NOT NULL DEFAULT 0,
    "provider_cost_micro_usd" INTEGER NOT NULL DEFAULT 0,
    "credits_charged" INTEGER NOT NULL DEFAULT 0,
    "list_value_micro_usd" INTEGER NOT NULL DEFAULT 0,
    "realized_value_micro_usd" INTEGER NOT NULL DEFAULT 0,
    "usd_per_credit_micro" INTEGER NOT NULL DEFAULT 0,
    "price_book_version" TEXT NOT NULL,

    CONSTRAINT "ai_cost_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_cost_records_created_at_idx" ON "ai_cost_records"("created_at");

-- CreateIndex
CREATE INDEX "ai_cost_records_billed_account_id_created_at_idx" ON "ai_cost_records"("billed_account_id", "created_at");

-- CreateIndex
CREATE INDEX "ai_cost_records_actor_id_created_at_idx" ON "ai_cost_records"("actor_id", "created_at");

