import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { adminAuditData, markAdminWriteUnchanged, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { ALERT_STALE_MS, alertHasCleared, runAlertChecks } from "@/server/monitoring/alerts";
import type { Prisma } from "@/server/db/generated/client";

/**
 * Backoffice Step 6.3 — the alerts inbox (`ADMIN_CONSOLE.md` §21).
 *
 * States, computed from the row at read time:
 * - **snoozed**: `snoozed_until` is in the future (not emailed until then);
 * - **acknowledged**: still firing, and someone acknowledged this incident;
 * - **open**: still firing, not acknowledged;
 * - **cleared**: a run of the checks no longer found it, or it wasn't seen
 *   for `ALERT_STALE_MS` (the checks stopped running).
 *
 * Acknowledging stops the emails for this incident (`runAlertChecks()`); the
 * acknowledgement ends when the alert clears and fires again. Snoozing stops the emails for up to 72 hours, whatever
 * happens meanwhile.
 */

export const ADMIN_ALERTS_PAGE = 50;
export const MAX_SNOOZE_HOURS = 72;

export type AdminAlertState = "open" | "acknowledged" | "snoozed" | "cleared";

const alertSelect = {
  id: true,
  key: true,
  severity: true,
  summary: true,
  details: true,
  firstSeenAt: true,
  lastSeenAt: true,
  lastSentAt: true,
  occurrences: true,
  clearedAt: true,
  acknowledgedAt: true,
  acknowledgedByAdminId: true,
  ackNote: true,
  snoozedUntil: true,
  snoozedByAdminId: true,
  snoozeReason: true,
} satisfies Prisma.MonitoringAlertSelect;

type AlertRow = Prisma.MonitoringAlertGetPayload<{ select: typeof alertSelect }>;

export function alertState(
  row: Pick<AlertRow, "clearedAt" | "acknowledgedAt" | "snoozedUntil" | "lastSeenAt">,
  now: Date
): AdminAlertState {
  if (row.snoozedUntil && row.snoozedUntil > now) return "snoozed";
  if (alertHasCleared(row, now)) return "cleared";
  return row.acknowledgedAt ? "acknowledged" : "open";
}

function stateWhere(state: AdminAlertState, now: Date): Prisma.MonitoringAlertWhereInput {
  if (state === "snoozed") return { snoozedUntil: { gt: now } };
  const notSnoozed: Prisma.MonitoringAlertWhereInput = { OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] };
  const staleBefore = new Date(now.getTime() - ALERT_STALE_MS);
  if (state === "cleared") {
    return { AND: [notSnoozed, { OR: [{ clearedAt: { not: null } }, { lastSeenAt: { lte: staleBefore } }] }] };
  }
  return {
    AND: [
      notSnoozed,
      { clearedAt: null, lastSeenAt: { gt: staleBefore } },
      { acknowledgedAt: state === "acknowledged" ? { not: null } : null },
    ],
  };
}

/** Only flat string/number values leave Klecx (ids, counts, amounts: `evaluateAlerts()` writes nothing else). */
function alertValues(details: unknown): Record<string, string | number> {
  const raw = details && typeof details === "object" ? (details as { values?: unknown }).values : undefined;
  const out: Record<string, string | number> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
    }
  }
  return out;
}

function alertView(row: AlertRow, now: Date) {
  return {
    id: row.id,
    key: row.key,
    kind: row.summary,
    severity: row.severity,
    values: alertValues(row.details),
    state: alertState(row, now),
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    lastSentAt: row.lastSentAt?.toISOString() ?? null,
    occurrences: row.occurrences,
    clearedAt: (row.clearedAt ?? (alertHasCleared(row, now) ? row.lastSeenAt : null))?.toISOString() ?? null,
    acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
    acknowledgedByAdminId: row.acknowledgedByAdminId,
    ackNote: row.ackNote,
    snoozedUntil: row.snoozedUntil?.toISOString() ?? null,
    snoozedByAdminId: row.snoozedByAdminId,
    snoozeReason: row.snoozeReason,
  };
}

