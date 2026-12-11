import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { PLANS, type PlanKey } from "@/server/billing/plans";
import {
  DAILY_SEARCH_REQUEST_CAP,
  FREE_SEARCH_REQUESTS_PER_MONTH,
  MICRO_USD_PER_USD,
} from "@/lib/ai/provider-prices";
import { startOfUtcDay, startOfUtcMonth } from "@/server/monitoring/search-usage";
import { percentile } from "@/server/services/metrics";

/**
 * Backoffice Step 3.2 — admin cost & daily usage services.
 *
 * Every query reads **only** the pre-aggregated daily tables (`cost_daily`,
 * `cost_daily_accounts`, `cost_daily_user_breakdown`, `revenue_daily`,
 * `usage_snapshot_daily`) so every endpoint stays fast (< 300 ms) even over a
 * full year of data, and never returns per-call lists or content (guide A4).
 *
 * All money values are integer micro-USD (1 USD = 1,000,000); days are UTC.
 */

export const MAX_COST_RANGE_DAYS = 366;
export const DEFAULT_COST_RANGE_DAYS = 30;
const DAY_MS = 86_400_000;

export type UtcDayRangeInput = {
  from?: string;
  to?: string;
};

export type ResolvedUtcDayRange = {
  start: Date;
  end: Date;
  from: string;
  to: string;
  days: number;
};

export type CostGroupBy = "none" | "kind" | "model" | "plan";
export type CostBreakdownBy = "kind" | "model" | "plan";

const formatDay = (d: Date): string => d.toISOString().slice(0, 10);
const num = (v: bigint | number | string | null | undefined): number => Number(v ?? 0);
const roundRatio = (n: number): number => Math.round(n * 10_000) / 10_000;

function parseDayOrThrow(raw: string, label: string): Date {
  const d = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw Errors.badRequest(`Invalid ${label} date`, "invalid_range");
  }
  return d;
}

/**
 * Resolves inclusive UTC day range `[from, to]`, defaulting to the last 30 UTC
 * days ending today, and enforcing `from <= to` and `days <= 366`.
 */
export function resolveCostRange(
  input: UtcDayRangeInput,
  now: Date = new Date()
): ResolvedUtcDayRange {
  const today = startOfUtcDay(now);
  const end = input.to ? parseDayOrThrow(input.to, "to") : today;
  const start = input.from
    ? parseDayOrThrow(input.from, "from")
    : new Date(end.getTime() - (DEFAULT_COST_RANGE_DAYS - 1) * DAY_MS);

  if (end < start) {
    throw Errors.badRequest("`to` must not be before `from`", "invalid_range");
  }
  const days = Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;
  if (days > MAX_COST_RANGE_DAYS) {
    throw Errors.badRequest(`At most ${MAX_COST_RANGE_DAYS} days`, "range_too_long");
  }
  return {
    start,
    end,
    from: formatDay(start),
    to: formatDay(end),
    days,
  };
}

function enumerateDays(start: Date, end: Date): string[] {
  const out: string[] = [];
  for (let t = start.getTime(); t <= end.getTime(); t += DAY_MS) {
    out.push(formatDay(new Date(t)));
  }
  return out;
}

type CostMetrics = {
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  audioInputTokens: number;
  searches: number;
  searchQueries: number;
  audioSeconds: number;
  images: number;
  providerCostMicroUsd: number;
  creditsCharged: number;
  listValueMicroUsd: number;
  realizedValueMicroUsd: number;
  marginMicroUsd: number;
};

const emptyCostMetrics = (): CostMetrics => ({
  calls: 0,
  failedCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  thoughtTokens: 0,
  audioInputTokens: 0,
  searches: 0,
  searchQueries: 0,
  audioSeconds: 0,
  images: 0,
  providerCostMicroUsd: 0,
  creditsCharged: 0,
  listValueMicroUsd: 0,
  realizedValueMicroUsd: 0,
  marginMicroUsd: 0,
});

type RawCostAgg = {
  calls: bigint | number | null;
  failed_calls: bigint | number | null;
  input_tokens: bigint | number | null;
  output_tokens: bigint | number | null;
  thought_tokens: bigint | number | null;
  audio_input_tokens: bigint | number | null;
  searches: bigint | number | null;
  search_queries: bigint | number | null;
  audio_seconds: number | null;
  images: bigint | number | null;
  provider_cost_micro_usd: bigint | number | null;
  credits_charged: bigint | number | null;
  list_value_micro_usd: bigint | number | null;
  realized_value_micro_usd: bigint | number | null;
};

type RawRevenueAgg = {
  gross_revenue_micro_usd: bigint | number | null;
  tax_micro_usd: bigint | number | null;
  refunds_micro_usd: bigint | number | null;
  fee_micro_usd: bigint | number | null;
  fee_rows: bigint | number | null;
  payment_count: bigint | number | null;
  refund_count: bigint | number | null;
  dispute_count: bigint | number | null;
};

