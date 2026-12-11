import { z } from "zod";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";

/**
 * Backoffice Step 2.1 — what each admin route may answer (Backoffice guide A4).
 *
 * These are **allow-lists**: `route({ admin, response })` parses every answer
 * with its schema, so a key that isn't listed here never leaves Klecx. Add a
 * field deliberately, never content (prompts, answers, threads, notes,
 * documents, file contents, workspace/project titles, tokens, secrets).
 * `__tests__/step-bo-2-1-admin-dto-privacy.test.ts` fails on a forbidden key.
 */

const iso = z.string();
const counts = z.record(z.string(), z.number());

export const adminOkDto = z.object({ ok: z.literal(true) });
export const adminSuccessDto = z.object({ success: z.literal(true) });

export const adminSuspendDto = z.object({ suspendedAt: iso, creditsFrozen: z.boolean() });
export const adminResetTwoFactorDto = z.object({ ok: z.literal(true), wasEnabled: z.boolean() });
export const adminPurgeDto = z.object({ purged: z.boolean() });

export const adminFeatureStateDto = z.object({
  key: z.string(),
  enabled: z.boolean(),
  disabledByEnv: z.boolean(),
  paused: z
    .object({
      reason: z.string().nullable(),
      since: iso,
      byUserId: z.string().nullable(),
      byAdminId: z.string().nullable(),
    })
    .nullable(),
});
export const adminFeatureListDto = z.array(adminFeatureStateDto);

/** Backoffice Step 6.1: allow-listed feature switch history from `audit_logs`. */
export const adminFeatureHistoryEntryDto = z.object({
  id: z.string(),
  key: z.string(),
  action: z.enum(["FEATURE_PAUSED", "FEATURE_RESUMED"]),
  reason: z.string().nullable(),
  byAdminId: z.string().nullable(),
  byAdminEmail: z.string().nullable(),
  byUserId: z.string().nullable(),
  backofficeRequestId: z.string().nullable(),
  createdAt: iso,
});

export const adminFeatureHistoryDto = z.object({
  items: z.array(adminFeatureHistoryEntryDto),
  nextCursor: z.string().nullable(),
});

const alertValues = z.record(z.string(), z.union([z.string(), z.number()]));
export const adminAlertDto = z.object({
  key: z.string(),
  severity: z.string(),
  kind: z.string(),
  details: z.object({ kind: z.string().optional(), values: alertValues.optional() }).nullable(),
  firstSeenAt: iso,
  lastSeenAt: iso,
  lastSentAt: iso.nullable(),
  occurrences: z.number(),
});
export const adminAlertListDto = z.array(adminAlertDto);
export const adminAlertRunDto = z.object({
  checkedAt: iso,
  firing: z.array(z.object({ key: z.string(), kind: z.string(), severity: z.string(), values: alertValues })),
  emailed: z.array(z.string()),
});

const nullableNumber = z.number().nullable();
export const adminMetricsDto = z.object({
  range: z.object({ from: iso, to: iso }),
  generations: z.object({
    total: z.number(),
    completed: z.number(),
    failed: z.number(),
    successRate: nullableNumber,
    failuresByCategory: counts,
    byKind: z.record(
      z.string(),
      z.object({ total: z.number(), completed: z.number(), failed: z.number(), providerUsd: z.number() })
    ),
  }),
  latencyMs: z.record(
    z.string(),
    z.object({
      count: z.number(),
      firstTokenP50: nullableNumber,
      firstTokenP95: nullableNumber,
      totalP50: nullableNumber,
      totalP95: nullableNumber,
    })
  ),
  daily: z.array(
    z.object({
      day: z.string(),
      total: z.number(),
      completed: z.number(),
      failed: z.number(),
      cancelled: z.number(),
      providerUsd: z.number(),
      revenueUsd: z.number(),
    })
  ),
  cost: z.object({ providerUsd: z.number(), revenueUsd: z.number(), costToRevenue: nullableNumber }),
  plans: z.record(
    z.string(),
    z.object({ providerUsd: z.number(), revenueUsd: z.number(), creditsBurned: z.number(), creditsBurnedUsd: z.number() })
  ),
  searches: z.object({
    executed: z.number(),
    queries: z.number(),
    byDay: counts,
    surchargeUsd: z.number(),
    providerUsd: z.number(),
    monthToDate: z.object({
      month: z.string(),
      requests: z.number(),
      queries: z.number(),
      freeRequests: z.number(),
      freeRemaining: z.number(),
    }),
  }),
  voice: z.object({
    transcriptionSeconds: z.number(),
    transcriptionUsd: z.number(),
    readAloudSeconds: z.number(),
    readAloudUsd: z.number(),
  }),
  reviews: z.object({ count: z.number(), providerUsd: z.number(), avgUsd: nullableNumber }),
  asks: z.object({
    generations: z.number(),
    workspaces: z.number(),
    perWorkspaceP50: nullableNumber,
    perWorkspaceMax: nullableNumber,
    depthDistribution: counts,
  }),
  notes: z.object({ created: z.number(), workspaces: z.number() }),
  billing: z.object({
    payments: z.number(),
    payers: z.number(),
    revenueUsd: z.number(),
    refunds: z.object({
      count: z.number(),
      amountUsd: z.number(),
      firstPurchase: z.number(),
      renewal: z.number(),
      rate: nullableNumber,
    }),
    disputes: z.object({ count: z.number(), rate: nullableNumber }),
    webhooks: z.object({ failed: z.number(), unprocessed: z.number() }),
  }),
  funnel: z.object({ signups: z.number(), verified: z.number(), firstGeneration: z.number(), paid: z.number() }),
  limitHits: z.record(z.string(), z.object({ people: z.number(), hits: z.number() })),
});