/** `GET /api/v1/admin/alerts?state&cursor&limit` (`alerts.read`). Last seen first. */
export async function listAdminAlerts(
  caller: AdminCaller,
  query: { state?: AdminAlertState; cursor?: string; limit?: number } = {},
  now: Date = new Date()
) {
  requireAdminPermission(caller, "alerts.read");
  const state = query.state ?? "open";
  const take = Math.min(Math.max(query.limit ?? ADMIN_ALERTS_PAGE, 1), 200);
  const where = stateWhere(state, now);
  if (query.cursor) {
    const at = await db.monitoringAlert.findFirst({ where: { AND: [{ id: query.cursor }, where] }, select: { id: true } });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
  }
  const [rows, open, acknowledged, snoozed, cleared] = await Promise.all([
    db.monitoringAlert.findMany({
      where,
      orderBy: [{ lastSeenAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: alertSelect,
    }),
    db.monitoringAlert.count({ where: stateWhere("open", now) }),
    db.monitoringAlert.count({ where: stateWhere("acknowledged", now) }),
    db.monitoringAlert.count({ where: stateWhere("snoozed", now) }),
    db.monitoringAlert.count({ where: stateWhere("cleared", now) }),
  ]);
  const page = rows.slice(0, take);
  return {
    items: page.map((r) => alertView(r, now)),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    counts: { open, acknowledged, snoozed, cleared },
  };
}

/**
 * `POST /api/v1/admin/alerts/:id/acknowledge { note }` (`alerts.manage`).
 * Refused once the alert has cleared (409 `alert_cleared`); acknowledging an
 * acknowledged incident again changes nothing (`changed: false`).
 */
export async function acknowledgeAlert(caller: AdminCaller, alertId: string, input: { note: string }, now: Date = new Date()) {
  const admin = requireAdminPermission(caller, "alerts.manage");
  return db.$transaction(async (tx) => {
    const row = await tx.monitoringAlert.findUnique({ where: { id: alertId }, select: alertSelect });
    if (!row) throw Errors.notFound("Alert");
    if (alertHasCleared(row, now)) throw Errors.conflict("This alert has stopped firing", "alert_cleared");
    if (row.acknowledgedAt) {
      markAdminWriteUnchanged(admin);
      return { alert: alertView(row, now), changed: false };
    }
    // Conditional: a run of the checks that started a new incident meanwhile wins.
    const res = await tx.monitoringAlert.updateMany({
      where: { id: alertId, clearedAt: null, acknowledgedAt: null, firstSeenAt: row.firstSeenAt },
      data: { acknowledgedAt: now, acknowledgedByAdminId: admin.adminId, ackNote: input.note.trim() },
    });
    if (res.count !== 1) throw Errors.conflict("This alert changed meanwhile; reload it", "alert_changed");
    await tx.auditLog.create({
      data: adminAuditData(admin, "ADMIN_ACKNOWLEDGE_ALERT", null, { alertId, alertKey: row.key, note: input.note.trim() }),
    });
    const updated = await tx.monitoringAlert.findUniqueOrThrow({ where: { id: alertId }, select: alertSelect });
    return { alert: alertView(updated, now), changed: true };
  });
}

/**
 * `POST /api/v1/admin/alerts/:id/snooze { hours ≤ 72, reason }` (`alerts.manage`).
 * The alert's key isn't emailed until `now + hours` (replaces an earlier snooze).
 * A cleared alert can be snoozed too (one that keeps coming back).
 */
export async function snoozeAlert(
  caller: AdminCaller,
  alertId: string,
  input: { hours: number; reason: string },
  now: Date = new Date()
) {
  const admin = requireAdminPermission(caller, "alerts.manage");
  if (!Number.isInteger(input.hours) || input.hours < 1 || input.hours > MAX_SNOOZE_HOURS) {
    throw Errors.badRequest(`Snooze for 1 to ${MAX_SNOOZE_HOURS} hours`, "invalid_hours");
  }
  const until = new Date(now.getTime() + input.hours * 60 * 60_000);
  return db.$transaction(async (tx) => {
    const row = await tx.monitoringAlert.findUnique({ where: { id: alertId }, select: { id: true, key: true } });
    if (!row) throw Errors.notFound("Alert");
    const updated = await tx.monitoringAlert.update({
      where: { id: alertId },
      data: { snoozedUntil: until, snoozedByAdminId: admin.adminId, snoozeReason: input.reason.trim() },
      select: alertSelect,
    });
    await tx.auditLog.create({
      data: adminAuditData(admin, "ADMIN_SNOOZE_ALERT", null, {
        alertId,
        alertKey: row.key,
        hours: input.hours,
        snoozedUntil: until.toISOString(),
        reason: input.reason.trim(),
      }),
    });
    return { alert: alertView(updated, now) };
  });
}

/** `POST /api/v1/admin/alerts/run` (`alerts.manage`): the checks now, audited. */
export async function runAlertChecksAsAdmin(caller: AdminCaller) {
  const admin = requireAdminPermission(caller, "alerts.manage");
  const result = await runAlertChecks();
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_RUN_ALERT_CHECKS", null, {
      firing: result.firing.length,
      emailed: result.emailed.length,
    }),
  });
  return result;
}

/**
 * `POST /api/v1/admin/monitoring/test-error` (`alerts.manage`): audited, then
 * throws on purpose so the 500 reaches Sentry and the logs with its request id.
 */
export async function throwTestError(caller: AdminCaller): Promise<never> {
  const admin = requireAdminPermission(caller, "alerts.manage");
  await db.auditLog.create({ data: adminAuditData(admin, "ADMIN_MONITORING_TEST_ERROR", null) });
  throw new Error("Monitoring test error (admin drill)");
}