function toCostMetrics(row?: RawCostAgg | null): CostMetrics {
  if (!row) return emptyCostMetrics();
  const providerCostMicroUsd = num(row.provider_cost_micro_usd);
  const realizedValueMicroUsd = num(row.realized_value_micro_usd);
  return {
    calls: num(row.calls),
    failedCalls: num(row.failed_calls),
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    thoughtTokens: num(row.thought_tokens),
    audioInputTokens: num(row.audio_input_tokens),
    searches: num(row.searches),
    searchQueries: num(row.search_queries),
    audioSeconds: Math.round(Number(row.audio_seconds ?? 0) * 100) / 100,
    images: num(row.images),
    providerCostMicroUsd,
    creditsCharged: num(row.credits_charged),
    listValueMicroUsd: num(row.list_value_micro_usd),
    realizedValueMicroUsd,
    marginMicroUsd: realizedValueMicroUsd - providerCostMicroUsd,
  };
}

async function queryPeriodSummary(start: Date, end: Date, days: number) {
  const [costRows, revRows] = await Promise.all([
    db.$queryRaw<RawCostAgg[]>`
      SELECT
        COALESCE(SUM(calls), 0)::bigint AS calls,
        COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
        COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
        COALESCE(SUM(searches), 0)::bigint AS searches,
        COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
        COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
        COALESCE(SUM(images), 0)::bigint AS images,
        COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
        COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
        COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
        COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
      FROM cost_daily
      WHERE day >= ${start}::date AND day <= ${end}::date
    `,
    db.$queryRaw<RawRevenueAgg[]>`
      SELECT
        COALESCE(SUM(gross_revenue_micro_usd), 0)::bigint AS gross_revenue_micro_usd,
        COALESCE(SUM(tax_micro_usd), 0)::bigint AS tax_micro_usd,
        COALESCE(SUM(refunds_micro_usd), 0)::bigint AS refunds_micro_usd,
        SUM(fee_micro_usd)::bigint AS fee_micro_usd,
        COUNT(fee_micro_usd)::bigint AS fee_rows,
        COALESCE(SUM(payment_count), 0)::bigint AS payment_count,
        COALESCE(SUM(refund_count), 0)::bigint AS refund_count,
        COALESCE(SUM(dispute_count), 0)::bigint AS dispute_count
      FROM revenue_daily
      WHERE day >= ${start}::date AND day <= ${end}::date
    `,
  ]);

  const c = toCostMetrics(costRows[0]);
  const r = revRows[0];
  const grossRevenueMicroUsd = num(r?.gross_revenue_micro_usd);
  const taxMicroUsd = num(r?.tax_micro_usd);
  const refundsMicroUsd = num(r?.refunds_micro_usd);
  const netRevenueBeforeFeesMicroUsd = grossRevenueMicroUsd - refundsMicroUsd;
  const providerFeeMicroUsd = num(r?.fee_rows) > 0 ? num(r?.fee_micro_usd) : null;
  const listMarginMicroUsd = c.listValueMicroUsd - c.providerCostMicroUsd;

  return {
    from: formatDay(start),
    to: formatDay(end),
    days,
    ...c,
    marginPct:
      c.realizedValueMicroUsd > 0
        ? roundRatio(c.marginMicroUsd / c.realizedValueMicroUsd)
        : null,
    listMarginMicroUsd,
    listMarginPct:
      c.listValueMicroUsd > 0
        ? roundRatio(listMarginMicroUsd / c.listValueMicroUsd)
        : null,
    grossRevenueMicroUsd,
    taxMicroUsd,
    refundsMicroUsd,
    netRevenueBeforeFeesMicroUsd,
    providerFeeMicroUsd,
    paymentCount: num(r?.payment_count),
    refundCount: num(r?.refund_count),
    disputeCount: num(r?.dispute_count),
    breakageMicroUsd: netRevenueBeforeFeesMicroUsd - c.realizedValueMicroUsd,
  };
}

/**
 * `GET /api/v1/admin/costs/summary` (`costs.read`)
 * Totals for `[from, to]` and the immediately preceding equal-length period,
 * plus month-to-date and daily search allowance usage.
 */
export async function getAdminCostSummary(
  caller: AdminCaller,
  rangeInput: UtcDayRangeInput = {},
  now: Date = new Date()
) {
  requireAdminPermission(caller, "costs.read");
  const range = resolveCostRange(rangeInput, now);
  const prevEnd = new Date(range.start.getTime() - DAY_MS);
  const prevStart = new Date(prevEnd.getTime() - (range.days - 1) * DAY_MS);
  const monthStart = startOfUtcMonth(range.end);
  const todayUtc = startOfUtcDay(now);

  const [current, previous, mtdSearchRows, todaySearchRows] = await Promise.all([
    queryPeriodSummary(range.start, range.end, range.days),
    queryPeriodSummary(prevStart, prevEnd, range.days),
    db.$queryRaw<{ requests: bigint | number | null; queries: bigint | number | null }[]>`
      SELECT
        COALESCE(SUM(searches), 0)::bigint AS requests,
        COALESCE(SUM(search_queries), 0)::bigint AS queries
      FROM cost_daily
      WHERE day >= ${monthStart}::date AND day <= ${range.end}::date
    `,
    db.$queryRaw<{ requests: bigint | number | null }[]>`
      SELECT COALESCE(SUM(searches), 0)::bigint AS requests
      FROM cost_daily
      WHERE day = ${todayUtc}::date
    `,
  ]);

  const monthToDateRequests = num(mtdSearchRows[0]?.requests);
  const monthToDateQueries = num(mtdSearchRows[0]?.queries);
  const todayRequests = num(todaySearchRows[0]?.requests);

  return {
    range: { from: range.from, to: range.to, days: range.days },
    current,
    previous,
    searches: {
      month: formatDay(monthStart).slice(0, 7),
      monthToDateRequests,
      monthToDateQueries,
      freeRequestsPerMonth: FREE_SEARCH_REQUESTS_PER_MONTH,
      freeRequestsRemaining: Math.max(
        0,
        FREE_SEARCH_REQUESTS_PER_MONTH - monthToDateRequests
      ),
      today: formatDay(todayUtc),
      todayRequests,
      dailyRequestCap: DAILY_SEARCH_REQUEST_CAP,
    },
  };
}

