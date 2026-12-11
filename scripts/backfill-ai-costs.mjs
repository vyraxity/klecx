// Backoffice Step 3.1: backfill `ai_cost_records` for every existing finished
// generation (`COMPLETED`, `FAILED`, `CANCELLED`) that does not yet have a row,
// marking `price_book_version = "backfill"`.
//
// Payer plan is inferred from the allowance grant / subscription in force at
// the call's timestamp when known, falling back to the account's current plan.
//
// Usage (with that environment's DATABASE_URL in the shell, never committed):
//   DATABASE_URL=... node scripts/backfill-ai-costs.mjs           # dry run
//   DATABASE_URL=... node scripts/backfill-ai-costs.mjs --apply   # write rows
//
// Prints counts and aggregate USD totals only (never emails, names or content).
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { pgConnectionString } from "../lib/db/pg-connection-string.mjs";

export const BACKFILL_VERSION = "backfill";
export const CREDIT_USD = 0.002;
const MICRO_USD_PER_USD = 1_000_000;

/**
 * Mirrors `PROVIDER_PRICE_BOOK` in `lib/ai/provider-prices.ts`.
 * A Jest test checks parity so the two never drift.
 */
export const BACKFILL_PRICE_BOOK = {
  "text-economy": [{ from: "1970-01-01T00:00:00Z", in: 0.25, audioIn: 0.5, out: 1.5 }],
  "text-standard": [
    { from: "1970-01-01T00:00:00Z", in: 0.75, out: 3.75 },
    { from: "2027-01-01T00:00:00Z", in: 1.5, out: 7.5 },
  ],
  "audio-transcribe": [{ from: "1970-01-01T00:00:00Z", in: 0.25, audioIn: 0.5, out: 1.5 }],
  "image-standard": [{ from: "1970-01-01T00:00:00Z", perImage: 0.067 }],
  "speech-natural": [
    { from: "1970-01-01T00:00:00Z", perAudioSecond: 0.00015, ttsTextIn: 0.5 },
    { from: "2027-01-01T00:00:00Z", perAudioSecond: 0.0003, ttsTextIn: 1.0 },
  ],
  search: [{ from: "1970-01-01T00:00:00Z", perSearchQuery: 0.014 }],
};

/**
 * Mirrors `PLANS` prices and monthly credits in `server/billing/plans.ts`.
 * Checked by Jest parity test.
 */
export const BACKFILL_PLAN_PRICES = {
  FREE: { priceMonthly: 0, priceYearly: 0, credits: 100 },
  LITE: { priceMonthly: 4.99, priceYearly: 49, credits: 800 },
  STANDARD: { priceMonthly: 9.99, priceYearly: 99, credits: 1800 },
  PRO: { priceMonthly: 16.99, priceYearly: 169, credits: 3500 },
};

const PLAN_BY_CREDITS = new Map([
  [800, "LITE"],
  [1800, "STANDARD"],
  [3500, "PRO"],
]);

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const posInt = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

function getPrice(key, at) {
  const entries = BACKFILL_PRICE_BOOK[key];
  if (!entries || entries.length === 0) return null;
  const ts = at.getTime();
  let chosen = entries[0];
  for (const e of entries) {
    if (Date.parse(e.from) <= ts) chosen = e;
    else break;
  }
  return chosen;
}

