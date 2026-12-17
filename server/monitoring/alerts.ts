import "server-only";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { log, errInfo } from "@/server/log";
import { sendEmail } from "@/server/email/send";
import { DAILY_SEARCH_REQUEST_CAP, generationCostUsd } from "@/server/monitoring/costs";
import { countSearchRequests, startOfUtcDay, startOfUtcMonth } from "@/server/monitoring/search-usage";
import { DEFAULT_ALERT_THRESHOLDS, getMonitoringThresholds } from "@/server/monitoring/thresholds";
import { readCreemEventData } from "@/server/billing/creem";
import { PLANS, type PlanKey } from "@/server/billing/plans";
import type { Prisma } from "@/server/db/generated/client";
import { JOB_NAMES, jobIntervalMinutes } from "@/lib/jobs/schedules";

/**
 * Step 10.2 / Backoffice Step 3.5 — alerts. `runAlertChecks()` looks at the
 * last hour/day (and daily cost rollups) of data, records every firing
 * condition in `monitoring_alerts` and emails the new ones to `ALERTS_EMAIL`
 * (default: the billing inbox). The same alert isn't emailed again before its
 * quiet period ends (1 h critical, 6 h warning).
 *
 * Run every hour by the `run-alerts` job (Step 10.3) and by an admin
 * (`POST /api/v1/admin/alerts/run`). Error spikes in the code itself are Sentry's job
 * (alert rules in its dashboard).
 */

export type AlertKind =
  | "providerErrors"
  | "providerAuth"
  | "providerQuota"
  | "webhookFailures"
  | "accountCost"
  | "costVsRevenue"
  | "limitAbuse"
  | "stuckGenerations"
  | "dbConnections"
  | "searchCapNear"
  | "searchCapReached"
  | "jobFailed"
  | "jobStuck"
  | "jobOverdue"
  | "billingDrift"
  | "costDailySpike"
  | "accountCostSpike"
  | "planMarginNegative"
  | "budgetExceeded";

export interface Alert {
  key: string;
  kind: AlertKind;
  severity: "critical" | "warning";
  values: Record<string, string | number>;
}

/** Code defaults for monitoring thresholds; runtime overrides live in `monitoring_settings`. */
export const ALERT_THRESHOLDS = DEFAULT_ALERT_THRESHOLDS;

const QUIET_MS = { critical: 60 * 60_000, warning: 6 * 60 * 60_000 };
const DAY_MS = 24 * 60 * 60_000;
/**
 * Backoffice Step 6.3: the checks run hourly, so an alert not seen for this
 * long has stopped firing even if no run marked it (the checks didn't run).
 * Runs only mark alerts last seen within this window, so a run never touches
 * alerts from another time (tests use far-apart fixed dates on one database).
 */
export const ALERT_STALE_MS = 2 * DAY_MS;

/** Stopped firing: marked by a run, or not seen for `ALERT_STALE_MS`. */
export function alertHasCleared(row: { clearedAt: Date | null; lastSeenAt: Date }, now: Date): boolean {
  return row.clearedAt !== null || now.getTime() - row.lastSeenAt.getTime() >= ALERT_STALE_MS;
}
const MICRO_USD_PER_USD = 1_000_000;
const PROVIDER_CATEGORIES = new Set(["rate_limit", "unavailable", "timeout", "unknown", "auth", "invalid_request"]);
const ANSWER_KINDS = ["TEXT", "ANNOTATION_REPLY", "QUESTION_BATCH", "DOCUMENT_REVIEW"] as const;

const pct = (n: number) => Math.round(n * 100);
const usd = (n: number) => Math.round(n * 100) / 100;