/**
 * `GET /api/v1/admin/costs/timeseries?groupBy=kind|model|plan` (`costs.read`)
 * Per-day cost and revenue metrics across `[from, to]` (every UTC day included).
 */
export async function getAdminCostTimeseries(
  caller: AdminCaller,
  rangeInput: UtcDayRangeInput = {},
  groupBy: CostGroupBy = "none",
  now: Date = new Date()
) {
  requireAdminPermission(caller, "costs.read");
  const range = resolveCostRange(rangeInput, now);
  const allDays = enumerateDays(range.start, range.end);

  type RawDayGroupRow = RawCostAgg & { day: Date; grp: string | null };
  type RawDayRevRow = {
    day: Date;
    gross_revenue_micro_usd: bigint | number | null;
    refunds_micro_usd: bigint | number | null;
  };

  const costQuery =
    groupBy === "kind"
      ? db.$queryRaw<RawDayGroupRow[]>`
          SELECT
            day,
            kind::text AS grp,
            COALESCE(SUM(calls), 0)::bigint AS calls,
            COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
            COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
            COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
            COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
            COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
            COALESCE(SUM(searches), 0)::bigint AS searches,
            COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
            COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
            COALESCE(SUM(images), 0)::bigint AS images,
            COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
            COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
            COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
            COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
          FROM cost_daily
          WHERE day >= ${range.start}::date AND day <= ${range.end}::date
          GROUP BY day, kind
          ORDER BY day ASC
        `
      : groupBy === "model"
        ? db.$queryRaw<RawDayGroupRow[]>`
            SELECT
              day,
              model_key AS grp,
              COALESCE(SUM(calls), 0)::bigint AS calls,
              COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
              COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
              COALESCE(SUM(searches), 0)::bigint AS searches,
              COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
              COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
              COALESCE(SUM(images), 0)::bigint AS images,
              COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
              COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
              COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
              COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
            FROM cost_daily
            WHERE day >= ${range.start}::date AND day <= ${range.end}::date
            GROUP BY day, model_key
            ORDER BY day ASC
          `
        : groupBy === "plan"
          ? db.$queryRaw<RawDayGroupRow[]>`
              SELECT
                day,
                payer_plan::text AS grp,
                COALESCE(SUM(calls), 0)::bigint AS calls,
                COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
                COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
                COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
                COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
                COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
                COALESCE(SUM(searches), 0)::bigint AS searches,
                COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
                COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
                COALESCE(SUM(images), 0)::bigint AS images,
                COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
                COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
                COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
                COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
              FROM cost_daily
              WHERE day >= ${range.start}::date AND day <= ${range.end}::date
              GROUP BY day, payer_plan
              ORDER BY day ASC
            `
          : db.$queryRaw<RawDayGroupRow[]>`
              SELECT
                day,
                NULL::text AS grp,
                COALESCE(SUM(calls), 0)::bigint AS calls,
                COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
                COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
                COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
                COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
                COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
                COALESCE(SUM(searches), 0)::bigint AS searches,
                COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
                COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
                COALESCE(SUM(images), 0)::bigint AS images,
                COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
                COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
                COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
                COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
              FROM cost_daily
              WHERE day >= ${range.start}::date AND day <= ${range.end}::date
              GROUP BY day
              ORDER BY day ASC
            `;

  const [costRows, revRows] = await Promise.all([
    costQuery,
    db.$queryRaw<RawDayRevRow[]>`
      SELECT
        day,
        COALESCE(SUM(gross_revenue_micro_usd), 0)::bigint AS gross_revenue_micro_usd,
        COALESCE(SUM(refunds_micro_usd), 0)::bigint AS refunds_micro_usd
      FROM revenue_daily
      WHERE day >= ${range.start}::date AND day <= ${range.end}::date
      GROUP BY day
    `,
  ]);

  const byDay = new Map(
    allDays.map((d) => [
      d,
      {
        day: d,
        ...emptyCostMetrics(),
        grossRevenueMicroUsd: 0,
        refundsMicroUsd: 0,
        ...(groupBy !== "none" ? { groups: {} as Record<string, CostMetrics> } : {}),
      },
    ])
  );

  for (const row of costRows) {
    const key = formatDay(new Date(row.day));
    const entry = byDay.get(key);
    if (!entry) continue;
    const m = toCostMetrics(row);
    entry.calls += m.calls;
    entry.failedCalls += m.failedCalls;
    entry.inputTokens += m.inputTokens;
    entry.outputTokens += m.outputTokens;
    entry.thoughtTokens += m.thoughtTokens;
    entry.audioInputTokens += m.audioInputTokens;
    entry.searches += m.searches;
    entry.searchQueries += m.searchQueries;
    entry.audioSeconds = Math.round((entry.audioSeconds + m.audioSeconds) * 100) / 100;
    entry.images += m.images;
    entry.providerCostMicroUsd += m.providerCostMicroUsd;
    entry.creditsCharged += m.creditsCharged;
    entry.listValueMicroUsd += m.listValueMicroUsd;
    entry.realizedValueMicroUsd += m.realizedValueMicroUsd;
    entry.marginMicroUsd = entry.realizedValueMicroUsd - entry.providerCostMicroUsd;
    if (groupBy !== "none" && row.grp && entry.groups) {
      entry.groups[row.grp] = m;
    }
  }

  for (const r of revRows) {
    const key = formatDay(new Date(r.day));
    const entry = byDay.get(key);
    if (!entry) continue;
    entry.grossRevenueMicroUsd = num(r.gross_revenue_micro_usd);
    entry.refundsMicroUsd = num(r.refunds_micro_usd);
  }

  return {
    range: { from: range.from, to: range.to, days: range.days },
    groupBy,
    days: allDays.map((d) => byDay.get(d)!),
  };
}

