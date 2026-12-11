import "server-only";
import { db } from "@/server/db/client";
import { log, errInfo } from "@/server/log";
import { CREDIT_USD } from "@/lib/ai/model-catalog";
import {
  MICRO_USD_PER_USD,
  PRICE_BOOK_VERSION,
  usdToMicroUsd,
} from "@/lib/ai/provider-prices";
import { PLANS, type PlanKey } from "@/server/billing/plans";
import {
  generationCostUsd,
  readUsage,
  searchesOf,
  searchQueriesOf,
} from "@/server/monitoring/costs";
import type { AiCostRecord, GenStatus } from "@/server/db/generated/client";

/**
 * Backoffice Step 3.1 — per-call AI cost recording (`ai_cost_records`).
 *
 * Each finished AI call gets one permanent row holding only ids, counts and
 * micro-USD amounts (no workspace id, no titles, no content, no foreign keys),
 * so cost history survives workspace purges and account erasure.
 *
 * Formulas follow Klecx Backoffice Implementation Guide A5:
 * - `providerCostMicroUsd`: from the provider price book at `gen.createdAt`.
 * - `listValueMicroUsd`: `creditsCharged × CREDIT_USD` ($0.002).
 * - `realizedValueMicroUsd`: `planCreditsCharged × payerUsdPerCredit`
 *   (Free allowances and admin-granted top-up credits are worth $0).
 */