/** Every condition that's true right now (pure reads; nothing is written). */
export async function evaluateAlerts(now: Date = new Date()): Promise<Alert[]> {
  const { thresholds } = await getMonitoringThresholds();
  const alerts: Alert[] = [];
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const dayAgo = new Date(now.getTime() - DAY_MS);

  // 1. The AI provider: failure rate, revoked key, quota.
  const recent = await db.generation.findMany({
    where: { createdAt: { gte: hourAgo, lte: now }, kind: { in: [...ANSWER_KINDS] }, status: { in: ["COMPLETED", "FAILED"] } },
    select: { status: true, errorCode: true },
  });
  const providerFailures = recent.filter((g) => g.status === "FAILED" && PROVIDER_CATEGORIES.has(g.errorCode ?? ""));
  if (recent.length >= thresholds.providerMinCalls && providerFailures.length / recent.length >= thresholds.providerFailureRate) {
    alerts.push({
      key: "provider_errors",
      kind: "providerErrors",
      severity: "critical",
      values: { failed: providerFailures.length, total: recent.length, rate: pct(providerFailures.length / recent.length) },
    });
  }
  const authFailures = providerFailures.filter((g) => g.errorCode === "auth").length;
  if (authFailures > 0) {
    alerts.push({ key: "provider_auth", kind: "providerAuth", severity: "critical", values: { count: authFailures } });
  }
  const quota = providerFailures.filter((g) => g.errorCode === "rate_limit").length;
  if (quota >= thresholds.providerQuotaCount) {
    alerts.push({ key: "provider_quota", kind: "providerQuota", severity: "critical", values: { count: quota } });
  }

  // 2. Billing webhooks that failed, or arrived and were never processed.
  const [failedWebhooks, stuckWebhooks] = await Promise.all([
    db.billingEvent.count({ where: { status: "FAILED", receivedAt: { gte: dayAgo, lte: now } } }),
    db.billingEvent.count({
      where: { status: "RECEIVED", receivedAt: { lt: new Date(now.getTime() - thresholds.webhookStuckMinutes * 60_000) } },
    }),
  ]);
  if (failedWebhooks + stuckWebhooks > 0) {
    alerts.push({ key: "webhook_failures", kind: "webhookFailures", severity: "critical", values: { failed: failedWebhooks, stuck: stuckWebhooks } });
  }

  // 3. One account's provider cost in 24 h, and 4. the day's cost against revenue.
  const day = await db.generation.findMany({
    where: { createdAt: { gte: dayAgo, lte: now } },
    select: { kind: true, modelKey: true, status: true, usage: true, createdAt: true, billedAccountId: true },
  });
  const perAccount = new Map<string, number>();
  let dayCost = 0;
  for (const g of day) {
    const c = generationCostUsd(g);
    dayCost += c;
    perAccount.set(g.billedAccountId, (perAccount.get(g.billedAccountId) ?? 0) + c);
  }
  if (perAccount.size) {
    const accounts = await db.creditAccount.findMany({
      where: { id: { in: [...perAccount.keys()] } },
      select: { id: true, userId: true, allowancePlan: true },
    });
    for (const a of accounts) {
      const cost = perAccount.get(a.id) ?? 0;
      const limit = thresholds.accountCostUsd[a.allowancePlan as PlanKey] ?? thresholds.accountCostUsd.FREE;
      if (cost > limit) {
        alerts.push({
          key: `account_cost:${a.userId}`,
          kind: "accountCost",
          severity: "warning",
          values: { userId: a.userId, plan: a.allowancePlan, usd: usd(cost), limit },
        });
      }
    }
  }
  if (env.BILLING_ENABLED) {
    const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60_000);
    const paid = await db.billingEvent.findMany({
      where: { type: "subscription.paid", receivedAt: { gte: monthAgo, lte: now } },
      select: { type: true, payload: true },
    });
    let revenue = 0;
    for (const e of paid) {
      const obj = e.payload && typeof e.payload === "object" ? (e.payload as { object?: unknown }).object : undefined;
      revenue += (readCreemEventData(e.type, obj).transaction?.amountPaid ?? 0) / 100;
    }
    const dailyRevenue = revenue / 30;
    if (dailyRevenue > 0 && dayCost > thresholds.costToRevenue * dailyRevenue) {
      alerts.push({
        key: "cost_vs_revenue",
        kind: "costVsRevenue",
        severity: "warning",
        values: { costUsd: usd(dayCost), revenueUsd: usd(dailyRevenue), pct: pct(dayCost / dailyRevenue) },
      });
    }
  }

  // 5. Someone hitting a plan limit day after day (abuse or a plan that's too small).
  const weekAgo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6));
  const hits = await db.usageLimitHit.groupBy({
    by: ["userId", "kind"],
    where: { day: { gte: weekAgo, lte: now } },
    _count: { _all: true },
  });
  for (const h of hits) {
    if (h._count._all >= thresholds.limitAbuseDays) {
      alerts.push({
        key: `limit_abuse:${h.userId}:${h.kind}`,
        kind: "limitAbuse",
        severity: "warning",
        values: { userId: h.userId, limit: h.kind, days: h._count._all },
      });
    }
  }

  // 6. Generations stuck in RUNNING (a crashed function; `reap-generations` cleans them up after 10 min,
  //    so this means the job isn't running).
  const stuck = await db.generation.count({
    where: { status: "RUNNING", startedAt: { lt: new Date(now.getTime() - thresholds.stuckMinutes * 60_000) } },
  });
  if (stuck > 0) alerts.push({ key: "stuck_generations", kind: "stuckGenerations", severity: "warning", values: { count: stuck } });

  // 7. The provider's daily cap on grounded searches (1,500 for all of Klecx,
  //    UTC day): searches stop for everyone once it's reached (OPEN_DECISIONS §18).
  const todayUtc = startOfUtcDay(now);
  const searchesToday = await countSearchRequests(todayUtc, new Date(now.getTime() + 1));
  if (searchesToday.requests >= DAILY_SEARCH_REQUEST_CAP) {
    alerts.push({
      key: "search_cap_reached",
      kind: "searchCapReached",
      severity: "critical",
      values: { requests: searchesToday.requests, cap: DAILY_SEARCH_REQUEST_CAP },
    });
  } else if (searchesToday.requests >= thresholds.searchCapShare * DAILY_SEARCH_REQUEST_CAP) {
    alerts.push({
      key: "search_cap_near",
      kind: "searchCapNear",
      severity: "warning",
      values: { requests: searchesToday.requests, cap: DAILY_SEARCH_REQUEST_CAP, pct: pct(searchesToday.requests / DAILY_SEARCH_REQUEST_CAP) },
    });
  }

  // 9. Background jobs (Step 10.3): the last run failed, a run never
  //    finished, or a job that has run before hasn't succeeded for 3 intervals
  //    (the scheduler stopped: e.g. GitHub turns off scheduled workflows after
  //    60 days without commits in a public repository).
  for (const job of JOB_NAMES) {
    const last = await db.jobRun.findFirst({
      where: { job },
      orderBy: { startedAt: "desc" },
      select: { status: true, startedAt: true, errorCode: true },
    });
    if (!last) continue;
    if (last.status === "FAILED" && last.startedAt >= dayAgo) {
      alerts.push({ key: `job_failed:${job}`, kind: "jobFailed", severity: "warning", values: { job, error: last.errorCode ?? "error" } });
    }
    const stuckRun = await db.jobRun.findFirst({
      where: { job, status: "RUNNING", startedAt: { lt: new Date(now.getTime() - thresholds.jobStuckMinutes * 60_000), gte: dayAgo } },
      select: { id: true },
    });
    if (stuckRun) alerts.push({ key: `job_stuck:${job}`, kind: "jobStuck", severity: "warning", values: { job, minutes: thresholds.jobStuckMinutes } });
    const lastOk = await db.jobRun.findFirst({
      where: { job, status: "SUCCEEDED" },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true },
    });
    const overdueMs = (jobIntervalMinutes(job) * thresholds.jobOverdueIntervals + 30) * 60_000;
    if (lastOk && now.getTime() - lastOk.startedAt.getTime() > overdueMs) {
      const hours = Math.floor((now.getTime() - lastOk.startedAt.getTime()) / (60 * 60_000));
      alerts.push({ key: `job_overdue:${job}`, kind: "jobOverdue", severity: "critical", values: { job, hours } });
    }
  }

  // 10. Subscriptions that differ from the billing provider (the daily reconcile found them).
  const reconcile = await db.jobRun.findFirst({
    where: { job: "reconcile-billing", finishedAt: { not: null }, startedAt: { gte: new Date(now.getTime() - 2 * DAY_MS) } },
    orderBy: { startedAt: "desc" },
    select: { result: true },
  });
  const drift = Number((reconcile?.result as { drift?: unknown } | null)?.drift ?? 0);
  if (drift > 0) alerts.push({ key: "billing_drift", kind: "billingDrift", severity: "warning", values: { count: drift } });

  // 11. Backoffice Step 3.5: cost rollup checks (`cost_daily` & `cost_daily_accounts`).
  const monthStart = startOfUtcMonth(now);
  const fourteenDaysAgo = new Date(todayUtc.getTime() - 14 * DAY_MS);
  const sevenDaysStart = new Date(todayUtc.getTime() - 6 * DAY_MS);
  const costWindowStart = fourteenDaysAgo < monthStart ? fourteenDaysAgo : monthStart;

  const [costDailyRows, todayAccountRows] = await Promise.all([
    db.costDaily.findMany({
      where: { day: { gte: costWindowStart, lte: todayUtc } },
      select: {
        day: true,
        payerPlan: true,
        calls: true,
        providerCostMicroUsd: true,
        realizedValueMicroUsd: true,
      },
    }),
    db.costDailyAccount.findMany({
      where: { day: todayUtc },
      select: {
        billedAccountId: true,
        userId: true,
        payerPlan: true,
        providerCostMicroUsd: true,
      },
    }),
  ]);

  let todayProviderMicro = 0;
  let prev14ProviderMicro = 0;
  let mtdProviderMicro = 0;
  const plan7d = new Map<PlanKey, { costMicro: number; realizedMicro: number; calls: number }>();

  const todayMs = todayUtc.getTime();
  const fourteenMs = fourteenDaysAgo.getTime();
  const sevenMs = sevenDaysStart.getTime();
  const monthMs = monthStart.getTime();

  for (const row of costDailyRows) {
    const rowMs = row.day.getTime();
    const costMicro = Number(row.providerCostMicroUsd);
    const realizedMicro = Number(row.realizedValueMicroUsd);
    if (rowMs === todayMs) {
      todayProviderMicro += costMicro;
    } else if (rowMs >= fourteenMs && rowMs < todayMs) {
      prev14ProviderMicro += costMicro;
    }
    if (rowMs >= monthMs && rowMs <= todayMs) {
      mtdProviderMicro += costMicro;
    }
    if (rowMs >= sevenMs && rowMs <= todayMs && row.payerPlan !== "FREE") {
      const plan = row.payerPlan as PlanKey;
      const cur = plan7d.get(plan) ?? { costMicro: 0, realizedMicro: 0, calls: 0 };
      cur.costMicro += costMicro;
      cur.realizedMicro += realizedMicro;
      cur.calls += row.calls;
      plan7d.set(plan, cur);
    }
  }

  // 11a. Daily AI cost spike: today > N × 14-day daily average (and >= min USD).
  const avg14Micro = prev14ProviderMicro / 14;
  if (
    avg14Micro > 0 &&
    todayProviderMicro > thresholds.costDailySpikeMultiplier * avg14Micro &&
    todayProviderMicro >= thresholds.costDailySpikeMinUsd * MICRO_USD_PER_USD
  ) {
    alerts.push({
      key: "cost_daily_spike",
      kind: "costDailySpike",
      severity: "warning",
      values: {
        todayUsd: usd(todayProviderMicro / MICRO_USD_PER_USD),
        avgUsd: usd(avg14Micro / MICRO_USD_PER_USD),
        ratio: usd(todayProviderMicro / avg14Micro),
        multiplier: thresholds.costDailySpikeMultiplier,
      },
    });
  }

  // 11b. Single account daily cost spike: cost today > X USD or > its plan's monthly price.
  for (const row of todayAccountRows) {
    const costUsd = Number(row.providerCostMicroUsd) / MICRO_USD_PER_USD;
    const planMonthlyUsd = PLANS[row.payerPlan as PlanKey]?.priceMonthly ?? 0;
    const effectiveLimit = planMonthlyUsd > 0 ? Math.min(thresholds.accountCostSpikeUsd, planMonthlyUsd) : thresholds.accountCostSpikeUsd;
    if (costUsd > effectiveLimit) {
      // The alert names the person (the backoffice links to /people/<userId>); an account
      // whose user is gone keeps its credit-account id.
      const accountId = row.userId ?? row.billedAccountId;
      alerts.push({
        key: `account_cost_spike:${accountId}`,
        kind: "accountCostSpike",
        severity: "warning",
        values: {
          userId: accountId,
          plan: row.payerPlan,
          usd: usd(costUsd),
          limitUsd: usd(effectiveLimit),
        },
      });
    }
  }

  // 11c. Plan margin negative: a paid plan's 7-day realized value < its provider cost.
  for (const [plan, stats] of plan7d) {
    if (stats.calls >= thresholds.planMarginMinCalls && stats.costMicro > 0 && stats.realizedMicro < stats.costMicro) {
      alerts.push({
        key: `plan_margin_negative:${plan}`,
        kind: "planMarginNegative",
        severity: "warning",
        values: {
          plan,
          costUsd: usd(stats.costMicro / MICRO_USD_PER_USD),
          realizedUsd: usd(stats.realizedMicro / MICRO_USD_PER_USD),
          calls: stats.calls,
        },
      });
    }
  }

  // 11d. Monthly AI budget exceeded: MTD provider cost > budget synced from backoffice.
  if (
    thresholds.monthlyAiBudgetMicroUsd !== null &&
    thresholds.monthlyAiBudgetMicroUsd > 0 &&
    mtdProviderMicro > thresholds.monthlyAiBudgetMicroUsd
  ) {
    // Warning, not critical: an overrun isn't an outage, and a critical alert would be
    // emailed every hour for the rest of the month. The key carries the month.
    alerts.push({
      key: `budget_exceeded:${monthStart.toISOString().slice(0, 7)}`,
      kind: "budgetExceeded",
      severity: "warning",
      values: {
        mtdUsd: usd(mtdProviderMicro / MICRO_USD_PER_USD),
        budgetUsd: usd(thresholds.monthlyAiBudgetMicroUsd / MICRO_USD_PER_USD),
        pct: pct(mtdProviderMicro / thresholds.monthlyAiBudgetMicroUsd),
        month: monthStart.toISOString().slice(0, 7),
      },
    });
  }

  // 8. Database connections near the limit (skipped where the host hides these views).
  try {
    const rows = await db.$queryRaw<{ used: bigint | number; max: string }[]>`
      SELECT (SELECT count(*) FROM pg_stat_activity) AS used, current_setting('max_connections') AS max`;
    const used = Number(rows[0]?.used ?? 0);
    const max = Number(rows[0]?.max ?? 0);
    if (max > 0 && used / max >= thresholds.dbConnectionShare) {
      alerts.push({ key: "db_connections", kind: "dbConnections", severity: "critical", values: { used, max } });
    }
  } catch {
    // Not available on this host.
  }

  return alerts;
}