/**
 * `GET /api/v1/admin/costs/breakdown?by=kind|model|plan` (`costs.read`)
 * Grouped totals and unit averages (cost per call, per 1k output tokens, margin %).
 */
export async function getAdminCostBreakdown(
  caller: AdminCaller,
  rangeInput: UtcDayRangeInput = {},
  by: CostBreakdownBy = "kind",
  now: Date = new Date()
) {
  requireAdminPermission(caller, "costs.read");
  const range = resolveCostRange(rangeInput, now);
  type RawGroupRow = RawCostAgg & { grp: string };

  const rawRows =
    by === "kind"
      ? await db.$queryRaw<RawGroupRow[]>`
          SELECT
            kind::text AS grp,
            COALESCE(SUM(calls), 0)::bigint AS calls,
            COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
            COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
            COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
            COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
            COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
            COALESCE(SUM(searches), 0)::bigint AS searches,
            COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
            COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
            COALESCE(SUM(images), 0)::bigint AS images,
            COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
            COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
            COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
            COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
          FROM cost_daily
          WHERE day >= ${range.start}::date AND day <= ${range.end}::date
          GROUP BY kind
          ORDER BY provider_cost_micro_usd DESC
        `
      : by === "model"
        ? await db.$queryRaw<RawGroupRow[]>`
            SELECT
              model_key AS grp,
              COALESCE(SUM(calls), 0)::bigint AS calls,
              COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
              COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
              COALESCE(SUM(searches), 0)::bigint AS searches,
              COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
              COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
              COALESCE(SUM(images), 0)::bigint AS images,
              COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
              COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
              COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
              COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
            FROM cost_daily
            WHERE day >= ${range.start}::date AND day <= ${range.end}::date
            GROUP BY model_key
            ORDER BY provider_cost_micro_usd DESC
          `
        : await db.$queryRaw<RawGroupRow[]>`
            SELECT
              payer_plan::text AS grp,
              COALESCE(SUM(calls), 0)::bigint AS calls,
              COALESCE(SUM(failed_calls), 0)::bigint AS failed_calls,
              COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
              COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
              COALESCE(SUM(thought_tokens), 0)::bigint AS thought_tokens,
              COALESCE(SUM(audio_input_tokens), 0)::bigint AS audio_input_tokens,
              COALESCE(SUM(searches), 0)::bigint AS searches,
              COALESCE(SUM(search_queries), 0)::bigint AS search_queries,
              COALESCE(SUM(audio_seconds), 0)::double precision AS audio_seconds,
              COALESCE(SUM(images), 0)::bigint AS images,
              COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
              COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
              COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
              COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
            FROM cost_daily
            WHERE day >= ${range.start}::date AND day <= ${range.end}::date
            GROUP BY payer_plan
            ORDER BY provider_cost_micro_usd DESC
          `;

  const totals = emptyCostMetrics();
  const mapped = rawRows.map((r) => {
    const m = toCostMetrics(r);
    totals.calls += m.calls;
    totals.failedCalls += m.failedCalls;
    totals.inputTokens += m.inputTokens;
    totals.outputTokens += m.outputTokens;
    totals.thoughtTokens += m.thoughtTokens;
    totals.audioInputTokens += m.audioInputTokens;
    totals.searches += m.searches;
    totals.searchQueries += m.searchQueries;
    totals.audioSeconds = Math.round((totals.audioSeconds + m.audioSeconds) * 100) / 100;
    totals.images += m.images;
    totals.providerCostMicroUsd += m.providerCostMicroUsd;
    totals.creditsCharged += m.creditsCharged;
    totals.listValueMicroUsd += m.listValueMicroUsd;
    totals.realizedValueMicroUsd += m.realizedValueMicroUsd;
    return { key: r.grp, metrics: m };
  });
  totals.marginMicroUsd = totals.realizedValueMicroUsd - totals.providerCostMicroUsd;

  const rows = mapped.map(({ key, metrics: m }) => {
    const listMargin = m.listValueMicroUsd - m.providerCostMicroUsd;
    return {
      key,
      ...m,
      avgCostPerCallMicroUsd:
        m.calls > 0 ? Math.round(m.providerCostMicroUsd / m.calls) : null,
      costPer1kOutputTokensMicroUsd:
        m.outputTokens > 0
          ? Math.round((m.providerCostMicroUsd * 1000) / m.outputTokens)
          : null,
      marginPct:
        m.realizedValueMicroUsd > 0
          ? roundRatio(m.marginMicroUsd / m.realizedValueMicroUsd)
          : null,
      listMarginPct:
        m.listValueMicroUsd > 0 ? roundRatio(listMargin / m.listValueMicroUsd) : null,
      costSharePct:
        totals.providerCostMicroUsd > 0
          ? roundRatio(m.providerCostMicroUsd / totals.providerCostMicroUsd)
          : null,
    };
  });

  const totalListMargin = totals.listValueMicroUsd - totals.providerCostMicroUsd;

  return {
    range: { from: range.from, to: range.to, days: range.days },
    by,
    totals: {
      ...totals,
      marginPct:
        totals.realizedValueMicroUsd > 0
          ? roundRatio(totals.marginMicroUsd / totals.realizedValueMicroUsd)
          : null,
      listMarginPct:
        totals.listValueMicroUsd > 0
          ? roundRatio(totalListMargin / totals.listValueMicroUsd)
          : null,
    },
    rows,
  };
}

