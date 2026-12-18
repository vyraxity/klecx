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

/** Backoffice Step 4.3: account access recovery answers (no email addresses). */
export const adminChangeEmailDto = z.object({ ok: z.literal(true), revokedSessions: z.number().int() });
export const adminRemoveSignInMethodDto = z.object({
  ok: z.literal(true),
  provider: z.enum(["credential", "google", "github"]),
  passwordLinkSent: z.boolean(),
  revokedSessions: z.number().int(),
});
export const adminSendPasswordLinkDto = z.object({
  ok: z.literal(true),
  hadPassword: z.boolean(),
  expiresAt: z.string(),
});

/** Backoffice Step 4.2: end every session of a person. */
export const adminRevokeSessionsDto = z.object({ revoked: z.number() });

/** Backoffice Step 4.2: a username changed by support. */
export const adminRenameUsernameDto = z.object({ previous: z.string().nullable(), username: z.string() });

/**
 * Backoffice Step 4.2: accounts whose username is now reserved for group
 * mentions (`scripts/list-reserved-username-conflicts.mjs`). The username is
 * the reserved word itself (`all`, `team`…), so it is shown without `users.pii`.
 */
export const adminReservedUsernameConflictsDto = z.object({
  checked: z.number(),
  items: z.array(z.object({ id: z.string(), username: z.string().nullable(), reservedName: z.string(), createdAt: iso })),
});

/** Backoffice Step 4.4: account deletions (ids, dates and an error code only). */
export const adminDeletionStatus = z.enum(["pending", "purged", "failed"]);
export const adminDeletionDto = z.object({
  userId: z.string(),
  status: adminDeletionStatus,
  requestedAt: iso,
  purgeAfter: iso,
  purgedAt: iso.nullable(),
  lastErrorCode: z.string().nullable(),
  lastAttemptAt: iso.nullable(),
});
export const adminDeletionListDto = z.object({ items: z.array(adminDeletionDto), nextCursor: z.string().nullable() });

/** Backoffice Step 4.4: an admin restored a deleted account. */
export const adminRestoreAccountDto = z.object({ restored: z.literal(true) });

/** Backoffice Step 4.4: accounts erased since a time (for the backoffice's note clean-up). */
export const adminPurgedUsersDto = z.object({
  items: z.array(z.object({ id: z.string(), purgedAt: iso })),
  nextCursor: z.string().nullable(),
});

/** Backoffice Step 4.4: a person's data exports (no file links, no file names). */
export const adminDataExportDto = z.object({
  id: z.string(),
  status: z.enum(["PENDING", "READY", "FAILED", "EXPIRED"]),
  bytes: z.number().nullable(),
  filesIncluded: z.number(),
  filesSkipped: z.number(),
  errorCode: z.string().nullable(),
  createdAt: iso,
  finishedAt: iso.nullable(),
  expiresAt: iso.nullable(),
});
export const adminUserExportsDto = z.object({
  exports: z.array(adminDataExportDto),
  nextAllowedAt: iso.nullable(),
  extraAllowed: z.boolean(),
});
export const adminRerunExportDto = z.object({ export: adminDataExportDto });
export const adminAllowExtraExportDto = z.object({ extraAllowed: z.literal(true) });

const adminFeatureChangeDto = z
  .object({
    reason: z.string().nullable(),
    since: iso,
    byUserId: z.string().nullable(),
    byAdminId: z.string().nullable(),
  })
  .nullable();