/**
 * Evaluates, records and emails. Returns what fired and what was emailed.
 * Idempotent within the quiet periods, so running it often is safe.
 *
 * Backoffice Step 6.3: an alert that fires after it had stopped (`cleared_at`
 * set) is a **new incident**: its first-seen time, count and acknowledgement
 * start again. An alert isn't emailed while it is **snoozed** (`snoozed_until`
 * in the future) nor while this incident is **acknowledged**. Alerts that no
 * longer fire are marked cleared.
 */
export async function runAlertChecks(now: Date = new Date()) {
  const alerts = await evaluateAlerts(now);
  const toSend: Alert[] = [];
  for (const a of alerts) {
    const existing = await db.monitoringAlert.findUnique({ where: { key: a.key } });
    const newIncident = !existing || alertHasCleared(existing, now);
    const acknowledged = !!existing?.acknowledgedAt && !newIncident;
    const snoozed = !!existing?.snoozedUntil && existing.snoozedUntil > now;
    const quietOver = !existing?.lastSentAt || now.getTime() - existing.lastSentAt.getTime() >= QUIET_MS[a.severity];
    const due = quietOver && !snoozed && !acknowledged;
    const details = { kind: a.kind, values: a.values } as Prisma.InputJsonValue;
    const resetAck = { acknowledgedAt: null, acknowledgedByAdminId: null, ackNote: null };
    await db.monitoringAlert.upsert({
      where: { key: a.key },
      create: { key: a.key, severity: a.severity, summary: a.kind, details, firstSeenAt: now, lastSeenAt: now },
      update: newIncident
        ? { severity: a.severity, summary: a.kind, details, firstSeenAt: now, lastSeenAt: now, occurrences: 1, clearedAt: null, ...resetAck }
        : {
            severity: a.severity,
            summary: a.kind,
            details,
            lastSeenAt: now,
            occurrences: { increment: 1 },
          },
    });
    if (due) toSend.push(a);
  }
  // What no longer fires has cleared.
  await db.monitoringAlert.updateMany({
    where: {
      clearedAt: null,
      key: { notIn: alerts.map((a) => a.key) },
      lastSeenAt: { gte: new Date(now.getTime() - ALERT_STALE_MS), lt: now },
    },
    data: { clearedAt: now },
  });

  let emailed = false;
  if (toSend.length) {
    const ordered = [...toSend].sort((x, y) => (x.severity === y.severity ? 0 : x.severity === "critical" ? -1 : 1));
    try {
      const res = await sendEmail("monitoring-alert", env.ALERTS_EMAIL, {
        alerts: ordered.map((a) => ({ kind: a.kind, severity: a.severity, values: a.values })),
        time: now.toUTCString(),
      });
      emailed = res.success;
      // Marked as sent only once the email went out, so a failed send is retried next run.
      if (emailed) {
        await db.monitoringAlert.updateMany({ where: { key: { in: toSend.map((a) => a.key) } }, data: { lastSentAt: now } });
      }
    } catch (err) {
      log.error({ err: errInfo(err) }, "[alerts] email failed");
    }
  }
  for (const a of alerts) log.warn({ alert: a.key, severity: a.severity, values: a.values }, "monitoring alert");
  return { checkedAt: now.toISOString(), firing: alerts, emailed: emailed ? toSend.map((a) => a.key) : [] };
}

/** Admins only: recent alerts (last seen first) for the admin console. */
export async function listAlerts(limit = 50) {
  const rows = await db.monitoringAlert.findMany({ orderBy: { lastSeenAt: "desc" }, take: Math.min(200, Math.max(1, limit)) });
  return rows.map((r) => ({
    key: r.key,
    severity: r.severity,
    kind: r.summary,
    details: r.details,
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    lastSentAt: r.lastSentAt?.toISOString() ?? null,
    occurrences: r.occurrences,
  }));
}