const PLAN_INTERVAL_SLOTS: readonly { plan: PlanKey; interval: "month" | "year" | null }[] = [
  { plan: "FREE", interval: null },
  { plan: "LITE", interval: "month" },
  { plan: "LITE", interval: "year" },
  { plan: "STANDARD", interval: "month" },
  { plan: "STANDARD", interval: "year" },
  { plan: "PRO", interval: "month" },
  { plan: "PRO", interval: "year" },
];

function planMonthlyPriceMicroUsd(plan: PlanKey, interval: "month" | "year" | null): number {
  const def = PLANS[plan];
  if (!def || plan === "FREE") return 0;
  const usd = interval === "year" ? def.priceYearly / 12 : def.priceMonthly;
  return Math.round(usd * MICRO_USD_PER_USD);
}

/**
 * `GET /api/v1/admin/costs/unit-economics` (`costs.read`)
 * Per plan and interval: paying accounts, revenue per account, provider cost
 * distribution (mean, median, p95), margin per account, and count of accounts
 * whose provider cost exceeded their prorated subscription payment.
 */
export async function getAdminCostUnitEconomics(
  caller: AdminCaller,
  rangeInput: UtcDayRangeInput = {},
  now: Date = new Date()
) {
  requireAdminPermission(caller, "costs.read");
  const range = resolveCostRange(rangeInput, now);

  type AccountGroupRow = {
    billed_account_id: string;
    payer_plan: PlanKey;
    payer_interval: string | null;
    provider_cost_micro_usd: bigint | number | null;
    realized_value_micro_usd: bigint | number | null;
    credits_charged: bigint | number | null;
  };
  type RevGroupRow = {
    plan: string;
    interval: string;
    gross_revenue_micro_usd: bigint | number | null;
    refunds_micro_usd: bigint | number | null;
    payment_count: bigint | number | null;
  };

  const [accountRows, revRows, latestSnapshot] = await Promise.all([
    db.$queryRaw<AccountGroupRow[]>`
      SELECT
        billed_account_id,
        payer_plan,
        CASE WHEN payer_plan = 'FREE' THEN NULL ELSE COALESCE(payer_interval, 'month') END AS payer_interval,
        COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
        COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd,
        COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged
      FROM cost_daily_accounts
      WHERE day >= ${range.start}::date AND day <= ${range.end}::date
      GROUP BY 1, 2, 3
    `,
    db.$queryRaw<RevGroupRow[]>`
      SELECT
        plan,
        interval,
        COALESCE(SUM(gross_revenue_micro_usd), 0)::bigint AS gross_revenue_micro_usd,
        COALESCE(SUM(refunds_micro_usd), 0)::bigint AS refunds_micro_usd,
        COALESCE(SUM(payment_count), 0)::bigint AS payment_count
      FROM revenue_daily
      WHERE day >= ${range.start}::date AND day <= ${range.end}::date
      GROUP BY plan, interval
    `,
    db.usageSnapshotDaily.findFirst({
      where: { day: { gte: range.start, lte: range.end }, capturedAt: { not: null } },
      orderBy: { day: "desc" },
    }),
  ]);

  const accountsBySlot = new Map<
    string,
    { costs: number[]; totalCost: number; totalRealized: number; totalCredits: number }
  >();
  for (const row of accountRows) {
    const slotKey = `${row.payer_plan}|${row.payer_interval ?? ""}`;
    let bucket = accountsBySlot.get(slotKey);
    if (!bucket) {
      bucket = { costs: [], totalCost: 0, totalRealized: 0, totalCredits: 0 };
      accountsBySlot.set(slotKey, bucket);
    }
    const cost = num(row.provider_cost_micro_usd);
    bucket.costs.push(cost);
    bucket.totalCost += cost;
    bucket.totalRealized += num(row.realized_value_micro_usd);
    bucket.totalCredits += num(row.credits_charged);
  }

  const revBySlot = new Map<string, { gross: number; refunds: number; payments: number }>();
  for (const r of revRows) {
    const key = `${r.plan}|${r.interval}`;
    revBySlot.set(key, {
      gross: num(r.gross_revenue_micro_usd),
      refunds: num(r.refunds_micro_usd),
      payments: num(r.payment_count),
    });
  }

  /** Paying accounts on the range's last captured day; null when none was captured. */
  const snapshotPaying = (plan: PlanKey, interval: "month" | "year" | null): number | null => {
    if (!latestSnapshot) return null;
    if (plan === "FREE") return 0;
    if (plan === "LITE") {
      return interval === "year" ? latestSnapshot.payingLiteYear : latestSnapshot.payingLiteMonth;
    }
    if (plan === "STANDARD") {
      return interval === "year"
        ? latestSnapshot.payingStandardYear
        : latestSnapshot.payingStandardMonth;
    }
    return interval === "year" ? latestSnapshot.payingProYear : latestSnapshot.payingProMonth;
  };

  const rows = PLAN_INTERVAL_SLOTS.map(({ plan, interval }) => {
    const slotKey = `${plan}|${interval ?? ""}`;
    const acc = accountsBySlot.get(slotKey);
    const rev = revBySlot.get(slotKey);

    const activeAccounts = acc?.costs.length ?? 0;
    const snapCount = snapshotPaying(plan, interval);
    // From the snapshot when one was captured in the range (0 is a real 0),
    // else the accounts that used AI on that plan in the range.
    const payingAccounts = plan === "FREE" ? 0 : (snapCount ?? activeAccounts);

    const planPriceMonthlyMicroUsd = planMonthlyPriceMicroUsd(plan, interval);
    const proratedPaymentMicroUsd = Math.round(
      planPriceMonthlyMicroUsd * (range.days / 30)
    );

    const grossRevenueMicroUsd = rev?.gross ?? 0;
    const refundsMicroUsd = rev?.refunds ?? 0;
    const netRevenueBeforeFeesMicroUsd = grossRevenueMicroUsd - refundsMicroUsd;
    const paymentCount = rev?.payments ?? 0;

    const totalProviderCostMicroUsd = acc?.totalCost ?? 0;
    const totalRealizedValueMicroUsd = acc?.totalRealized ?? 0;
    const totalCreditsCharged = acc?.totalCredits ?? 0;

    const revenuePerAccountMicroUsd =
      payingAccounts > 0
        ? Math.round(netRevenueBeforeFeesMicroUsd / payingAccounts)
        : null;
    const providerCostMeanMicroUsd =
      activeAccounts > 0 ? Math.round(totalProviderCostMicroUsd / activeAccounts) : null;
    const providerCostMedianMicroUsd = acc ? percentile(acc.costs, 50) : null;
    const providerCostP95MicroUsd = acc ? percentile(acc.costs, 95) : null;

    const marginPerAccountMicroUsd =
      revenuePerAccountMicroUsd !== null && providerCostMeanMicroUsd !== null
        ? revenuePerAccountMicroUsd - providerCostMeanMicroUsd
        : null;
    const realizedMarginPerAccountMicroUsd =
      activeAccounts > 0
        ? Math.round(
            (totalRealizedValueMicroUsd - totalProviderCostMicroUsd) / activeAccounts
          )
        : null;

    const accountsOverPaymentCount = acc
      ? acc.costs.filter((c) => c > proratedPaymentMicroUsd).length
      : 0;

    return {
      plan,
      interval,
      planPriceMonthlyMicroUsd,
      planCreditsPerMonth: PLANS[plan].credits,
      payingAccounts,
      activeAccounts,
      grossRevenueMicroUsd,
      refundsMicroUsd,
      netRevenueBeforeFeesMicroUsd,
      paymentCount,
      revenuePerAccountMicroUsd,
      totalProviderCostMicroUsd,
      totalRealizedValueMicroUsd,
      totalCreditsCharged,
      providerCostMeanMicroUsd,
      providerCostMedianMicroUsd,
      providerCostP95MicroUsd,
      marginPerAccountMicroUsd,
      realizedMarginPerAccountMicroUsd,
      accountsOverPaymentCount,
    };
  });

  return {
    range: { from: range.from, to: range.to, days: range.days },
    rows,
  };
}

