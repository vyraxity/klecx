import "server-only";
import { db } from "@/server/db/client";
import { getBillingProvider } from "@/server/billing/get-provider";
import { readCreemEventData, readCreemEventFinancials } from "@/server/billing/creem";
import { resolveSubscriptionPlan } from "@/server/billing/entitlements";
import { startOfUtcDay } from "@/server/monitoring/search-usage";
import { Errors } from "@/server/http/errors";
import type { GenKind, PlanKey } from "@/server/db/generated/client";
import type { JobResult } from "./runner";

/**
 * Backoffice Step 3.2 — `rollup-costs` background job (hourly).
 *
 * Recomputes daily aggregate tables from scratch for each target UTC day
 * (never increments, so repeated runs and late rows are always idempotent):
 * - `cost_daily` (from `ai_cost_records`, BIGINT sums)
 * - `cost_daily_accounts` (per billed account, BIGINT sums)
 * - `cost_daily_user_breakdown` (per user, split by kind, model and paid-by-self vs other workspaces)
 * - `revenue_daily` (from `billing_events`, ex-tax micro-USD, deduplicated by tx/refund/dispute id)
 * - `usage_snapshot_daily` (storage bytes per kind, speech cache totals, emails sent, active/paying accounts)
 *
 * Default hourly run recomputes yesterday and today (UTC). Pass `{ backfill: true }`
 * or `{ from, to }` to recompute a historical range (up to 366 days per run).
 */

export const DAY_MS = 86_400_000;
export const MAX_ROLLUP_BACKFILL_DAYS = 366;
const CENTS_TO_MICRO_USD = BigInt(10_000);
const ZERO = BigInt(0);

const PAID_PLANS = new Set(["LITE", "STANDARD", "PRO"]);
const VALID_INTERVALS = new Set(["month", "year"]);

export interface RollupCostsOptions {
  /** Recompute a historical range (default: yesterday + today UTC). */
  backfill?: boolean;
  /** Inclusive UTC start day (optional; used with backfill or explicit range). */
  from?: Date;
  /** Inclusive UTC end day (optional; defaults to today UTC). */
  to?: Date;
}

export interface RollupDayCounts {
  costRows: number;
  accountRows: number;
  userBreakdownRows: number;
  revenueRows: number;
  snapshotUpdated: boolean;
}

type CostDailyRawRow = {
  kind: GenKind;
  model_key: string;
  payer_plan: PlanKey;
  calls: number;
  failed_calls: number;
  input_tokens: bigint | number | string;
  output_tokens: bigint | number | string;
  thought_tokens: bigint | number | string;
  audio_input_tokens: bigint | number | string;
  searches: number;
  search_queries: number;
  audio_seconds: number;
  images: number;
  provider_cost_micro_usd: bigint | number | string;
  credits_charged: bigint | number | string;
  list_value_micro_usd: bigint | number | string;
  realized_value_micro_usd: bigint | number | string;
  distinct_payers: number;
};

type CostAccountRawRow = {
  billed_account_id: string;
  user_id: string | null;
  payer_plan: PlanKey;
  payer_interval: string | null;
  calls: number;
  provider_cost_micro_usd: bigint | number | string;
  credits_charged: bigint | number | string;
  list_value_micro_usd: bigint | number | string;
  realized_value_micro_usd: bigint | number | string;
};

type CostUserBreakdownRawRow = {
  user_id: string;
  scope: string;
  kind: GenKind;
  model_key: string;
  calls: number;
  failed_calls: number;
  provider_cost_micro_usd: bigint | number | string;
  credits_charged: bigint | number | string;
  list_value_micro_usd: bigint | number | string;
  realized_value_micro_usd: bigint | number | string;
};

const toBigInt = (v: bigint | number | string | null | undefined): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.round(v));
  if (typeof v === "string" && v.length > 0) return BigInt(v);
  return ZERO;
};

const centsToMicroUsd = (cents: number): bigint =>
  BigInt(Math.round(cents)) * CENTS_TO_MICRO_USD;