const FINISHED_STATUSES: ReadonlySet<GenStatus> = new Set([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

const posInt = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;

const posFloat = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;

/**
 * Payer's realized USD per credit for a plan allowance (guide A5):
 * - FREE: $0 (acquisition cost)
 * - Monthly paid plan: `priceMonthly / credits`
 * - Yearly paid plan: `priceYearly / 12 / credits`
 */
export function payerUsdPerCredit(plan: PlanKey, interval: string | null): number {
  if (plan === "FREE" || !(plan in PLANS)) return 0;
  const def = PLANS[plan];
  if (def.credits <= 0) return 0;
  if (interval === "year") {
    return def.priceYearly / 12 / def.credits;
  }
  return def.priceMonthly / def.credits;
}

export interface CallValueInput {
  plan: PlanKey;
  interval: string | null;
  /** Net total credits charged for this call (plan + topup). */
  creditsCharged: number;
  /**
   * Net credits taken from the payer's plan allowance (`plan_delta`).
   * Top-up credits today come only from admin adjustments (worth $0).
   * Omit when no ledger rows exist (defaults to `creditsCharged`).
   */
  planCreditsCharged?: number;
}

export interface CallValues {
  creditsCharged: number;
  listValueMicroUsd: number;
  realizedValueMicroUsd: number;
  usdPerCreditMicro: number;
}

/** Computes list value, realized value and unit credit value in integer micro-USD. */
export function computeCallValues(input: CallValueInput): CallValues {
  const creditsCharged = Math.max(0, Math.round(input.creditsCharged));
  const usdPerCredit = payerUsdPerCredit(input.plan, input.interval);
  const usdPerCreditMicro = usdToMicroUsd(usdPerCredit);
  const listValueMicroUsd = Math.round(creditsCharged * CREDIT_USD * MICRO_USD_PER_USD);
  const planCredits =
    input.planCreditsCharged !== undefined
      ? Math.max(0, Math.min(creditsCharged, Math.round(input.planCreditsCharged)))
      : creditsCharged;
  const realizedValueMicroUsd = Math.round(planCredits * usdPerCredit * MICRO_USD_PER_USD);
  return {
    creditsCharged,
    listValueMicroUsd,
    realizedValueMicroUsd,
    usdPerCreditMicro,
  };
}

function resolvePayerInterval(
  plan: PlanKey,
  allowanceKey: string | null,
  subscriptionInterval: string | null | undefined
): string | null {
  if (plan === "FREE") return null;
  if (allowanceKey?.startsWith("yearly:")) return "year";
  if (subscriptionInterval === "year" || subscriptionInterval === "month") {
    return subscriptionInterval;
  }
  return "month";
}

/**
 * Reads a finished `Generation`, its ledger net and the payer's allowance plan,
 * computes provider cost / list value / realized value, and upserts the
 * `ai_cost_records` row (idempotent). Returns null when the generation is
 * missing or not yet finished.
 */
export async function recordAiCost(
  generationId: string,
  opts: { priceBookVersion?: string } = {}
): Promise<AiCostRecord | null> {
  const gen = await db.generation.findUnique({
    where: { id: generationId },
    select: {
      id: true,
      createdAt: true,
      finishedAt: true,
      kind: true,
      status: true,
      modelKey: true,
      providerModelId: true,
      billedAccountId: true,
      actorId: true,
      chargedCredits: true,
      usage: true,
    },
  });
  if (!gen || !FINISHED_STATUSES.has(gen.status)) {
    return null;
  }

  const [ledgerRows, account] = await Promise.all([
    db.creditLedger.findMany({
      where: {
        generationId: gen.id,
        type: { in: ["RESERVE", "SETTLE", "RELEASE"] },
      },
      select: { planDelta: true, topupDelta: true },
    }),
    db.creditAccount.findUnique({
      where: { id: gen.billedAccountId },
      select: {
        allowancePlan: true,
        allowanceKey: true,
        user: {
          select: {
            subscription: { select: { interval: true } },
          },
        },
      },
    }),
  ]);

  const payerPlan: PlanKey = account?.allowancePlan ?? "FREE";
  const payerInterval = resolvePayerInterval(
    payerPlan,
    account?.allowanceKey ?? null,
    account?.user?.subscription?.interval
  );

  let rawCreditsCharged: number;
  let planCreditsCharged: number | undefined;
  if (ledgerRows.length > 0) {
    let netPlan = 0;
    let netTopup = 0;
    for (const row of ledgerRows) {
      netPlan -= row.planDelta;
      netTopup -= row.topupDelta;
    }
    rawCreditsCharged = Math.max(0, netPlan + netTopup);
    planCreditsCharged = Math.max(0, netPlan);
  } else {
    rawCreditsCharged = Math.max(0, gen.chargedCredits);
  }

  const u = readUsage(gen.usage);
  const inputTokens = posInt(u.inputTokens);
  const audioInputTokens = Math.min(inputTokens, posInt(u.audioInputTokens));
  const outputTokens = posInt(u.outputTokens);
  const thoughtTokens = posInt(u.thoughtTokens);
  const searches = posInt(searchesOf(gen.usage));
  const searchQueries = posInt(searchQueriesOf(gen.usage));
  const searchInputTokens = posInt(u.searchInputTokens);
  const searchOutputTokens = posInt(u.searchOutputTokens);
  const isCompletedSpeech = gen.kind === "SPEECH" && gen.status === "COMPLETED";
  const audioSeconds =
    gen.kind === "SPEECH"
      ? isCompletedSpeech
        ? posFloat(u.seconds)
        : 0
      : posFloat(u.seconds);
  const chars = gen.kind === "SPEECH" && !isCompletedSpeech ? 0 : posInt(u.chars);
  const images =
    gen.kind === "IMAGE"
      ? gen.status === "COMPLETED"
        ? posInt(u.images) || 1
        : 0
      : posInt(u.images);

  const providerCostMicroUsd = usdToMicroUsd(generationCostUsd(gen));
  const values = computeCallValues({
    plan: payerPlan,
    interval: payerInterval,
    creditsCharged: rawCreditsCharged,
    planCreditsCharged,
  });

  const data = {
    createdAt: gen.createdAt,
    finishedAt: gen.finishedAt,
    kind: gen.kind,
    status: gen.status,
    modelKey: gen.modelKey,
    providerModelId: gen.providerModelId,
    billedAccountId: gen.billedAccountId,
    actorId: gen.actorId,
    payerPlan,
    payerInterval,
    inputTokens,
    audioInputTokens,
    outputTokens,
    thoughtTokens,
    searches,
    searchQueries,
    searchInputTokens,
    searchOutputTokens,
    audioSeconds,
    chars,
    images,
    providerCostMicroUsd,
    creditsCharged: values.creditsCharged,
    listValueMicroUsd: values.listValueMicroUsd,
    realizedValueMicroUsd: values.realizedValueMicroUsd,
    usdPerCreditMicro: values.usdPerCreditMicro,
    priceBookVersion: opts.priceBookVersion ?? PRICE_BOOK_VERSION,
  };

  return db.aiCostRecord.upsert({
    where: { id: gen.id },
    create: { id: gen.id, ...data },
    update: data,
  });
}

/**
 * Best-effort wrapper for request paths: calls `recordAiCost()` after a call
 * is settled or released and swallows/logs any failure so the user's request
 * is never affected. Missed rows are picked up by the `record-ai-costs` job.
 */
export async function recordAiCostSafe(generationId: string): Promise<void> {
  try {
    await recordAiCost(generationId);
  } catch (err) {
    log.error(
      { generationId, err: errInfo(err) },
      "[CostRecords] Failed to record AI cost"
    );
  }
}