/**
 * `GET /api/v1/admin/costs/top-accounts?limit=50` (`costs.accounts`)
 * Top billed accounts by provider cost in `[from, to]`. Email is included only
 * when the admin token also holds `users.pii`.
 */
export async function getAdminTopAccounts(
  caller: AdminCaller,
  rangeInput: UtcDayRangeInput = {},
  limit: number = 50,
  now: Date = new Date()
) {
  const admin = requireAdminPermission(caller, "costs.accounts");
  const range = resolveCostRange(rangeInput, now);
  const clampedLimit = Math.max(1, Math.min(200, Math.round(limit)));
  const hasPii = admin.perms.has("users.pii");

  type TopRow = {
    billed_account_id: string;
    user_id: string | null;
    payer_plan: PlanKey;
    payer_interval: string | null;
    calls: bigint | number | null;
    provider_cost_micro_usd: bigint | number | null;
    credits_charged: bigint | number | null;
    list_value_micro_usd: bigint | number | null;
    realized_value_micro_usd: bigint | number | null;
  };

  const rows = await db.$queryRaw<TopRow[]>`
    SELECT
      billed_account_id,
      MAX(user_id) AS user_id,
      (ARRAY_AGG(payer_plan ORDER BY day DESC))[1] AS payer_plan,
      (ARRAY_AGG(payer_interval ORDER BY day DESC))[1] AS payer_interval,
      COALESCE(SUM(calls), 0)::bigint AS calls,
      COALESCE(SUM(provider_cost_micro_usd), 0)::bigint AS provider_cost_micro_usd,
      COALESCE(SUM(credits_charged), 0)::bigint AS credits_charged,
      COALESCE(SUM(list_value_micro_usd), 0)::bigint AS list_value_micro_usd,
      COALESCE(SUM(realized_value_micro_usd), 0)::bigint AS realized_value_micro_usd
    FROM cost_daily_accounts
    WHERE day >= ${range.start}::date AND day <= ${range.end}::date
    GROUP BY billed_account_id
    ORDER BY provider_cost_micro_usd DESC, billed_account_id ASC
    LIMIT ${clampedLimit}
  `;

  const accountIds = rows.map((r) => r.billed_account_id);
  const creditAccounts =
    accountIds.length > 0
      ? await db.creditAccount.findMany({
          where: { id: { in: accountIds } },
          select: {
            id: true,
            userId: true,
            ...(hasPii ? { user: { select: { email: true } } } : {}),
          },
        })
      : [];

  const accMap = new Map(
    creditAccounts.map((a) => [
      a.id,
      {
        userId: a.userId,
        email:
          hasPii && "user" in a && a.user && typeof a.user === "object" && "email" in a.user
            ? String((a.user as { email: string }).email)
            : null,
      },
    ])
  );

  // If a rollup row had user_id but credit_account was absent, look up email only when hasPii.
  const fallbackUserIds = hasPii
    ? rows
        .filter((r) => !accMap.has(r.billed_account_id) && r.user_id)
        .map((r) => r.user_id!)
    : [];
  const fallbackUsers =
    fallbackUserIds.length > 0
      ? await db.user.findMany({
          where: { id: { in: fallbackUserIds } },
          select: { id: true, email: true },
        })
      : [];
  const fallbackEmailMap = new Map(fallbackUsers.map((u) => [u.id, u.email]));

  const accounts = rows.map((r) => {
    const live = accMap.get(r.billed_account_id);
    const userId = live?.userId ?? r.user_id ?? null;
    const providerCostMicroUsd = num(r.provider_cost_micro_usd);
    const realizedValueMicroUsd = num(r.realized_value_micro_usd);
    const email = hasPii
      ? (live?.email ?? (userId ? (fallbackEmailMap.get(userId) ?? null) : null))
      : null;

    return {
      billedAccountId: r.billed_account_id,
      userId,
      email,
      // The plan on the range's last day with AI use (same row as `interval`),
      // not today's plan, which may differ.
      plan: r.payer_plan,
      interval: r.payer_interval ?? null,
      calls: num(r.calls),
      providerCostMicroUsd,
      creditsCharged: num(r.credits_charged),
      listValueMicroUsd: num(r.list_value_micro_usd),
      realizedValueMicroUsd,
      marginMicroUsd: realizedValueMicroUsd - providerCostMicroUsd,
    };
  });

  return {
    range: { from: range.from, to: range.to, days: range.days },
    limit: clampedLimit,
    hasPii,
    accounts,
  };
}

