import "server-only";
import { z } from "zod";
import { Prisma } from "@/server/db/generated/client";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";

/**
 * Backoffice Step 3.5 — monitoring alert thresholds and AI monthly budget.
 *
 * Defaults live in `DEFAULT_ALERT_THRESHOLDS` (re-exported as `ALERT_THRESHOLDS`
 * from `server/monitoring/alerts.ts`). Overrides are stored one key per row in
 * `monitoring_settings`, read with the code values as defaults, and edited via
 * `PUT /api/v1/admin/monitoring/thresholds` (`alerts.manage`) or
 * `PUT /api/v1/admin/costs/budget` (`costs.manage`, AI monthly budget only).
 */

export const accountCostUsdSchema = z.object({
  FREE: z.number().finite().positive().max(100_000),
  LITE: z.number().finite().positive().max(100_000),
  STANDARD: z.number().finite().positive().max(100_000),
  PRO: z.number().finite().positive().max(100_000),
});

export const monitoringThresholdsSchema = z.object({
  /** Provider failures in the last hour: at least this many calls, and this share failing. */
  providerMinCalls: z.number().int().min(1).max(100_000),
  providerFailureRate: z.number().finite().min(0.01).max(1),
  /** Quota / rate-limit refusals in the last hour. */
  providerQuotaCount: z.number().int().min(1).max(100_000),
  /** Provider cost of one account in 24 h, USD, by plan (guide: $2 on Free/Lite). */
  accountCostUsd: accountCostUsdSchema,
  /** Daily cost above this share of the average daily revenue (last 30 days). */
  costToRevenue: z.number().finite().min(0.05).max(10),
  /** A person hitting a plan limit on this many different days out of the last 7. */
  limitAbuseDays: z.number().int().min(1).max(7),
  /** A generation still RUNNING after this long. */
  stuckMinutes: z.number().int().min(1).max(1440),
  /** Database connections in use, as a share of the maximum. */
  dbConnectionShare: z.number().finite().min(0.1).max(1),
  /** Webhook events still RECEIVED (not processed) after this long. */
  webhookStuckMinutes: z.number().int().min(1).max(1440),
  /** Share of the provider's daily cap on grounded searches (1,500, account-wide) that warns. */
  searchCapShare: z.number().finite().min(0.1).max(1),
  /** A background job run still RUNNING after this long (its function was killed). */
  jobStuckMinutes: z.number().int().min(1).max(1440),
  /** A job whose last successful run is older than this many of its intervals (plus 30 min) is overdue. */
  jobOverdueIntervals: z.number().int().min(1).max(50),
  /** Step 3.5: today's provider cost > N × 14-day daily average. */
  costDailySpikeMultiplier: z.number().finite().min(1.1).max(100),
  /** Step 3.5: minimum today's provider cost (USD) before `cost_daily_spike` fires. */
  costDailySpikeMinUsd: z.number().finite().min(0).max(1_000_000),
  /** Step 3.5: one account's provider cost today > X USD (or > its plan's monthly price). */
  accountCostSpikeUsd: z.number().finite().positive().max(100_000),
  /** Step 3.5: minimum 7-day calls on a paid plan before `plan_margin_negative` fires. */
  planMarginMinCalls: z.number().int().min(1).max(1_000_000),
  /** Step 3.5: month-to-date AI provider budget in integer micro-USD (null = no budget alert). */
  monthlyAiBudgetMicroUsd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
});

export type MonitoringThresholds = z.infer<typeof monitoringThresholdsSchema>;
export type MonitoringThresholdKey = keyof MonitoringThresholds;

export const DEFAULT_ALERT_THRESHOLDS: MonitoringThresholds = {
  providerMinCalls: 10,
  providerFailureRate: 0.25,
  providerQuotaCount: 3,
  accountCostUsd: { FREE: 2, LITE: 2, STANDARD: 5, PRO: 10 },
  costToRevenue: 0.6,
  limitAbuseDays: 3,
  stuckMinutes: 15,
  dbConnectionShare: 0.8,
  webhookStuckMinutes: 15,
  searchCapShare: 0.8,
  jobStuckMinutes: 15,
  jobOverdueIntervals: 3,
  costDailySpikeMultiplier: 3,
  costDailySpikeMinUsd: 5,
  accountCostSpikeUsd: 15,
  planMarginMinCalls: 20,
  monthlyAiBudgetMicroUsd: null,
};

export const monitoringThresholdsPatchSchema = monitoringThresholdsSchema.partial().strict();
export type MonitoringThresholdsPatch = z.infer<typeof monitoringThresholdsPatchSchema>;

