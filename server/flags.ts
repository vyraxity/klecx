import "server-only";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { log, errInfo } from "@/server/log";
import { ApiError } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import {
  AI_PAUSED_CODE,
  FEATURE_FLAG_CACHE_MS,
  FEATURE_KEYS,
  FEATURE_PAUSED_CODE,
  featureDefault,
  type FeatureKey,
  type FeatureStates,
} from "@/lib/features/flags";

/**
 * Step 10.6 feature switches (keys and rules: `lib/features/flags.ts`).
 * A feature is off when `DISABLED_FEATURES` lists it; otherwise an admin's runtime
 * switch (a `feature_flags` row) decides, and without one its default
 * (`featureDefault()`: on, except image generation). Runtime switches are cached
 * per instance for `FEATURE_FLAG_CACHE_MS`; if the table can't be read, the last
 * known switches stay in force (none before the first successful read: defaults).
 */

interface SwitchInfo {
  enabled: boolean;
  reason: string | null;
  updatedAt: Date;
}

let cache: { at: number; pauses: Map<FeatureKey, SwitchInfo> } | null = null;
let inflight: Promise<Map<FeatureKey, SwitchInfo>> | null = null;

// Jest workers share one database: under tests, runtime pauses are read only in a
// test file that opts in (`enableRuntimePausesForTesting`), so one file's pause can't
// leak into another file running at the same time.
let runtimeReads = process.env.NODE_ENV !== "test";