type UserCostTotals = {
  calls: number;
  failedCalls: number;
  providerCostMicroUsd: number;
  creditsCharged: number;
  listValueMicroUsd: number;
  realizedValueMicroUsd: number;
  marginMicroUsd: number;
};

const emptyUserTotals = (): UserCostTotals => ({
  calls: 0,
  failedCalls: 0,
  providerCostMicroUsd: 0,
  creditsCharged: 0,
  listValueMicroUsd: 0,
  realizedValueMicroUsd: 0,
  marginMicroUsd: 0,
});

function addUserTotals(
  target: UserCostTotals,
  row: {
    calls: number;
    failedCalls: number;
    providerCostMicroUsd: bigint;
    creditsCharged: bigint;
    listValueMicroUsd: bigint;
    realizedValueMicroUsd: bigint;
  }
) {
  target.calls += row.calls;
  target.failedCalls += row.failedCalls;
  target.providerCostMicroUsd += num(row.providerCostMicroUsd);
  target.creditsCharged += num(row.creditsCharged);
  target.listValueMicroUsd += num(row.listValueMicroUsd);
  target.realizedValueMicroUsd += num(row.realizedValueMicroUsd);
  target.marginMicroUsd = target.realizedValueMicroUsd - target.providerCostMicroUsd;
}

/**
 * `GET /api/v1/admin/users/:id/costs` (`costs.accounts`)
 * One person's daily costs, credits and value split by kind and model, and
 * separated into calls paid by them vs calls they triggered in other people's
 * workspaces (counts and sums only, no workspace ids).
 */