export const adminRouteMethodDto = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export const adminMetaDto = z.object({
  /** `BACKOFFICE_AUDIENCE` of this deployment. */
  environment: z.string(),
  /** The deployed git commit, when known. */
  version: z.string().nullable(),
  /** Every permission this Klecx knows (the backoffice's catalog must hold them all). */
  permissions: z.array(z.enum(ADMIN_PERMISSIONS)),
  routes: z.array(
    z.object({
      method: adminRouteMethodDto,
      /** e.g. `/api/v1/admin/users/:id/suspend`. */
      path: z.string(),
      /** null = any valid token. */
      permission: z.enum(ADMIN_PERMISSIONS).nullable(),
    })
  ),
});

// --- Backoffice Step 3.2: cost rollups & daily usage snapshot DTOs -----------

const dayStr = z.string();

const adminRangeDto = z.object({
  from: dayStr,
  to: dayStr,
  days: z.number(),
});

const costMetricsDto = z.object({
  calls: z.number(),
  failedCalls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  thoughtTokens: z.number(),
  audioInputTokens: z.number(),
  searches: z.number(),
  searchQueries: z.number(),
  audioSeconds: z.number(),
  images: z.number(),
  providerCostMicroUsd: z.number(),
  creditsCharged: z.number(),
  listValueMicroUsd: z.number(),
  realizedValueMicroUsd: z.number(),
  marginMicroUsd: z.number(),
});

const costPeriodSummaryDto = costMetricsDto.extend({
  from: dayStr,
  to: dayStr,
  days: z.number(),
  marginPct: nullableNumber,
  listMarginMicroUsd: z.number(),
  listMarginPct: nullableNumber,
  /** Ex-tax gross revenue from `subscription.paid` (micro-USD). */
  grossRevenueMicroUsd: z.number(),
  taxMicroUsd: z.number(),
  /** Ex-tax refunds from `refund.created` (micro-USD). */
  refundsMicroUsd: z.number(),
  netRevenueBeforeFeesMicroUsd: z.number(),
  /** Provider-reported fees if present in webhook payloads; null for Creem today. */
  providerFeeMicroUsd: nullableNumber,
  paymentCount: z.number(),
  refundCount: z.number(),
  disputeCount: z.number(),
  /** Unused paid credits ("breakage", guide A5 §4): net revenue before fees minus realized value. */
  breakageMicroUsd: z.number(),
});

export const adminCostSummaryDto = z.object({
  range: adminRangeDto,
  current: costPeriodSummaryDto,
  previous: costPeriodSummaryDto,
  searches: z.object({
    month: z.string(),
    monthToDateRequests: z.number(),
    monthToDateQueries: z.number(),
    freeRequestsPerMonth: z.number(),
    freeRequestsRemaining: z.number(),
    today: dayStr,
    todayRequests: z.number(),
    dailyRequestCap: z.number(),
  }),
});

export const adminCostTimeseriesDto = z.object({
  range: adminRangeDto,
  groupBy: z.enum(["none", "kind", "model", "plan"]),
  days: z.array(
    costMetricsDto.extend({
      day: dayStr,
      grossRevenueMicroUsd: z.number(),
      refundsMicroUsd: z.number(),
      groups: z.record(z.string(), costMetricsDto).optional(),
    })
  ),
});

export const adminCostBreakdownRowDto = costMetricsDto.extend({
  key: z.string(),
  avgCostPerCallMicroUsd: nullableNumber,
  costPer1kOutputTokensMicroUsd: nullableNumber,
  marginPct: nullableNumber,
  listMarginPct: nullableNumber,
  costSharePct: nullableNumber,
});