async function loadPauses(): Promise<Map<FeatureKey, SwitchInfo>> {
  if (!runtimeReads) return new Map();
  if (cache && Date.now() - cache.at < FEATURE_FLAG_CACHE_MS) return cache.pauses;
  inflight ??= (async () => {
    try {
      const rows = await db.featureFlag.findMany();
      const pauses = new Map<FeatureKey, SwitchInfo>();
      for (const row of rows) {
        if ((FEATURE_KEYS as readonly string[]).includes(row.key)) {
          pauses.set(row.key as FeatureKey, {
            enabled: row.enabled,
            reason: row.reason,
            updatedAt: row.updatedAt,
          });
        }
      }
      cache = { at: Date.now(), pauses };
      return pauses;
    } catch (err) {
      log.warn({ err: errInfo(err) }, "feature flags: could not read runtime pauses");
      // Keep the last known pauses; retry on the next call.
      return cache?.pauses ?? new Map();
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function disabledByEnv(key: FeatureKey): boolean {
  return env.DISABLED_FEATURES.includes(key);
}

function stateOf(key: FeatureKey, row: { enabled: boolean } | undefined): boolean {
  if (disabledByEnv(key)) return false;
  return row ? row.enabled : featureDefault(key);
}

/** Whether a feature is on right now (env, runtime switch, default). */
export async function isFeatureOn(key: FeatureKey): Promise<boolean> {
  if (disabledByEnv(key)) return false;
  const pauses = await loadPauses();
  return stateOf(key, pauses.get(key));
}

/** Every feature's state, for `GET /api/v1/features` and the root layout (booleans only). */
export async function getFeatureStates(): Promise<FeatureStates> {
  const pauses = await loadPauses();
  return Object.fromEntries(
    FEATURE_KEYS.map((key) => [key, stateOf(key, pauses.get(key))])
  ) as FeatureStates;
}

/** 503 for a paused feature: `ai_paused` for the kill switch, else `feature_paused` with the key. */
export function featurePausedError(key: FeatureKey): ApiError {
  return key === "ai"
    ? new ApiError(503, AI_PAUSED_CODE, "AI features are paused for now", { feature: key })
    : new ApiError(503, FEATURE_PAUSED_CODE, "This feature is paused for now", { feature: key });
}

/** Throws `featurePausedError()` when the feature is off. Call it before reserving credits. */
export async function assertFeature(key: FeatureKey): Promise<void> {
  if (!(await isFeatureOn(key))) throw featurePausedError(key);
}

/** An AI feature needs the kill switch and its own switch to be on. */
export async function assertAiFeature(key?: Exclude<FeatureKey, "ai">): Promise<void> {
  await assertFeature("ai");
  if (key) await assertFeature(key);
}

interface SwitchChange {
  reason: string | null;
  since: string;
  byUserId: string | null;
  byAdminId: string | null;
}

export interface AdminFeatureState {
  key: FeatureKey;
  /** What the app does now. */
  enabled: boolean;
  /** Its state when no admin changed it (false for image generation). */
  defaultEnabled: boolean;
  /** Off through `DISABLED_FEATURES`: an admin can't turn it on (change the variable and redeploy). */
  disabledByEnv: boolean;
  /**
   * An admin's runtime pause, if any: `byAdminId` = the backoffice admin,
   * `byUserId` = a Klecx `ADMIN` account (local dev-cookie path, and pauses from before Backoffice Step 2.1).
   */
  paused: SwitchChange | null;
  /** An admin turned on a feature that is off by default (image generation). */
  turnedOn: SwitchChange | null;
}

/** Admins: every feature with where its state comes from. Reads the table directly (no cache). */
export async function listFeatureFlags(caller: AdminCaller): Promise<AdminFeatureState[]> {
  requireAdminPermission(caller, "features.read");
  return readFeatureStates();
}

async function readFeatureStates(): Promise<AdminFeatureState[]> {
  const rows = await db.featureFlag.findMany();
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return FEATURE_KEYS.map((key) => {
    const row = byKey.get(key);
    const change: SwitchChange | null = row
      ? {
          reason: row.reason,
          since: row.updatedAt.toISOString(),
          byUserId: row.updatedById,
          byAdminId: row.updatedByAdminId,
        }
      : null;
    return {
      key,
      enabled: stateOf(key, row),
      defaultEnabled: featureDefault(key),
      disabledByEnv: disabledByEnv(key),
      paused: row && !row.enabled ? change : null,
      turnedOn: row && row.enabled ? change : null,
    };
  });
}

/**
 * Prisma's default 2 s wait for a connection is too short on a cold serverless start
 * (an admin's switch change failed on preview with P2028 "Unable to start a transaction
 * in the given time", 2026-12-16). Same values as `server/services/credits.ts`.
 */
const SWITCH_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

/**
 * Admins: pause (`enabled: false`) or resume (`enabled: true`) a feature at runtime;
 * for a feature that is off by default (image generation), `enabled: true` turns it on
 * and `enabled: false` turns it back off. A row is kept only while the state differs
 * from the default. Applies at once on this instance and within `FEATURE_FLAG_CACHE_MS`
 * on the others. Nothing overrides `DISABLED_FEATURES`. Every change is written to
 * `audit_logs` (`FEATURE_RESUMED` = on, `FEATURE_PAUSED` = off).
 */
export async function setFeatureFlag(
  caller: AdminCaller,
  key: FeatureKey,
  input: { enabled: boolean; reason?: string }
): Promise<AdminFeatureState> {
  const admin = requireAdminPermission(caller, "features.manage");
  const reason = input.reason?.trim() || null;
  const audit = adminAuditData(admin, input.enabled ? "FEATURE_RESUMED" : "FEATURE_PAUSED", key, reason ? { reason } : undefined);
  if (input.enabled === featureDefault(key)) {
    await db.$transaction(
      [db.featureFlag.deleteMany({ where: { key } }), db.auditLog.create({ data: audit })],
      SWITCH_TX_OPTIONS
    );
  } else {
    const by = {
      enabled: input.enabled,
      reason,
      updatedById: admin.userId ?? null,
      updatedByAdminId: admin.adminId,
    };
    await db.$transaction([
      db.featureFlag.upsert({ where: { key }, create: { key, ...by }, update: by }),
      db.auditLog.create({ data: audit }),
    ], SWITCH_TX_OPTIONS);
  }
  log.warn(
    { feature: key, enabled: input.enabled, adminId: admin.adminId ?? `dev:${admin.userId}` },
    "feature flag changed"
  );
  cache = null;
  const states = await readFeatureStates();
  return states.find((s) => s.key === key)!;
}

export interface AdminFeatureHistoryEntry {
  id: string;
  key: string;
  action: "FEATURE_PAUSED" | "FEATURE_RESUMED";
  reason: string | null;
  byAdminId: string | null;
  byAdminEmail: string | null;
  byUserId: string | null;
  backofficeRequestId: string | null;
  createdAt: string;
}

export interface AdminFeatureHistoryPage {
  items: AdminFeatureHistoryEntry[];
  nextCursor: string | null;
}

const FEATURE_HISTORY_ACTIONS = ["FEATURE_PAUSED", "FEATURE_RESUMED"] as const;

function encodeHistoryCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString("base64url");
}

function decodeHistoryCursor(cursor: string | undefined): { createdAt: Date; id: string } | null {
  if (!cursor) return null;
  try {
    const [iso, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    const createdAt = new Date(iso ?? "");
    if (!id || Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

/**
 * Admins (Backoffice Step 6.1): history of `FEATURE_PAUSED` / `FEATURE_RESUMED`
 * changes from `audit_logs`, newest first, optionally filtered by switch key.
 */
export async function listFeatureFlagHistory(
  caller: AdminCaller,
  opts: { key?: FeatureKey; limit?: number; cursor?: string } = {}
): Promise<AdminFeatureHistoryPage> {
  requireAdminPermission(caller, "features.read");
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const after = decodeHistoryCursor(opts.cursor);

  const rows = await db.auditLog.findMany({
    where: {
      action: { in: [...FEATURE_HISTORY_ACTIONS] },
      targetId: opts.key ? opts.key : { in: [...FEATURE_KEYS] },
      ...(after
        ? {
            OR: [
              { createdAt: { lt: after.createdAt } },
              { createdAt: after.createdAt, id: { lt: after.id } },
            ],
          }
        : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: {
      id: true,
      action: true,
      targetId: true,
      adminId: true,
      adminEmail: true,
      userId: true,
      metadata: true,
      createdAt: true,
    },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const items: AdminFeatureHistoryEntry[] = page.map((row) => {
    const meta =
      row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? (row.metadata as Record<string, unknown>)
        : null;
    return {
      id: row.id,
      key: row.targetId!,
      action: row.action as "FEATURE_PAUSED" | "FEATURE_RESUMED",
      reason: typeof meta?.reason === "string" ? meta.reason : null,
      byAdminId: row.adminId,
      byAdminEmail: row.adminEmail,
      byUserId: row.userId,
      backofficeRequestId:
        typeof meta?.backofficeRequestId === "string" ? meta.backofficeRequestId : null,
      createdAt: row.createdAt.toISOString(),
    };
  });

  return {
    items,
    nextCursor: hasMore ? encodeHistoryCursor(page[page.length - 1]!) : null,
  };
}

/** Tests: forget the cached runtime pauses. */
export function resetFeatureFlagCacheForTesting(): void {
  cache = null;
  inflight = null;
}

/** Tests: read runtime pauses from the database in this test file (off by default under Jest). */
export function enableRuntimePausesForTesting(on: boolean): void {
  runtimeReads = on;
  resetFeatureFlagCacheForTesting();
}