function readUsage(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function computeBackfillProviderCostUsd(gen) {
  const u = readUsage(gen.usage);
  const createdAt = gen.createdAt instanceof Date ? gen.createdAt : new Date(gen.createdAt);
  if (gen.kind === "SPEECH") {
    if (gen.status !== "COMPLETED") return 0;
    const p = getPrice("speech-natural", createdAt);
    if (!p) return 0;
    return (
      num(u.seconds) * (p.perAudioSecond ?? 0) +
      (Math.ceil(num(u.chars) / 4) * (p.ttsTextIn ?? 0)) / 1_000_000
    );
  }
  const p = getPrice(gen.modelKey, createdAt);
  if (!p) return 0;
  if (gen.kind === "IMAGE" || p.perImage !== undefined) {
    return gen.status === "COMPLETED" ? (num(u.images) || 1) * (p.perImage ?? 0) : 0;
  }
  const textIn = p.in ?? 0;
  const audioIn = p.audioIn ?? textIn;
  const out = p.out ?? 0;
  const inputTokens = num(u.inputTokens);
  const audio = Math.min(num(u.audioInputTokens), inputTokens);
  const tokensUsd =
    ((inputTokens - audio) * textIn +
      audio * audioIn +
      (num(u.outputTokens) + num(u.thoughtTokens)) * out) /
    1_000_000;
  const queries = num(u.searchQueries) || num(u.searches);
  const perQuery = getPrice("search", createdAt)?.perSearchQuery ?? 0;
  const economy = getPrice("text-economy", createdAt);
  const searchUsd =
    queries * perQuery +
    (num(u.searchInputTokens) * (economy?.in ?? 0) +
      num(u.searchOutputTokens) * (economy?.out ?? 0)) /
      1_000_000;
  return tokensUsd + searchUsd;
}

export function payerUsdPerCredit(plan, interval) {
  if (plan === "FREE" || !(plan in BACKFILL_PLAN_PRICES)) return 0;
  const def = BACKFILL_PLAN_PRICES[plan];
  if (def.credits <= 0) return 0;
  return interval === "year" ? def.priceYearly / 12 / def.credits : def.priceMonthly / def.credits;
}

/** Infers the payer's plan and billing interval at `gen.createdAt`. */
export function inferHistoricalPayer(gen, account, sub, priorGrant) {
  const createdAt = gen.createdAt instanceof Date ? gen.createdAt : new Date(gen.createdAt);

  if (priorGrant) {
    const key = priorGrant.idempotencyKey || "";
    if (key.startsWith("free:") || key.startsWith("signup:")) {
      return { payerPlan: "FREE", payerInterval: null };
    }
    if (key.startsWith("yearly:")) {
      const plan =
        PLAN_BY_CREDITS.get(priorGrant.planDelta) ??
        (sub && sub.plan !== "FREE" ? sub.plan : null) ??
        (account && account.allowancePlan !== "FREE" ? account.allowancePlan : "FREE");
      return { payerPlan: plan, payerInterval: plan === "FREE" ? null : "year" };
    }
    if (key.startsWith("creem:paid:")) {
      const plan =
        PLAN_BY_CREDITS.get(priorGrant.planDelta) ??
        (sub && sub.plan !== "FREE" ? sub.plan : null) ??
        (account && account.allowancePlan !== "FREE" ? account.allowancePlan : "FREE");
      const interval =
        plan === "FREE"
          ? null
          : sub?.interval === "year" || sub?.interval === "month"
            ? sub.interval
            : "month";
      return { payerPlan: plan, payerInterval: interval };
    }
  }

  if (sub && sub.plan && sub.plan !== "FREE") {
    const subCreated = sub.createdAt instanceof Date ? sub.createdAt : new Date(sub.createdAt);
    const activeAtCall =
      subCreated <= createdAt &&
      (sub.status === "ACTIVE" ||
        sub.status === "TRIALING" ||
        sub.status === "PAST_DUE" ||
        (sub.status === "CANCELED" &&
          sub.cancelAtPeriodEnd &&
          sub.currentPeriodEnd &&
          new Date(sub.currentPeriodEnd) > createdAt));
    if (activeAtCall) {
      return {
        payerPlan: sub.plan,
        payerInterval: sub.interval === "year" || sub.interval === "month" ? sub.interval : "month",
      };
    }
  }

  const fallbackPlan = account?.allowancePlan ?? "FREE";
  if (fallbackPlan === "FREE") {
    return { payerPlan: "FREE", payerInterval: null };
  }
  const fallbackInterval = account?.allowanceKey?.startsWith("yearly:")
    ? "year"
    : sub?.interval === "year" || sub?.interval === "month"
      ? sub.interval
      : "month";
  return { payerPlan: fallbackPlan, payerInterval: fallbackInterval };
}

export function computeBackfillRow(gen, ledgerNet, payer) {
  const u = readUsage(gen.usage);
  const inputTokens = posInt(u.inputTokens);
  const audioInputTokens = Math.min(inputTokens, posInt(u.audioInputTokens));
  const outputTokens = posInt(u.outputTokens);
  const thoughtTokens = posInt(u.thoughtTokens);
  const searches = posInt(u.searches);
  const searchQueries = posInt(u.searchQueries) || searches;
  const searchInputTokens = posInt(u.searchInputTokens);
  const searchOutputTokens = posInt(u.searchOutputTokens);
  const isCompletedSpeech = gen.kind === "SPEECH" && gen.status === "COMPLETED";
  const audioSeconds =
    gen.kind === "SPEECH"
      ? isCompletedSpeech
        ? num(u.seconds)
        : 0
      : num(u.seconds);
  const chars = gen.kind === "SPEECH" && !isCompletedSpeech ? 0 : posInt(u.chars);
  const images =
    gen.kind === "IMAGE"
      ? gen.status === "COMPLETED"
        ? posInt(u.images) || 1
        : 0
      : posInt(u.images);

  let creditsCharged;
  let planCreditsCharged;
  if (ledgerNet && ledgerNet.count > 0) {
    creditsCharged = Math.max(0, Math.round(ledgerNet.netPlan + ledgerNet.netTopup));
    planCreditsCharged = Math.max(0, Math.min(creditsCharged, Math.round(ledgerNet.netPlan)));
  } else {
    creditsCharged = Math.max(0, Math.round(gen.chargedCredits || 0));
    planCreditsCharged = creditsCharged;
  }

  const providerCostUsd = computeBackfillProviderCostUsd(gen);
  const providerCostMicroUsd =
    Number.isFinite(providerCostUsd) && providerCostUsd > 0
      ? Math.round(providerCostUsd * MICRO_USD_PER_USD)
      : 0;
  const usdPerCredit = payerUsdPerCredit(payer.payerPlan, payer.payerInterval);
  const usdPerCreditMicro =
    Number.isFinite(usdPerCredit) && usdPerCredit > 0
      ? Math.round(usdPerCredit * MICRO_USD_PER_USD)
      : 0;
  const listValueMicroUsd = Math.round(creditsCharged * CREDIT_USD * MICRO_USD_PER_USD);
  const realizedValueMicroUsd = Math.round(
    planCreditsCharged * usdPerCredit * MICRO_USD_PER_USD
  );

  return {
    id: gen.id,
    createdAt: gen.createdAt,
    finishedAt: gen.finishedAt,
    kind: gen.kind,
    status: gen.status,
    modelKey: gen.modelKey,
    providerModelId: gen.providerModelId,
    billedAccountId: gen.billedAccountId,
    actorId: gen.actorId,
    payerPlan: payer.payerPlan,
    payerInterval: payer.payerInterval,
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
    creditsCharged,
    listValueMicroUsd,
    realizedValueMicroUsd,
    usdPerCreditMicro,
    priceBookVersion: BACKFILL_VERSION,
  };
}

/**
 * Scans finished generations without an `ai_cost_records` row in batches.
 * When `apply` is false (default), writes nothing and returns the summary.
 */
export async function runBackfill(client, { apply = false, batchSize = 200 } = {}) {
  let scanned = 0;
  let inserted = 0;
  let totalProviderCostMicroUsd = 0;
  let totalCreditsCharged = 0;
  const byKind = {};
  const byPlan = {};

  let cursorCreatedAt = new Date(0);
  let cursorId = "";

  while (true) {
    const { rows: gens } = await client.query(
      `SELECT g.id,
              g.created_at AS "createdAt",
              g.finished_at AS "finishedAt",
              g.kind,
              g.status,
              g.model_key AS "modelKey",
              g.provider_model_id AS "providerModelId",
              g.billed_account_id AS "billedAccountId",
              g.actor_id AS "actorId",
              g.charged_credits AS "chargedCredits",
              g.usage,
              ca.allowance_plan AS "allowancePlan",
              ca.allowance_key AS "allowanceKey",
              s.plan AS "subPlan",
              s.interval AS "subInterval",
              s.status AS "subStatus",
              s.created_at AS "subCreatedAt",
              s.cancel_at_period_end AS "subCancelAtPeriodEnd",
              s.current_period_end AS "subCurrentPeriodEnd",
              lg.idempotency_key AS "grantKey",
              lg.plan_delta AS "grantPlanDelta"
         FROM generations g
         LEFT JOIN ai_cost_records c ON c.id = g.id
         LEFT JOIN credit_accounts ca ON ca.id = g.billed_account_id
         LEFT JOIN subscriptions s ON s.user_id = ca.user_id
         LEFT JOIN LATERAL (
           SELECT cl.idempotency_key, cl.plan_delta
             FROM credit_ledger cl
            WHERE cl.account_id = g.billed_account_id
              AND cl.type = 'GRANT'
              AND cl.created_at <= g.created_at
            ORDER BY cl.created_at DESC
            LIMIT 1
         ) lg ON true
        WHERE g.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
          AND c.id IS NULL
          AND (g.created_at > $1 OR (g.created_at = $1 AND g.id > $2))
        ORDER BY g.created_at ASC, g.id ASC
        LIMIT $3`,
      [cursorCreatedAt, cursorId, batchSize]
    );

    if (gens.length === 0) break;

    const genIds = gens.map((g) => g.id);
    const { rows: ledgerAggs } = await client.query(
      `SELECT generation_id AS "generationId",
              COUNT(*)::int AS "count",
              COALESCE(SUM(-plan_delta), 0)::int AS "netPlan",
              COALESCE(SUM(-topup_delta), 0)::int AS "netTopup"
         FROM credit_ledger
        WHERE generation_id = ANY($1)
          AND type IN ('RESERVE', 'SETTLE', 'RELEASE')
        GROUP BY generation_id`,
      [genIds]
    );
    const ledgerByGen = new Map(ledgerAggs.map((r) => [r.generationId, r]));

    for (const g of gens) {
      scanned++;
      const account = g.allowancePlan
        ? { allowancePlan: g.allowancePlan, allowanceKey: g.allowanceKey }
        : null;
      const sub = g.subPlan
        ? {
            plan: g.subPlan,
            interval: g.subInterval,
            status: g.subStatus,
            createdAt: g.subCreatedAt,
            cancelAtPeriodEnd: g.subCancelAtPeriodEnd,
            currentPeriodEnd: g.subCurrentPeriodEnd,
          }
        : null;
      const priorGrant = g.grantKey
        ? { idempotencyKey: g.grantKey, planDelta: g.grantPlanDelta }
        : null;
      const payer = inferHistoricalPayer(g, account, sub, priorGrant);
      const row = computeBackfillRow(g, ledgerByGen.get(g.id) ?? null, payer);

      totalProviderCostMicroUsd += row.providerCostMicroUsd;
      totalCreditsCharged += row.creditsCharged;
      byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
      byPlan[row.payerPlan] = (byPlan[row.payerPlan] ?? 0) + 1;

      if (apply) {
        const res = await client.query(
          `INSERT INTO ai_cost_records (
              id, created_at, finished_at, kind, status, model_key, provider_model_id,
              billed_account_id, actor_id, payer_plan, payer_interval,
              input_tokens, audio_input_tokens, output_tokens, thought_tokens,
              searches, search_queries, search_input_tokens, search_output_tokens,
              audio_seconds, chars, images,
              provider_cost_micro_usd, credits_charged, list_value_micro_usd,
              realized_value_micro_usd, usd_per_credit_micro, price_book_version
            ) VALUES (
              $1, $2, $3, $4::"GenKind", $5::"GenStatus", $6, $7,
              $8, $9, $10::"PlanKey", $11,
              $12, $13, $14, $15,
              $16, $17, $18, $19,
              $20, $21, $22,
              $23, $24, $25,
              $26, $27, $28
            )
            ON CONFLICT (id) DO NOTHING`,
          [
            row.id,
            row.createdAt,
            row.finishedAt,
            row.kind,
            row.status,
            row.modelKey,
            row.providerModelId,
            row.billedAccountId,
            row.actorId,
            row.payerPlan,
            row.payerInterval,
            row.inputTokens,
            row.audioInputTokens,
            row.outputTokens,
            row.thoughtTokens,
            row.searches,
            row.searchQueries,
            row.searchInputTokens,
            row.searchOutputTokens,
            row.audioSeconds,
            row.chars,
            row.images,
            row.providerCostMicroUsd,
            row.creditsCharged,
            row.listValueMicroUsd,
            row.realizedValueMicroUsd,
            row.usdPerCreditMicro,
            row.priceBookVersion,
          ]
        );
        inserted += res.rowCount ?? 0;
      }
    }

    const last = gens[gens.length - 1];
    cursorCreatedAt = last.createdAt;
    cursorId = last.id;
    if (gens.length < batchSize) break;
  }

  return {
    apply,
    scanned,
    inserted,
    totalProviderCostMicroUsd,
    totalCreditsCharged,
    byKind,
    byPlan,
  };
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Set DATABASE_URL to the database to backfill.");
    process.exit(1);
  }
  const apply = process.argv.includes("--apply");
  const batchArg = process.argv.find((a) => a.startsWith("--batch="));
  const batchSize = batchArg ? Math.max(1, Number.parseInt(batchArg.slice(8), 10) || 200) : 200;

  const client = new pg.Client({ connectionString: pgConnectionString(url) });
  await client.connect();
  try {
    const summary = await runBackfill(client, { apply, batchSize });
    const usd = (summary.totalProviderCostMicroUsd / MICRO_USD_PER_USD).toFixed(6);
    if (apply) {
      console.log(
        `Applied backfill: scanned ${summary.scanned} missing finished generation(s), inserted ${summary.inserted} row(s), total provider cost $${usd}, total credits ${summary.totalCreditsCharged}.`
      );
    } else {
      console.log(
        `Dry run: would insert ${summary.scanned} row(s), total provider cost $${usd}, total credits ${summary.totalCreditsCharged}. Pass --apply to write.`
      );
    }
    if (summary.scanned > 0) {
      console.log(`  By kind: ${JSON.stringify(summary.byKind)}`);
      console.log(`  By plan: ${JSON.stringify(summary.byPlan)}`);
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