export const adminCostBreakdownDto = z.object({
  range: adminRangeDto,
  by: z.enum(["kind", "model", "plan"]),
  totals: costMetricsDto.extend({
    marginPct: nullableNumber,
    listMarginPct: nullableNumber,
  }),
  rows: z.array(adminCostBreakdownRowDto),
});

export const adminUnitEconomicsRowDto = z.object({
  plan: z.string(),
  /** "month" | "year" | null (for FREE). */
  interval: z.string().nullable(),
  planPriceMonthlyMicroUsd: z.number(),
  planCreditsPerMonth: z.number(),
  payingAccounts: z.number(),
  activeAccounts: z.number(),
  grossRevenueMicroUsd: z.number(),
  refundsMicroUsd: z.number(),
  netRevenueBeforeFeesMicroUsd: z.number(),
  paymentCount: z.number(),
  revenuePerAccountMicroUsd: nullableNumber,
  totalProviderCostMicroUsd: z.number(),
  totalRealizedValueMicroUsd: z.number(),
  totalCreditsCharged: z.number(),
  providerCostMeanMicroUsd: nullableNumber,
  providerCostMedianMicroUsd: nullableNumber,
  providerCostP95MicroUsd: nullableNumber,
  marginPerAccountMicroUsd: nullableNumber,
  realizedMarginPerAccountMicroUsd: nullableNumber,
  /** Count of accounts whose provider cost in the range exceeded their prorated plan payment. */
  accountsOverPaymentCount: z.number(),
});

export const adminCostUnitEconomicsDto = z.object({
  range: adminRangeDto,
  rows: z.array(adminUnitEconomicsRowDto),
});

export const adminTopAccountRowDto = z.object({
  billedAccountId: z.string(),
  userId: z.string().nullable(),
  /** Populated only when the admin token holds `users.pii`; null otherwise. */
  email: z.string().nullable(),
  plan: z.string(),
  interval: z.string().nullable(),
  calls: z.number(),
  providerCostMicroUsd: z.number(),
  creditsCharged: z.number(),
  listValueMicroUsd: z.number(),
  realizedValueMicroUsd: z.number(),
  marginMicroUsd: z.number(),
});

export const adminTopAccountsDto = z.object({
  range: adminRangeDto,
  limit: z.number(),
  hasPii: z.boolean(),
  accounts: z.array(adminTopAccountRowDto),
});

const userCostTotalsDto = z.object({
  calls: z.number(),
  failedCalls: z.number(),
  providerCostMicroUsd: z.number(),
  creditsCharged: z.number(),
  listValueMicroUsd: z.number(),
  realizedValueMicroUsd: z.number(),
  marginMicroUsd: z.number(),
});

export const adminUserCostsDto = z.object({
  userId: z.string(),
  billedAccountId: z.string().nullable(),
  plan: z.string(),
  range: adminRangeDto,
  paidByUser: userCostTotalsDto,
  inOtherWorkspaces: userCostTotalsDto,
  daily: z.array(
    z.object({
      day: dayStr,
      paidByUser: userCostTotalsDto,
      inOtherWorkspaces: userCostTotalsDto,
    })
  ),
  byKind: z.array(
    z.object({
      kind: z.string(),
      paidByUser: userCostTotalsDto,
      inOtherWorkspaces: userCostTotalsDto,
    })
  ),
  byModel: z.array(
    z.object({
      modelKey: z.string(),
      paidByUser: userCostTotalsDto,
      inOtherWorkspaces: userCostTotalsDto,
    })
  ),
});

const usageSnapshotDayDto = z.object({
  day: dayStr,
  /** False for a day first rolled up after it ended: storage and paying counts are null. */
  captured: z.boolean(),
  storage: z.object({
    attachmentBytes: z.number(),
    attachmentCount: z.number(),
    speechCacheBytes: z.number(),
    speechCacheEntries: z.number(),
    speechCacheSeconds: z.number(),
    exportBytes: z.number(),
    supportScreenshotBytes: z.number(),
    totalBytes: z.number(),
  }).nullable(),
  emails: z.object({
    total: z.number(),
    notification: z.number(),
    authAndTransactional: z.number(),
  }),
  accounts: z.object({
    active: z.number(),
    payingTotal: z.number().nullable(),
    payingByPlan: z.object({
      LITE: z.number(),
      STANDARD: z.number(),
      PRO: z.number(),
    }).nullable(),
    payingByPlanInterval: z.object({
      LITE: z.object({ month: z.number(), year: z.number() }),
      STANDARD: z.object({ month: z.number(), year: z.number() }),
      PRO: z.object({ month: z.number(), year: z.number() }),
    }).nullable(),
  }),
});

export const adminUsageSnapshotDto = z.object({
  range: adminRangeDto,
  latest: usageSnapshotDayDto.nullable(),
  days: z.array(usageSnapshotDayDto),
});