export const aiBudgetUpdateSchema = z
  .object({
    monthlyAiBudgetMicroUsd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .strict();

export type MonitoringThresholdsSnapshot = {
  thresholds: MonitoringThresholds;
  defaults: MonitoringThresholds;
  updatedAt: string | null;
};

export type AiBudgetSnapshot = {
  monthlyAiBudgetMicroUsd: number | null;
  updatedAt: string | null;
};

const THRESHOLD_KEY_SCHEMAS = monitoringThresholdsSchema.shape;

function cloneDefaults(): MonitoringThresholds {
  return {
    ...DEFAULT_ALERT_THRESHOLDS,
    accountCostUsd: { ...DEFAULT_ALERT_THRESHOLDS.accountCostUsd },
  };
}

/**
 * Reads `monitoring_settings` and merges valid stored values over code defaults.
 * Unrecognized or malformed rows are ignored so a bad row can never break alerts.
 */
export async function getMonitoringThresholds(): Promise<MonitoringThresholdsSnapshot> {
  const rows = await db.monitoringSetting.findMany();
  const merged: Record<string, unknown> = cloneDefaults();
  let latest: Date | null = null;

  for (const row of rows) {
    if (!latest || row.updatedAt > latest) latest = row.updatedAt;
    if (!(row.key in THRESHOLD_KEY_SCHEMAS)) continue;
    const key = row.key as MonitoringThresholdKey;
    const schema = THRESHOLD_KEY_SCHEMAS[key];
    const parsed = schema.safeParse(row.value);
    if (parsed.success) {
      merged[key] = parsed.data;
    }
  }

  return {
    thresholds: merged as MonitoringThresholds,
    defaults: cloneDefaults(),
    updatedAt: latest ? latest.toISOString() : null,
  };
}

/** Admins (`alerts.read`): read current thresholds and defaults. */
export async function readMonitoringThresholds(caller: AdminCaller): Promise<MonitoringThresholdsSnapshot> {
  requireAdminPermission(caller, "alerts.read");
  return getMonitoringThresholds();
}

/** Admins (`alerts.manage`): update one or more monitoring thresholds, audited. */
export async function updateMonitoringThresholds(
  caller: AdminCaller,
  patch: MonitoringThresholdsPatch
): Promise<MonitoringThresholdsSnapshot> {
  const admin = requireAdminPermission(caller, "alerts.manage");
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined) as [
    MonitoringThresholdKey,
    MonitoringThresholds[MonitoringThresholdKey],
  ][];
  if (entries.length === 0) {
    throw Errors.badRequest("Provide at least one threshold to update");
  }

  const now = new Date();
  const updatedKeys = entries.map(([k]) => k);

  await db.$transaction(async (tx) => {
    for (const [key, val] of entries) {
      const jsonVal = val === null ? Prisma.JsonNull : (val as Prisma.InputJsonValue);
      await tx.monitoringSetting.upsert({
        where: { key },
        create: { key, value: jsonVal, updatedByAdminId: admin.adminId, updatedAt: now },
        update: { value: jsonVal, updatedByAdminId: admin.adminId, updatedAt: now },
      });
    }
    await tx.auditLog.create({
      data: adminAuditData(admin, "ADMIN_UPDATE_MONITORING_THRESHOLDS", "monitoring_settings", {
        updatedKeys,
      }),
    });
  });

  return getMonitoringThresholds();
}

/** Admins (`costs.read`): read the active AI monthly budget stored in `monitoring_settings`. */
export async function readAiMonthlyBudget(caller: AdminCaller): Promise<AiBudgetSnapshot> {
  requireAdminPermission(caller, "costs.read");
  const row = await db.monitoringSetting.findUnique({ where: { key: "monthlyAiBudgetMicroUsd" } });
  if (!row) return { monthlyAiBudgetMicroUsd: null, updatedAt: null };
  const parsed = THRESHOLD_KEY_SCHEMAS.monthlyAiBudgetMicroUsd.safeParse(row.value);
  return {
    monthlyAiBudgetMicroUsd: parsed.success ? parsed.data : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Admins (`costs.manage`): set or clear the monthly AI provider budget used by
 * `budget_exceeded` alerts. Separate from `PUT /monitoring/thresholds` so
 * Finance staff (`costs.manage` without `alerts.manage`) can sync budgets from
 * Costs → Budgets.
 */
export async function setAiMonthlyBudget(
  caller: AdminCaller,
  input: { monthlyAiBudgetMicroUsd: number | null }
): Promise<AiBudgetSnapshot> {
  const admin = requireAdminPermission(caller, "costs.manage");
  const now = new Date();
  const jsonVal =
    input.monthlyAiBudgetMicroUsd === null ? Prisma.JsonNull : (input.monthlyAiBudgetMicroUsd as Prisma.InputJsonValue);

  await db.$transaction(async (tx) => {
    await tx.monitoringSetting.upsert({
      where: { key: "monthlyAiBudgetMicroUsd" },
      create: {
        key: "monthlyAiBudgetMicroUsd",
        value: jsonVal,
        updatedByAdminId: admin.adminId,
        updatedAt: now,
      },
      update: {
        value: jsonVal,
        updatedByAdminId: admin.adminId,
        updatedAt: now,
      },
    });
    await tx.auditLog.create({
      data: adminAuditData(admin, "ADMIN_SET_AI_BUDGET", "ai_provider", {
        monthlyAiBudgetMicroUsd: input.monthlyAiBudgetMicroUsd,
      }),
    });
  });

  return {
    monthlyAiBudgetMicroUsd: input.monthlyAiBudgetMicroUsd,
    updatedAt: now.toISOString(),
  };
}