export const adminFeatureStateDto = z.object({
  key: z.string(),
  enabled: z.boolean(),
  /** 2026-12-16: false for a feature that is off until an admin turns it on (image generation). */
  defaultEnabled: z.boolean(),
  disabledByEnv: z.boolean(),
  paused: adminFeatureChangeDto,
  /** 2026-12-16: an admin turned on a feature that is off by default. */
  turnedOn: adminFeatureChangeDto,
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

/** Backoffice Step 6.3: the alerts inbox. */
export const adminAlertItemDto = z.object({
  id: z.string(),
  key: z.string(),
  kind: z.string(),
  severity: z.string(),
  values: alertValues,
  state: z.enum(["open", "acknowledged", "snoozed", "cleared"]),
  firstSeenAt: iso,
  lastSeenAt: iso,
  lastSentAt: iso.nullable(),
  occurrences: z.number(),
  clearedAt: iso.nullable(),
  acknowledgedAt: iso.nullable(),
  acknowledgedByAdminId: z.string().nullable(),
  ackNote: z.string().nullable(),
  snoozedUntil: iso.nullable(),
  snoozedByAdminId: z.string().nullable(),
  snoozeReason: z.string().nullable(),
});
export const adminAlertInboxDto = z.object({
  items: z.array(adminAlertItemDto),
  nextCursor: z.string().nullable(),
  counts: z.object({ open: z.number(), acknowledged: z.number(), snoozed: z.number(), cleared: z.number() }),
});
export const adminAcknowledgeAlertDto = z.object({ alert: adminAlertItemDto, changed: z.boolean() });
export const adminSnoozeAlertDto = z.object({ alert: adminAlertItemDto });
export const adminAlertRunDto = z.object({
  checkedAt: iso,
  firing: z.array(z.object({ key: z.string(), kind: z.string(), severity: z.string(), values: alertValues })),
  emailed: z.array(z.string()),
});

/** Backoffice Step 3.5: editable monitoring alert thresholds and AI monthly budget. */
const adminAccountCostUsdDto = z.object({
  FREE: z.number(),
  LITE: z.number(),
  STANDARD: z.number(),
  PRO: z.number(),
});

const adminThresholdValuesDto = z.object({
  providerMinCalls: z.number(),
  providerFailureRate: z.number(),
  providerQuotaCount: z.number(),
  accountCostUsd: adminAccountCostUsdDto,
  costToRevenue: z.number(),
  limitAbuseDays: z.number(),
  stuckMinutes: z.number(),
  dbConnectionShare: z.number(),
  webhookStuckMinutes: z.number(),
  searchCapShare: z.number(),
  jobStuckMinutes: z.number(),
  jobOverdueIntervals: z.number(),
  costDailySpikeMultiplier: z.number(),
  costDailySpikeMinUsd: z.number(),
  accountCostSpikeUsd: z.number(),
  planMarginMinCalls: z.number(),
  monthlyAiBudgetMicroUsd: z.number().nullable(),
});

export const adminMonitoringThresholdsDto = z.object({
  thresholds: adminThresholdValuesDto,
  defaults: adminThresholdValuesDto,
  updatedAt: iso.nullable(),
});

export const adminAiBudgetDto = z.object({
  monthlyAiBudgetMicroUsd: z.number().nullable(),
  updatedAt: iso.nullable(),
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

export const ADMIN_LIMIT_KINDS = [
  "DAILY_CREDIT_CAP",
  "CONCURRENCY",
  "SEARCH_CAP",
  "VOICE_CAP",
  "READ_ALOUD_CAP",
] as const;

export const adminLimitHitItemDto = z.object({
  id: z.string(),
  userId: z.string(),
  userName: z.string().nullable(),
  userEmail: z.string().nullable(),
  userEmailMasked: z.boolean(),
  plan: z.string(),
  kind: z.string(),
  day: z.string(),
  count: z.number(),
  firstAt: iso,
  lastAt: iso,
});

export const adminLimitHitTopAccountDto = z.object({
  userId: z.string(),
  userName: z.string().nullable(),
  userEmail: z.string().nullable(),
  userEmailMasked: z.boolean(),
  plan: z.string(),
  totalHits: z.number(),
  daysHit: z.number(),
  kinds: z.array(z.string()),
  lastAt: iso,
});

export const adminLimitHitsDto = z.object({
  range: z.object({ from: iso, to: iso }),
  items: z.array(adminLimitHitItemDto),
  topAccounts: z.array(adminLimitHitTopAccountDto),
  totals: z.object({
    hits: z.number(),
    people: z.number(),
    rows: z.number(),
  }),
  nextCursor: z.string().nullable(),
  hasPii: z.boolean(),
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

// ── Backoffice Step 4.1: find a person and the account page ─────────────────

/** Plan keys as stored (`FREE` | `LITE` | `STANDARD` | `PRO`). */
const planKey = z.string();

/**
 * One `audit_logs` row about a person: what happened, when, by whom. No
 * metadata beyond ids (keys ending in `Id`) and, for admin actions, the
 * admin's reason.
 */
export const adminAuditEntryDto = z.object({
  id: z.string(),
  createdAt: iso,
  action: z.string(),
  actorType: z.enum(["USER", "ADMIN", "SYSTEM"]),
  /** The Klecx account that acted (USER rows); null for admins and the system. */
  actorUserId: z.string().nullable(),
  adminId: z.string().nullable(),
  adminEmail: z.string().nullable(),
  targetId: z.string().nullable(),
  /** The admin's reason (ADMIN rows only). */
  reason: z.string().nullable(),
  ids: z.record(z.string(), z.string()),
});

export const adminUserAuditPageDto = z.object({
  items: z.array(adminAuditEntryDto),
  nextCursor: z.string().nullable(),
});

export const adminUserStatusDto = z.object({
  deleted: z.boolean(),
  suspended: z.boolean(),
  creditsFrozen: z.boolean(),
  disputed: z.boolean(),
});

export const adminUserSearchResultDto = z.object({
  id: z.string(),
  /** Full with `users.pii`, else masked (`j•••@g•••.com`). */
  email: z.string(),
  emailMasked: z.boolean(),
  /** Only with `users.pii`. */
  username: z.string().nullable(),
  plan: planKey,
  status: adminUserStatusDto,
  createdAt: iso,
  matchedBy: z.enum(["id", "email", "username", "customer_id", "subscription_id", "email_prefix"]),
});

export const adminUserSearchDto = z.object({
  items: z.array(adminUserSearchResultDto),
  /** True when more than the 20 shown matched (a prefix search). */
  truncated: z.boolean(),
});

export const adminUserDetailDto = z.object({
  id: z.string(),
  createdAt: iso,
  /** Whether the token held `users.pii` (name, email, username, sign-in methods). */
  pii: z.boolean(),
  profile: z.object({
    name: z.string().nullable(),
    email: z.string(),
    emailMasked: z.boolean(),
    username: z.string().nullable(),
  }),
  account: z.object({
    emailVerified: z.boolean(),
    role: z.string(),
    /** Start of the newest session still stored (sign-outs delete theirs). */
    lastSignInAt: iso.nullable(),
    activeSessions: z.number(),
  }),
  state: z.object({
    deletedAt: iso.nullable(),
    deletion: z
      .object({ requestedAt: iso, purgeAfter: iso, purgedAt: iso.nullable() })
      .nullable(),
    suspendedAt: iso.nullable(),
    suspendedReason: z.string().nullable(),
    creditsFrozenAt: iso.nullable(),
    creditsFrozenReason: z.string().nullable(),
    twoFactorEnabled: z.boolean(),
    /** Set while repeated wrong codes lock two-factor sign-in. */
    twoFactorLockedUntil: iso.nullable(),
    /** Backoffice Step 4.2: username changes used (the person may change it once; support can reset it). */
    usernameChangeCount: z.number(),
  }),
  /** Provider ids (`credential`, `google`, `github`); null without `users.pii`. */
  signInMethods: z.array(z.string()).nullable(),
  subscription: z
    .object({
      plan: planKey,
      interval: z.string(),
      status: z.string(),
      currentPeriodStart: iso.nullable(),
      currentPeriodEnd: iso.nullable(),
      cancelAtPeriodEnd: z.boolean(),
      providerCustomerId: z.string().nullable(),
      providerSubscriptionId: z.string().nullable(),
      lastEventAt: iso.nullable(),
    })
    .nullable(),
  effectivePlan: planKey,
  generationBlocked: z.boolean(),
  credits: z
    .object({
      planBalance: z.number(),
      topupBalance: z.number(),
      total: z.number(),
      allowancePlan: planKey,
      allowanceKey: z.string().nullable(),
    })
    .nullable(),
  counts: z.object({
    ownedWorkspaces: z.number(),
    ownedProjects: z.number(),
    workspaceMemberships: z.number(),
    projectMemberships: z.number(),
    collaborators: z.number(),
    collaboratorLimit: z.number(),
    supportTickets: z.number(),
    dataExports: z.number(),
  }),
  collaboratorGrace: z
    .object({ limit: z.number(), graceEndsAt: iso, enforcedAt: iso.nullable(), active: z.boolean() })
    .nullable(),
  recentAudit: z.array(adminAuditEntryDto),
});

/**
 * Sign-in IPs (`users.ip.request` + an approved reveal for this person, guide
 * A3). `ipAddress` and `userAgent` are allowed by the privacy test for this
 * route only.
 */
export const adminSignInIpsDto = z.object({
  approvalId: z.string(),
  items: z.array(
    z.object({
      ipAddress: z.string().nullable(),
      userAgent: z.string().nullable(),
      deviceLabel: z.string().nullable(),
      country: z.string().nullable(),
      client: z.string().nullable(),
      createdAt: iso,
      lastActiveAt: iso,
      expiresAt: iso,
      active: z.boolean(),
    })
  ),
});

// ── Backoffice Step 4.5: support tickets ────────────────────────────────────

const ticketStatus = z.enum(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]);

export const adminSupportTicketListItemDto = z.object({
  id: z.string(),
  topic: z.string(),
  status: ticketStatus,
  createdAt: iso,
  /** Null when the request was sent signed out. */
  userId: z.string().nullable(),
  /** The address the person typed: full with `users.pii`, else masked. */
  email: z.string(),
  emailMasked: z.boolean(),
  screenshotCount: z.number(),
});

export const adminSupportTicketsDto = z.object({
  items: z.array(adminSupportTicketListItemDto),
  nextCursor: z.string().nullable(),
  /** Tickets per status for the same topic / person filter. */
  counts: z.record(ticketStatus, z.number()),
});

/**
 * One ticket as the person sent it **to support** (guide A4: `support.read`).
 * `message` is the person's own text; `diagnostics` only the support form's
 * known fields; screenshots as signed links valid 10 minutes.
 */
export const adminSupportTicketDto = adminSupportTicketListItemDto.omit({ screenshotCount: true }).extend({
  message: z.string(),
  diagnostics: z
    .object({
      appVersion: z.string().nullable(),
      build: z.string().nullable(),
      clientTimestamp: z.string().nullable(),
      userAgent: z.string().nullable(),
      language: z.string().nullable(),
      screen: z.string().nullable(),
      timeZone: z.string().nullable(),
      hasActiveSession: z.boolean().nullable(),
    })
    .nullable(),
  screenshots: z.array(
    z.object({
      id: z.string(),
      mime: z.string(),
      bytes: z.number(),
      width: z.number().nullable(),
      height: z.number().nullable(),
      /** Null when the link couldn't be signed. */
      url: z.string().nullable(),
    })
  ),
  screenshotLinksExpireAt: iso.nullable(),
  /** Screenshots are deleted 90 days after the request. */
  screenshotsDeleteAfter: iso,
  person: z
    .object({
      id: z.string(),
      deleted: z.boolean(),
      suspended: z.boolean(),
      effectivePlan: planKey,
      subscription: z
        .object({
          plan: planKey,
          status: z.string(),
          cancelAtPeriodEnd: z.boolean(),
          currentPeriodEnd: iso.nullable(),
        })
        .nullable(),
    })
    .nullable(),
  /** Billing requests only: the refund policy check as of now (`getRefundEligibility()`). */
  refund: z
    .object({
      eligible: z.boolean(),
      rule: z.enum(["first_purchase_14d", "renewal_7d", "error"]).nullable(),
      creditsUsedPct: z.number().nullable(),
      daysSincePayment: z.number().nullable(),
      paymentNumber: z.number(),
      previousRefunds: z.number(),
      paidAt: iso.nullable(),
    })
    .nullable(),
});

export const adminSetTicketStatusDto = z.object({
  id: z.string(),
  status: ticketStatus,
  previousStatus: ticketStatus,
  /** False when the ticket already had that status (nothing written). */
  changed: z.boolean(),
});

// --- Backoffice Step 4.7: blocked sign-up email domains ---------------------

export const adminBlockedDomainDto = z.object({
  domain: z.string(),
  reason: z.string(),
  addedByAdminId: z.string().nullable(),
  createdAt: iso,
});

export const adminBlockedDomainListDto = z.object({
  items: z.array(adminBlockedDomainDto),
  builtIn: z.array(z.string()),
});

export const adminRemoveBlockedDomainDto = z.object({
  ok: z.literal(true),
  domain: z.string(),
});

// --- Backoffice Step 4.6: collaborator-limit grace periods -----------------

export const adminMemberLimitGraceStateDto = z.enum(["active", "enforced"]);

export const adminMemberLimitGraceItemDto = z.object({
  id: z.string(),
  ownerId: z.string(),
  /** Only with `users.pii`; null otherwise. */
  ownerName: z.string().nullable(),
  /** Masked (`j•••@g•••.com`) without `users.pii`. */
  ownerEmail: z.string(),
  ownerEmailMasked: z.boolean(),
  plan: planKey,
  collaborators: z.number().int(),
  limit: z.number().int(),
  currentLimit: z.number().int(),
  suspendedMembersCount: z.number().int(),
  state: adminMemberLimitGraceStateDto,
  graceEndsAt: iso,
  enforcedAt: iso.nullable(),
  createdAt: iso,
});

export const adminMemberLimitGracesDto = z.object({
  items: z.array(adminMemberLimitGraceItemDto),
  counts: z.object({
    active: z.number().int(),
    enforced: z.number().int(),
  }),
  nextCursor: z.string().nullable(),
  hasPii: z.boolean(),
});

export const adminExtendMemberLimitGraceDto = z.object({
  ownerId: z.string(),
  limit: z.number().int(),
  previousGraceEndsAt: iso,
  graceEndsAt: iso,
  daysAdded: z.number().int(),
});

export const adminRestoreMemberLimitGraceDto = z.object({
  ownerId: z.string(),
  restoredCount: z.number().int(),
});

// ── Backoffice Step 5.1: subscriptions ─────────────────────────────────────

const adminSubscriptionDto = z.object({
  id: z.string(),
  userId: z.string(),
  plan: planKey,
  interval: z.enum(["month", "year"]),
  status: z.string(),
  currentPeriodStart: iso.nullable(),
  currentPeriodEnd: iso.nullable(),
  cancelAtPeriodEnd: z.boolean(),
  providerCustomerId: z.string().nullable(),
  providerSubscriptionId: z.string().nullable(),
  lastEventAt: iso.nullable(),
  createdAt: iso,
  updatedAt: iso,
  actions: z.object({
    cancelAtPeriodEnd: z.boolean(),
    cancelNow: z.boolean(),
    changePlan: z.boolean(),
    clearDispute: z.boolean(),
  }),
});

const adminRefundEligibilityDto = z.object({
  eligible: z.boolean(),
  rule: z.enum(["first_purchase_14d", "renewal_7d", "error"]).nullable(),
  creditsUsedPct: z.number().nullable(),
  daysSincePayment: z.number().nullable(),
  paymentNumber: z.number(),
  previousRefunds: z.number(),
  paidAt: iso.nullable(),
});

/** `GET /api/v1/admin/users/:id/subscription`. */
export const adminUserSubscriptionDto = z.object({
  userId: z.string(),
  effectivePlan: planKey,
  generationBlocked: z.boolean(),
  subscription: adminSubscriptionDto.nullable(),
  credits: z
    .object({ planBalance: z.number(), topupBalance: z.number(), allowancePlan: planKey, frozen: z.boolean() })
    .nullable(),
  refund: adminRefundEligibilityDto.nullable(),
  refundPolicy: z.object({ firstPurchaseDays: z.number(), firstPurchaseMaxUsedPct: z.number(), renewalDays: z.number() }),
  refundApprovals: z.array(
    z.object({
      id: z.string(),
      subscriptionId: z.string().nullable(),
      amountCents: z.number().nullable(),
      note: z.string().nullable(),
      eligibleAtApproval: z.boolean().nullable(),
      ruleAtApproval: z.string().nullable(),
      adminId: z.string().nullable(),
      adminEmail: z.string().nullable(),
      createdAt: iso,
    })
  ),
  plans: z.array(z.object({ key: planKey, credits: z.number(), members: z.number() })),
});

/** `GET /api/v1/admin/subscriptions`. */
export const adminSubscriptionListDto = z.object({
  items: z.array(adminSubscriptionDto.extend({ effectivePlan: planKey, disputedAt: iso.nullable() })),
  nextCursor: z.string().nullable(),
  total: z.number(),
});

export const adminCancelSubscriptionDto = z.object({
  subscription: adminSubscriptionDto,
  changed: z.boolean(),
  planBefore: planKey,
  planAfter: planKey,
});

export const adminChangePlanDto = z.object({
  subscription: adminSubscriptionDto,
  kind: z.enum(["upgrade", "downgrade"]),
  planBefore: planKey,
  planAfter: planKey,
  creditsDelta: z.number().nullable(),
  creditsError: z.string().nullable(),
  balance: z.object({ planBalance: z.number(), topupBalance: z.number() }).nullable(),
});

export const adminClearDisputeDto = z.object({
  subscription: adminSubscriptionDto,
  planBefore: planKey,
  planAfter: planKey,
});

export const adminRefundApprovalDto = z.object({
  id: z.string(),
  createdAt: iso,
  refund: adminRefundEligibilityDto,
});

// ── Backoffice Step 5.4: dispute evidence pack ─────────────────────────────

export const adminDisputeEvidenceEventDto = z.object({
  id: z.string(),
  provider: z.string(),
  providerEventId: z.string(),
  type: z.string(),
  status: z.string(),
  error: z.string().nullable(),
  receivedAt: iso,
  processedAt: iso.nullable(),
  transactionId: z.string().nullable(),
  subscriptionId: z.string().nullable(),
  customerId: z.string().nullable(),
  refundId: z.string().nullable(),
  disputeId: z.string().nullable(),
  grossPaymentCents: z.number().int(),
  taxCents: z.number().int(),
  refundExTaxCents: z.number().int(),
  disputeExTaxCents: z.number().int(),
});

export const adminDisputeEvidenceConsentDto = z.object({
  id: z.string(),
  kind: z.string(),
  plan: planKey,
  interval: z.enum(["month", "year"]),
  version: z.string(),
  checkoutId: z.string().nullable(),
  createdAt: iso,
});

export const adminDisputeEvidenceLedgerDto = z.object({
  id: z.string(),
  type: z.string(),
  planDelta: z.number().int(),
  topupDelta: z.number().int(),
  planAfter: z.number().int(),
  topupAfter: z.number().int(),
  generationId: z.string().nullable(),
  reason: z.string().nullable(),
  estimated: z.boolean(),
  createdAt: iso,
});

export const adminDisputeEvidenceSignInDto = z.object({
  createdAt: iso,
  lastActiveAt: iso,
  expiresAt: iso,
  active: z.boolean(),
  deviceLabel: z.string().nullable(),
  country: z.string().nullable(),
  client: z.string().nullable(),
  /** Only populated when an approved IP reveal (`ipSubject` + `approvalId`) matches this person; always null otherwise. */
  ipAddress: z.string().nullable(),
});

/** `GET /api/v1/admin/subscriptions/:id/dispute-evidence?paymentId=` (`billing.read`). No user content; dates, credits, kinds and counts only. */
export const adminDisputeEvidenceDto = z.object({
  generatedAt: iso,
  subscription: z.object({
    id: z.string(),
    userId: z.string(),
    plan: planKey,
    interval: z.enum(["month", "year"]),
    status: z.string(),
    currentPeriodStart: iso.nullable(),
    currentPeriodEnd: iso.nullable(),
    cancelAtPeriodEnd: z.boolean(),
    providerCustomerId: z.string().nullable(),
    providerSubscriptionId: z.string().nullable(),
    createdAt: iso,
    updatedAt: iso,
  }),
  account: z.object({
    userId: z.string(),
    /** Masked (`j•••@g•••.com`) unless the admin holds `users.pii`. */
    email: z.string(),
    emailMasked: z.boolean(),
    emailVerified: z.boolean(),
    createdAt: iso,
    deletedAt: iso.nullable(),
    suspendedAt: iso.nullable(),
  }),
  terms: z.object({
    version: z.string(),
    consentVersionCurrent: z.string(),
    refundPolicyPath: z.string(),
  }),
  payment: z.object({
    paymentId: z.string().nullable(),
    transactionId: z.string().nullable(),
    paidAt: iso.nullable(),
    creditsGranted: z.number().int().nullable(),
    periodStart: iso,
    periodEnd: iso,
  }),
  refundEligibility: adminRefundEligibilityDto,
  billingEvents: z.array(adminDisputeEvidenceEventDto),
  consents: z.array(adminDisputeEvidenceConsentDto),
  creditLedger: z.array(adminDisputeEvidenceLedgerDto),
  creditLedgerTruncated: z.boolean(),
  usage: z.object({
    totalCalls: z.number().int(),
    totalCreditsCharged: z.number().int(),
    byKind: z.array(
      z.object({
        kind: z.string(),
        calls: z.number().int(),
        creditsCharged: z.number().int(),
      })
    ),
    byDay: z.array(
      z.object({
        day: z.string(),
        calls: z.number().int(),
        creditsCharged: z.number().int(),
      })
    ),
    activityCounts: z.array(
      z.object({
        action: z.string(),
        count: z.number().int(),
        firstAt: iso,
        lastAt: iso,
      })
    ),
  }),
  ipsIncluded: z.boolean(),
  ipRevealApprovalId: z.string().nullable(),
  signIns: z.array(adminDisputeEvidenceSignInDto),
});

// ── Backoffice Step 5.5: subscriptions out of step with the billing provider ──

const driftInterval = z.enum(["month", "year"]);
const adminDriftCurrentDto = z.object({
  status: z.string(),
  plan: planKey,
  interval: driftInterval,
  cancelAtPeriodEnd: z.boolean(),
  currentPeriodEnd: iso.nullable(),
  lastEventAt: iso.nullable(),
});

const adminBillingDriftDto = z.object({
  id: z.string(),
  subscriptionId: z.string(),
  userId: z.string(),
  providerSubscriptionId: z.string(),
  reasons: z.array(z.string()),
  local: z.object({
    status: z.string(),
    plan: planKey,
    interval: driftInterval,
    cancelAtPeriodEnd: z.boolean(),
    currentPeriodEnd: iso.nullable(),
  }),
  provider: z.object({
    status: z.string().nullable(),
    plan: planKey.nullable(),
    interval: driftInterval.nullable(),
    currentPeriodEnd: iso.nullable(),
  }),
  current: adminDriftCurrentDto.nullable(),
  detectedAt: iso,
  lastSeenAt: iso,
  resolvedAt: iso.nullable(),
  resolution: z.enum(["cleared", "resynced", "dismissed"]).nullable(),
  resolvedByAdminId: z.string().nullable(),
  resolveReason: z.string().nullable(),
  actions: z.object({ resync: z.boolean(), dismiss: z.boolean() }),
});

/** `GET /api/v1/admin/billing-drifts`. */
export const adminBillingDriftListDto = z.object({
  items: z.array(adminBillingDriftDto),
  nextCursor: z.string().nullable(),
  counts: z.object({ open: z.number(), resolved: z.number() }),
});

/** `POST /api/v1/admin/billing-drifts/:id/resync`. */
export const adminResyncBillingDriftDto = z.object({
  driftId: z.string(),
  resolved: z.boolean(),
  remainingReasons: z.array(z.string()),
  event: z.string(),
  applied: z.boolean(),
  before: adminDriftCurrentDto,
  after: adminDriftCurrentDto.nullable(),
});

/** `POST /api/v1/admin/billing-drifts/:id/dismiss`. */
export const adminDismissBillingDriftDto = z.object({
  driftId: z.string(),
  resolution: z.literal("dismissed"),
});

// ── Backoffice Step 6.5: read-aloud audio cache ────────────────────────────

export const adminSpeechCacheItemDto = z.object({
  key: z.string(),
  voiceId: z.string(),
  modelId: z.string(),
  seconds: z.number(),
  bytes: z.number().int(),
  createdAt: iso,
  lastUsedAt: iso,
});

export const adminSpeechCacheTotalsDto = z.object({
  entries: z.number().int(),
  bytes: z.number(),
  seconds: z.number(),
});

/** `GET /api/v1/admin/speech-cache` (never any text). */
export const adminSpeechCacheListDto = z.object({
  items: z.array(adminSpeechCacheItemDto),
  nextCursor: z.string().nullable(),
  totals: adminSpeechCacheTotalsDto,
});

/** `DELETE /api/v1/admin/speech-cache/:key`. */
export const adminDeleteSpeechCacheDto = z.object({
  deleted: z.literal(true),
  key: z.string(),
});
