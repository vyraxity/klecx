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