function payloadObject(payload: unknown): unknown {
  return payload && typeof payload === "object"
    ? (payload as { object?: unknown }).object
    : undefined;
}

type RevenueBucket = {
  plan: string;
  interval: string;
  grossRevenueMicroUsd: bigint;
  taxMicroUsd: bigint;
  refundsMicroUsd: bigint;
  refundTaxMicroUsd: bigint;
  disputesMicroUsd: bigint;
  feeMicroUsd: bigint | null;
  paymentCount: number;
  refundCount: number;
  disputeCount: number;
};

async function computeRevenueRowsForDay(dayStart: Date, dayEnd: Date) {
  const events = await db.billingEvent.findMany({
    where: {
      receivedAt: { gte: dayStart, lt: dayEnd },
      type: { in: ["subscription.paid", "refund.created", "dispute.created"] },
      status: { not: "FAILED" },
    },
    select: {
      id: true,
      type: true,
      payload: true,
      userId: true,
    },
    orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
  });

  if (events.length === 0) return [];

  const parsed = events.map((e) => {
    const obj = payloadObject(e.payload);
    return {
      event: e,
      data: readCreemEventData(e.type, obj),
      fin: readCreemEventFinancials(e.type, obj),
    };
  });

  const requestIds = [
    ...new Set(
      parsed.map((p) => p.data.requestId).filter((v): v is string => Boolean(v))
    ),
  ];
  const userIds = [
    ...new Set(
      parsed
        .flatMap((p) => [p.event.userId, p.data.metadataUserId])
        .filter((v): v is string => Boolean(v))
    ),
  ];
  const providerSubIds = [
    ...new Set(
      parsed
        .map((p) => p.data.subscription?.id)
        .filter((v): v is string => Boolean(v))
    ),
  ];

  const [checkouts, subsByUser, subsByProvider] = await Promise.all([
    requestIds.length > 0
      ? db.billingCheckout.findMany({
          where: { id: { in: requestIds } },
          select: { id: true, plan: true, interval: true },
        })
      : Promise.resolve([]),
    userIds.length > 0
      ? db.subscription.findMany({
          where: { userId: { in: userIds } },
          select: { userId: true, plan: true, interval: true },
        })
      : Promise.resolve([]),
    providerSubIds.length > 0
      ? db.subscription.findMany({
          where: { providerSubscriptionId: { in: providerSubIds } },
          select: { providerSubscriptionId: true, plan: true, interval: true },
        })
      : Promise.resolve([]),
  ]);

  const checkoutMap = new Map(checkouts.map((c) => [c.id, c]));
  const subUserMap = new Map(subsByUser.map((s) => [s.userId, s]));
  const subProviderMap = new Map(
    subsByProvider
      .filter((s) => s.providerSubscriptionId)
      .map((s) => [s.providerSubscriptionId!, s])
  );

  let provider: ReturnType<typeof getBillingProvider> = null;
  try {
    provider = getBillingProvider();
  } catch {
    provider = null;
  }

  const resolvePlanInterval = (
    p: (typeof parsed)[number]
  ): { plan: string; interval: string } => {
    const productId = p.data.subscription?.productId;
    if (productId && provider) {
      const fromProduct = provider.planForProduct(productId);
      if (fromProduct) return fromProduct;
    }
    if (p.data.metadataPlan && PAID_PLANS.has(p.data.metadataPlan)) {
      const interval =
        p.data.metadataInterval && VALID_INTERVALS.has(p.data.metadataInterval)
          ? p.data.metadataInterval
          : "";
      return { plan: p.data.metadataPlan, interval };
    }
    if (p.data.requestId) {
      const ch = checkoutMap.get(p.data.requestId);
      if (ch) return { plan: ch.plan, interval: ch.interval };
    }
    const provSub = p.data.subscription?.id
      ? subProviderMap.get(p.data.subscription.id)
      : undefined;
    if (provSub) return { plan: provSub.plan, interval: provSub.interval };
    const uid = p.event.userId ?? p.data.metadataUserId;
    const userSub = uid ? subUserMap.get(uid) : undefined;
    if (userSub) return { plan: userSub.plan, interval: userSub.interval };
    return { plan: "UNKNOWN", interval: "" };
  };

  const seenPayments = new Set<string>();
  const seenRefunds = new Set<string>();
  const seenDisputes = new Set<string>();
  const buckets = new Map<string, RevenueBucket>();

  const getBucket = (plan: string, interval: string): RevenueBucket => {
    const key = `${plan}|${interval}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        plan,
        interval,
        grossRevenueMicroUsd: ZERO,
        taxMicroUsd: ZERO,
        refundsMicroUsd: ZERO,
        refundTaxMicroUsd: ZERO,
        disputesMicroUsd: ZERO,
        feeMicroUsd: null,
        paymentCount: 0,
        refundCount: 0,
        disputeCount: 0,
      };
      buckets.set(key, b);
    }
    return b;
  };

  for (const p of parsed) {
    const { plan, interval } = resolvePlanInterval(p);
    if (p.event.type === "subscription.paid") {
      const dedupeKey = p.fin.transactionId ?? p.event.id;
      if (seenPayments.has(dedupeKey)) continue;
      seenPayments.add(dedupeKey);
      const b = getBucket(plan, interval);
      b.grossRevenueMicroUsd += centsToMicroUsd(p.fin.grossPaymentCents);
      b.taxMicroUsd += centsToMicroUsd(p.fin.taxCents);
      b.paymentCount += 1;
      if (p.fin.feeCents !== null) {
        b.feeMicroUsd = (b.feeMicroUsd ?? ZERO) + centsToMicroUsd(p.fin.feeCents);
      }
    } else if (p.event.type === "refund.created") {
      const dedupeKey = p.fin.refundId ?? p.event.id;
      if (seenRefunds.has(dedupeKey)) continue;
      seenRefunds.add(dedupeKey);
      const b = getBucket(plan, interval);
      b.refundsMicroUsd += centsToMicroUsd(p.fin.refundExTaxCents);
      b.refundTaxMicroUsd += centsToMicroUsd(p.fin.refundTaxCents);
      b.refundCount += 1;
    } else if (p.event.type === "dispute.created") {
      const dedupeKey = p.fin.disputeId ?? p.event.id;
      if (seenDisputes.has(dedupeKey)) continue;
      seenDisputes.add(dedupeKey);
      const b = getBucket(plan, interval);
      b.disputesMicroUsd += centsToMicroUsd(p.fin.disputeExTaxCents);
      b.disputeCount += 1;
    }
  }

  return [...buckets.values()].map((b) => ({
    day: dayStart,
    plan: b.plan,
    interval: b.interval,
    grossRevenueMicroUsd: b.grossRevenueMicroUsd,
    taxMicroUsd: b.taxMicroUsd,
    refundsMicroUsd: b.refundsMicroUsd,
    refundTaxMicroUsd: b.refundTaxMicroUsd,
    disputesMicroUsd: b.disputesMicroUsd,
    feeMicroUsd: b.feeMicroUsd,
    paymentCount: b.paymentCount,
    refundCount: b.refundCount,
    disputeCount: b.disputeCount,
  }));
}

async function computePointInTimeUsageSnapshot(now: Date) {
  const [attRows, speechRows, exportRows, supportRows, subs] = await Promise.all([
    db.$queryRaw<{ bytes: bigint | number | null; count: number }[]>`
      SELECT COALESCE(SUM(bytes::bigint), 0)::bigint AS bytes, COUNT(*)::int AS count
      FROM attachments
      WHERE status = 'READY' AND deleted_at IS NULL
    `,
    db.$queryRaw<{ bytes: bigint | number | null; count: number; seconds: number }[]>`
      SELECT
        COALESCE(SUM(bytes::bigint), 0)::bigint AS bytes,
        COUNT(*)::int AS count,
        COALESCE(SUM(seconds), 0)::double precision AS seconds
      FROM speech_cache
    `,
    db.$queryRaw<{ bytes: bigint | number | null }[]>`
      SELECT COALESCE(SUM(bytes::bigint), 0)::bigint AS bytes
      FROM data_exports
      WHERE status = 'READY' AND storage_id IS NOT NULL AND bytes IS NOT NULL
    `,
    db.$queryRaw<{ bytes: bigint | number | null }[]>`
      SELECT COALESCE(SUM(bytes::bigint), 0)::bigint AS bytes
      FROM support_attachments
    `,
    db.subscription.findMany({
      where: { status: { in: ["ACTIVE", "TRIALING", "PAST_DUE", "CANCELED"] } },
      select: {
        plan: true,
        interval: true,
        status: true,
        currentPeriodEnd: true,
        cancelAtPeriodEnd: true,
        lastEventAt: true,
      },
    }),
  ]);

  let payingLiteMonth = 0;
  let payingLiteYear = 0;
  let payingStandardMonth = 0;
  let payingStandardYear = 0;
  let payingProMonth = 0;
  let payingProYear = 0;

  for (const sub of subs) {
    const resolved = resolveSubscriptionPlan(sub, now);
    const isYear = sub.interval === "year";
    if (resolved.plan === "LITE") {
      if (isYear) payingLiteYear++;
      else payingLiteMonth++;
    } else if (resolved.plan === "STANDARD") {
      if (isYear) payingStandardYear++;
      else payingStandardMonth++;
    } else if (resolved.plan === "PRO") {
      if (isYear) payingProYear++;
      else payingProMonth++;
    }
  }

  return {
    attachmentBytes: toBigInt(attRows[0]?.bytes),
    attachmentCount: Number(attRows[0]?.count ?? 0),
    speechCacheBytes: toBigInt(speechRows[0]?.bytes),
    speechCacheEntries: Number(speechRows[0]?.count ?? 0),
    speechCacheSeconds: Number(speechRows[0]?.seconds ?? 0),
    exportBytes: toBigInt(exportRows[0]?.bytes),
    supportScreenshotBytes: toBigInt(supportRows[0]?.bytes),
    payingLiteMonth,
    payingLiteYear,
    payingStandardMonth,
    payingStandardYear,
    payingProMonth,
    payingProYear,
  };
}

/**
 * Recomputes all daily rollup tables for one UTC calendar day atomically.
 * Safe to run repeatedly on the same day.
 */
export async function rollupDay(
  dayInput: Date,
  now: Date = new Date()
): Promise<RollupDayCounts> {
  const dayStart = startOfUtcDay(dayInput);
  const dayEnd = new Date(dayStart.getTime() + DAY_MS);
  const todayUtc = startOfUtcDay(now);
  const isToday = dayStart.getTime() === todayUtc.getTime();

  const [
    costDailyRaw,
    accountRaw,
    userBreakdownRaw,
    revenueRows,
    notifEmails,
    directEmailsRaw,
    activeRaw,
    existingSnapshot,
  ] = await Promise.all([
    db.$queryRaw<CostDailyRawRow[]>`
      SELECT
        kind,
        model_key,
        payer_plan,
        COUNT(*)::int AS calls,
        COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_calls,
        COALESCE(SUM(input_tokens::bigint), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens::bigint), 0)::bigint AS output_tokens,
        COALESCE(SUM(thought_tokens::bigint), 0)::bigint AS thought_tokens,
        COALESCE(SUM(audio_input_tokens::bigint), 0)::bigint AS audio_input_tokens,
        COALESCE(SUM(searches), 0)::int AS searches,
        COALESCE(SUM(search_queries), 0)::int AS search_queries,
        COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
        COALESCE(SUM(images), 0)::int AS images,
        COALESCE(SUM(provider_cost_micro_usd::bigint), 0)::bigint AS provider_cost_micro_usd,
        COALESCE(SUM(credits_charged::bigint), 0)::bigint AS credits_charged,
        COALESCE(SUM(list_value_micro_usd::bigint), 0)::bigint AS list_value_micro_usd,
        COALESCE(SUM(realized_value_micro_usd::bigint), 0)::bigint AS realized_value_micro_usd,
        COUNT(DISTINCT billed_account_id)::int AS distinct_payers
      FROM ai_cost_records
      WHERE created_at >= ${dayStart} AND created_at < ${dayEnd}
      GROUP BY kind, model_key, payer_plan
    `,
    db.$queryRaw<CostAccountRawRow[]>`
      SELECT
        r.billed_account_id,
        MAX(ca.user_id) AS user_id,
        (ARRAY_AGG(r.payer_plan ORDER BY r.created_at DESC, r.id DESC))[1] AS payer_plan,
        (ARRAY_AGG(r.payer_interval ORDER BY r.created_at DESC, r.id DESC))[1] AS payer_interval,
        COUNT(*)::int AS calls,
        COALESCE(SUM(r.provider_cost_micro_usd::bigint), 0)::bigint AS provider_cost_micro_usd,
        COALESCE(SUM(r.credits_charged::bigint), 0)::bigint AS credits_charged,
        COALESCE(SUM(r.list_value_micro_usd::bigint), 0)::bigint AS list_value_micro_usd,
        COALESCE(SUM(r.realized_value_micro_usd::bigint), 0)::bigint AS realized_value_micro_usd
      FROM ai_cost_records r
      LEFT JOIN credit_accounts ca ON ca.id = r.billed_account_id
      WHERE r.created_at >= ${dayStart} AND r.created_at < ${dayEnd}
      GROUP BY r.billed_account_id
    `,
    db.$queryRaw<CostUserBreakdownRawRow[]>`
      WITH resolved AS (
        SELECT
          r.*,
          COALESCE(ca.user_id, r.billed_account_id) AS payer_user_id
        FROM ai_cost_records r
        LEFT JOIN credit_accounts ca ON ca.id = r.billed_account_id
        WHERE r.created_at >= ${dayStart} AND r.created_at < ${dayEnd}
      )
      SELECT
        payer_user_id AS user_id,
        'PAID_BY_USER'::text AS scope,
        kind,
        model_key,
        COUNT(*)::int AS calls,
        COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_calls,
        COALESCE(SUM(provider_cost_micro_usd::bigint), 0)::bigint AS provider_cost_micro_usd,
        COALESCE(SUM(credits_charged::bigint), 0)::bigint AS credits_charged,
        COALESCE(SUM(list_value_micro_usd::bigint), 0)::bigint AS list_value_micro_usd,
        COALESCE(SUM(realized_value_micro_usd::bigint), 0)::bigint AS realized_value_micro_usd
      FROM resolved
      GROUP BY payer_user_id, kind, model_key
      UNION ALL
      SELECT
        actor_id AS user_id,
        'OTHER_WORKSPACE'::text AS scope,
        kind,
        model_key,
        COUNT(*)::int AS calls,
        COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_calls,
        COALESCE(SUM(provider_cost_micro_usd::bigint), 0)::bigint AS provider_cost_micro_usd,
        COALESCE(SUM(credits_charged::bigint), 0)::bigint AS credits_charged,
        COALESCE(SUM(list_value_micro_usd::bigint), 0)::bigint AS list_value_micro_usd,
        COALESCE(SUM(realized_value_micro_usd::bigint), 0)::bigint AS realized_value_micro_usd
      FROM resolved
      WHERE actor_id <> payer_user_id
      GROUP BY actor_id, kind, model_key
    `,
    computeRevenueRowsForDay(dayStart, dayEnd),
    db.notification.count({
      where: {
        emailStatus: "SENT",
        createdAt: { gte: dayStart, lt: dayEnd },
      },
    }),
    db.$queryRaw<{ total: bigint | number | null }[]>`
      SELECT COALESCE(SUM(count), 0)::bigint AS total
      FROM email_send_daily
      WHERE day = ${dayStart}::date
    `,
    db.$queryRaw<{ count: number }[]>`
      SELECT COUNT(DISTINCT uid)::int AS count
      FROM (
        SELECT actor_id AS uid FROM ai_cost_records WHERE created_at >= ${dayStart} AND created_at < ${dayEnd}
        UNION
        SELECT "userId" AS uid FROM sessions WHERE "updatedAt" >= ${dayStart} AND "updatedAt" < ${dayEnd}
        UNION
        SELECT actor_id AS uid FROM activity_log WHERE created_at >= ${dayStart} AND created_at < ${dayEnd}
      ) active_users
    `,
    db.usageSnapshotDaily.findUnique({
      where: { day: dayStart },
      select: { day: true },
    }),
  ]);

  const emailsNotification = notifEmails;
  const emailsAuth = Number(directEmailsRaw[0]?.total ?? 0);
  const emailsSent = emailsNotification + emailsAuth;
  const activeAccounts = Number(activeRaw[0]?.count ?? 0);

  // Capture fresh point-in-time storage & paying-account counts for today or when
  // no snapshot exists yet for that day; preserve historical snapshots on re-runs.
  const pointInTime =
    isToday || !existingSnapshot
      ? await computePointInTimeUsageSnapshot(now)
      : null;

  const costDailyData = costDailyRaw.map((r) => ({
    day: dayStart,
    kind: r.kind,
    modelKey: r.model_key,
    payerPlan: r.payer_plan,
    calls: Number(r.calls),
    failedCalls: Number(r.failed_calls),
    inputTokens: toBigInt(r.input_tokens),
    outputTokens: toBigInt(r.output_tokens),
    thoughtTokens: toBigInt(r.thought_tokens),
    audioInputTokens: toBigInt(r.audio_input_tokens),
    searches: Number(r.searches),
    searchQueries: Number(r.search_queries),
    audioSeconds: Number(r.audio_seconds),
    images: Number(r.images),
    providerCostMicroUsd: toBigInt(r.provider_cost_micro_usd),
    creditsCharged: toBigInt(r.credits_charged),
    listValueMicroUsd: toBigInt(r.list_value_micro_usd),
    realizedValueMicroUsd: toBigInt(r.realized_value_micro_usd),
    distinctPayers: Number(r.distinct_payers),
  }));

  const accountData = accountRaw.map((r) => ({
    day: dayStart,
    billedAccountId: r.billed_account_id,
    userId: r.user_id,
    payerPlan: r.payer_plan,
    payerInterval: r.payer_interval,
    calls: Number(r.calls),
    providerCostMicroUsd: toBigInt(r.provider_cost_micro_usd),
    creditsCharged: toBigInt(r.credits_charged),
    listValueMicroUsd: toBigInt(r.list_value_micro_usd),
    realizedValueMicroUsd: toBigInt(r.realized_value_micro_usd),
  }));

  const breakdownData = userBreakdownRaw.map((r) => ({
    day: dayStart,
    userId: r.user_id,
    scope: r.scope,
    kind: r.kind,
    modelKey: r.model_key,
    calls: Number(r.calls),
    failedCalls: Number(r.failed_calls),
    providerCostMicroUsd: toBigInt(r.provider_cost_micro_usd),
    creditsCharged: toBigInt(r.credits_charged),
    listValueMicroUsd: toBigInt(r.list_value_micro_usd),
    realizedValueMicroUsd: toBigInt(r.realized_value_micro_usd),
  }));

  await db.$transaction(async (tx) => {
    await tx.costDaily.deleteMany({ where: { day: dayStart } });
    if (costDailyData.length > 0) {
      await tx.costDaily.createMany({ data: costDailyData });
    }

    await tx.costDailyAccount.deleteMany({ where: { day: dayStart } });
    if (accountData.length > 0) {
      await tx.costDailyAccount.createMany({ data: accountData });
    }

    await tx.costDailyUserBreakdown.deleteMany({ where: { day: dayStart } });
    if (breakdownData.length > 0) {
      await tx.costDailyUserBreakdown.createMany({ data: breakdownData });
    }

    await tx.revenueDaily.deleteMany({ where: { day: dayStart } });
    if (revenueRows.length > 0) {
      await tx.revenueDaily.createMany({ data: revenueRows });
    }

    if (pointInTime) {
      await tx.usageSnapshotDaily.upsert({
        where: { day: dayStart },
        create: {
          day: dayStart,
          ...pointInTime,
          emailsSent,
          emailsNotification,
          emailsAuth,
          activeAccounts,
        },
        update: {
          ...pointInTime,
          emailsSent,
          emailsNotification,
          emailsAuth,
          activeAccounts,
        },
      });
    } else {
      await tx.usageSnapshotDaily.update({
        where: { day: dayStart },
        data: {
          emailsSent,
          emailsNotification,
          emailsAuth,
          activeAccounts,
        },
      });
    }
  });

  return {
    costRows: costDailyData.length,
    accountRows: accountData.length,
    userBreakdownRows: breakdownData.length,
    revenueRows: revenueRows.length,
    snapshotUpdated: true,
  };
}

async function earliestDataDay(fallback: Date): Promise<Date> {
  const rows = await db.$queryRaw<{ earliest: Date | null }[]>`
    SELECT LEAST(
      (SELECT MIN(created_at) FROM ai_cost_records),
      (SELECT MIN(received_at) FROM billing_events),
      (SELECT MIN(created_at) FROM notifications WHERE email_status = 'SENT'),
      (SELECT MIN(day)::timestamp FROM email_send_daily)
    ) AS earliest
  `;
  const earliest = rows[0]?.earliest;
  return earliest ? startOfUtcDay(new Date(earliest)) : fallback;
}

/**
 * `rollup-costs` job entry point (hourly).
 * Default: recomputes yesterday and today (UTC).
 * With `{ from, to }` or `{ backfill: true }`: recomputes the requested UTC day range.
 */
export async function rollupCosts(
  now: Date = new Date(),
  opts: RollupCostsOptions = {}
): Promise<JobResult> {
  const todayUtc = startOfUtcDay(now);
  let start: Date;
  let end: Date;

  if (opts.from || opts.to) {
    end = startOfUtcDay(opts.to ?? todayUtc);
    start = startOfUtcDay(opts.from ?? end);
    if (end < start) {
      throw Errors.badRequest("`to` must not be before `from`", "invalid_range");
    }
  } else if (opts.backfill) {
    end = todayUtc;
    start = await earliestDataDay(todayUtc);
  } else {
    // Hourly default: recompute yesterday and today (UTC) so late rows are caught.
    end = todayUtc;
    start = new Date(todayUtc.getTime() - DAY_MS);
  }

  const totalDays = Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;
  if (totalDays > MAX_ROLLUP_BACKFILL_DAYS) {
    if (opts.from || opts.to) {
      throw Errors.badRequest(
        `At most ${MAX_ROLLUP_BACKFILL_DAYS} days per rollup run`,
        "range_too_long"
      );
    }
    // Unbounded backfill: cap to the latest 366 days and signal `more: true`.
    start = new Date(end.getTime() - (MAX_ROLLUP_BACKFILL_DAYS - 1) * DAY_MS);
  }

  let days = 0;
  let costRows = 0;
  let accountRows = 0;
  let userBreakdownRows = 0;
  let revenueRows = 0;
  let snapshots = 0;

  for (let t = start.getTime(); t <= end.getTime(); t += DAY_MS) {
    const out = await rollupDay(new Date(t), now);
    days++;
    costRows += out.costRows;
    accountRows += out.accountRows;
    userBreakdownRows += out.userBreakdownRows;
    revenueRows += out.revenueRows;
    if (out.snapshotUpdated) snapshots++;
  }

  return {
    days,
    costRows,
    accountRows,
    userBreakdownRows,
    revenueRows,
    snapshots,
    failed: 0,
    more: totalDays > MAX_ROLLUP_BACKFILL_DAYS,
  };
}