export async function getAdminUserCosts(
  caller: AdminCaller,
  userId: string,
  rangeInput: UtcDayRangeInput = {},
  now: Date = new Date()
) {
  requireAdminPermission(caller, "costs.accounts");
  const range = resolveCostRange(rangeInput, now);

  const [user, rows] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        creditAccount: { select: { id: true, allowancePlan: true } },
      },
    }),
    db.costDailyUserBreakdown.findMany({
      where: {
        userId,
        day: { gte: range.start, lte: range.end },
      },
      orderBy: { day: "asc" },
    }),
  ]);

  if (!user) throw Errors.notFound("User not found");

  const allDays = enumerateDays(range.start, range.end);
  const paidByUser = emptyUserTotals();
  const inOtherWorkspaces = emptyUserTotals();

  const dailyMap = new Map(
    allDays.map((d) => [
      d,
      { day: d, paidByUser: emptyUserTotals(), inOtherWorkspaces: emptyUserTotals() },
    ])
  );
  const byKindMap = new Map<
    string,
    { kind: string; paidByUser: UserCostTotals; inOtherWorkspaces: UserCostTotals }
  >();
  const byModelMap = new Map<
    string,
    { modelKey: string; paidByUser: UserCostTotals; inOtherWorkspaces: UserCostTotals }
  >();

  for (const row of rows) {
    const isOther = row.scope === "OTHER_WORKSPACE";
    addUserTotals(isOther ? inOtherWorkspaces : paidByUser, row);

    const dayKey = formatDay(row.day);
    const dayEntry = dailyMap.get(dayKey);
    if (dayEntry) {
      addUserTotals(isOther ? dayEntry.inOtherWorkspaces : dayEntry.paidByUser, row);
    }

    let kindEntry = byKindMap.get(row.kind);
    if (!kindEntry) {
      kindEntry = {
        kind: row.kind,
        paidByUser: emptyUserTotals(),
        inOtherWorkspaces: emptyUserTotals(),
      };
      byKindMap.set(row.kind, kindEntry);
    }
    addUserTotals(isOther ? kindEntry.inOtherWorkspaces : kindEntry.paidByUser, row);

    let modelEntry = byModelMap.get(row.modelKey);
    if (!modelEntry) {
      modelEntry = {
        modelKey: row.modelKey,
        paidByUser: emptyUserTotals(),
        inOtherWorkspaces: emptyUserTotals(),
      };
      byModelMap.set(row.modelKey, modelEntry);
    }
    addUserTotals(isOther ? modelEntry.inOtherWorkspaces : modelEntry.paidByUser, row);
  }

  const byKind = [...byKindMap.values()].sort(
    (a, b) =>
      b.paidByUser.providerCostMicroUsd +
      b.inOtherWorkspaces.providerCostMicroUsd -
      (a.paidByUser.providerCostMicroUsd + a.inOtherWorkspaces.providerCostMicroUsd)
  );
  const byModel = [...byModelMap.values()].sort(
    (a, b) =>
      b.paidByUser.providerCostMicroUsd +
      b.inOtherWorkspaces.providerCostMicroUsd -
      (a.paidByUser.providerCostMicroUsd + a.inOtherWorkspaces.providerCostMicroUsd)
  );

  return {
    userId: user.id,
    billedAccountId: user.creditAccount?.id ?? null,
    plan: user.creditAccount?.allowancePlan ?? "FREE",
    range: { from: range.from, to: range.to, days: range.days },
    paidByUser,
    inOtherWorkspaces,
    daily: allDays.map((d) => dailyMap.get(d)!),
    byKind,
    byModel,
  };
}

/**
 * `GET /api/v1/admin/usage/snapshot` (`costs.read`)
 * Daily non-AI usage snapshots (stored bytes, read-aloud cache totals, emails
 * sent, active and paying accounts per plan and interval).
 */
export async function getAdminUsageSnapshot(
  caller: AdminCaller,
  rangeInput: UtcDayRangeInput = {},
  now: Date = new Date()
) {
  requireAdminPermission(caller, "costs.read");
  const range = resolveCostRange(rangeInput, now);

  const rows = await db.usageSnapshotDaily.findMany({
    where: { day: { gte: range.start, lte: range.end } },
    orderBy: { day: "asc" },
  });

  const days = rows.map((r) => {
    const attachmentBytes = num(r.attachmentBytes);
    const speechCacheBytes = num(r.speechCacheBytes);
    const exportBytes = num(r.exportBytes);
    const supportScreenshotBytes = num(r.supportScreenshotBytes);
    const payingLite = r.payingLiteMonth + r.payingLiteYear;
    const payingStandard = r.payingStandardMonth + r.payingStandardYear;
    const payingPro = r.payingProMonth + r.payingProYear;
    // Storage and paying accounts are read live; a day backfilled after it
    // ended has none (null), not zeros.
    const captured = r.capturedAt !== null;

    return {
      day: formatDay(r.day),
      captured,
      storage: !captured ? null : {
        attachmentBytes,
        attachmentCount: r.attachmentCount,
        speechCacheBytes,
        speechCacheEntries: r.speechCacheEntries,
        speechCacheSeconds: Math.round(r.speechCacheSeconds * 100) / 100,
        exportBytes,
        supportScreenshotBytes,
        totalBytes:
          attachmentBytes + speechCacheBytes + exportBytes + supportScreenshotBytes,
      },
      emails: {
        total: r.emailsSent,
        notification: r.emailsNotification,
        authAndTransactional: r.emailsAuth,
      },
      accounts: {
        active: r.activeAccounts,
        payingTotal: captured ? payingLite + payingStandard + payingPro : null,
        payingByPlan: !captured ? null : {
          LITE: payingLite,
          STANDARD: payingStandard,
          PRO: payingPro,
        },
        payingByPlanInterval: !captured ? null : {
          LITE: { month: r.payingLiteMonth, year: r.payingLiteYear },
          STANDARD: { month: r.payingStandardMonth, year: r.payingStandardYear },
          PRO: { month: r.payingProMonth, year: r.payingProYear },
        },
      },
    };
  });

  return {
    range: { from: range.from, to: range.to, days: range.days },
    latest: days.length > 0 ? days[days.length - 1]! : null,
    days,
  };
}
