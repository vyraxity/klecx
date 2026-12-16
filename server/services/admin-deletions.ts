import "server-only";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { restoreDeletedAccount } from "@/server/services/account-deletion";
import { nextAllowedAt, toDataExportDto } from "@/server/services/data-export";
import type { Prisma } from "@/server/db/generated/client";

/**
 * Backoffice Step 4.4 — deletions and data exports from the backoffice
 * (`ADMIN_CONSOLE.md` §18, §19). Ids, dates, sizes, counts and error codes
 * only: never an email, a file name, a link or what is inside an export.
 *
 * - `listDeletions()` / `adminRestoreAccount()` (`users.deletion`): the
 *   account deletions and a restore that does what the emailed link does.
 * - `listPurgedUsers()` (`users.read`): ids of accounts erased since a time,
 *   so the backoffice can delete its own notes about them.
 * - `listUserExports()` / `adminRerunExport()` / `adminAllowExtraExport()`
 *   (`exports.manage`).
 *
 * Erasing now stays `POST /users/:id/purge-deleted` (`users.erase`, `force`).
 */

const PAGE_SIZE = 50;
const PURGED_PAGE_SIZE = 500;

type DeletionStatus = "pending" | "purged" | "failed";

function deletionWhere(status?: DeletionStatus): Prisma.AccountDeletionWhereInput {
  if (status === "purged") return { purgedAt: { not: null } };
  if (status === "failed") return { purgedAt: null, lastErrorCode: { not: null } };
  if (status === "pending") return { purgedAt: null, lastErrorCode: null };
  return {};
}

/** Account deletions, newest request first, 50 per page (cursor = the row id). */
export async function listDeletions(caller: AdminCaller, query: { status?: DeletionStatus; cursor?: string }) {
  requireAdminPermission(caller, "users.deletion");
  const rows = await db.accountDeletion.findMany({
    where: deletionWhere(query.status),
    orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
    take: PAGE_SIZE + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      userId: true,
      requestedAt: true,
      purgeAfter: true,
      purgedAt: true,
      lastErrorCode: true,
      lastAttemptAt: true,
    },
  });
  const page = rows.slice(0, PAGE_SIZE);
  return {
    items: page.map((r) => ({
      userId: r.userId,
      status: (r.purgedAt ? "purged" : r.lastErrorCode ? "failed" : "pending") as DeletionStatus,
      requestedAt: r.requestedAt.toISOString(),
      purgeAfter: r.purgeAfter.toISOString(),
      purgedAt: r.purgedAt?.toISOString() ?? null,
      lastErrorCode: r.lastErrorCode,
      lastAttemptAt: r.lastAttemptAt?.toISOString() ?? null,
    })),
    nextCursor: rows.length > PAGE_SIZE ? page[page.length - 1]!.id : null,
  };
}

/**
 * Restores a deleted account like the emailed link (memberships, notes,
 * sign-in; not the subscription, transfers or invitations), emails the person
 * and writes `ADMIN_RESTORE_ACCOUNT` with the identity-check note. Refused
 * once the erase date has passed or an erase was attempted (409), and for an
 * account that isn't deleted (404).
 */
export async function adminRestoreAccount(
  caller: AdminCaller,
  userId: string,
  input: { identityCheck: string }
): Promise<{ restored: true }> {
  const admin = requireAdminPermission(caller, "users.deletion");
  const identityCheck = input.identityCheck.trim();
  if (identityCheck.length < 10) {
    throw new ApiError(400, "identity_check_required", "Describe how the person's identity was checked");
  }
  const deletion = await db.accountDeletion.findUnique({
    where: { userId },
    select: { purgeAfter: true, purgedAt: true, lastAttemptAt: true, user: { select: { deletedAt: true } } },
  });
  if (!deletion || !deletion.user.deletedAt) throw Errors.notFound("Account deletion");
  if (deletion.purgedAt) throw Errors.conflict("This account was already erased", "account_purged");
  if (deletion.lastAttemptAt) {
    throw Errors.conflict("An erase of this account was started; it can't be restored", "purge_started");
  }
  if (deletion.purgeAfter <= new Date()) {
    throw Errors.conflict("The account's restore period is over", "restore_window_over");
  }
  const restored = await restoreDeletedAccount(userId, {
    action: "ADMIN_RESTORE_ACCOUNT",
    data: adminAuditData(admin, "ADMIN_RESTORE_ACCOUNT", userId, { identityCheck }),
  });
  // Lost a race with the erase job or the person's own link.
  if (!restored) throw Errors.conflict("The account can no longer be restored", "restore_window_over");
  return { restored: true };
}

/** Ids of accounts erased at or after `since`, oldest first, 500 per page. */
export async function listPurgedUsers(caller: AdminCaller, query: { since: string; cursor?: string }) {
  requireAdminPermission(caller, "users.read");
  const since = new Date(query.since);
  if (Number.isNaN(since.getTime())) throw Errors.validation("since must be a date");
  const rows = await db.accountDeletion.findMany({
    where: { purgedAt: { gte: since } },
    orderBy: [{ purgedAt: "asc" }, { id: "asc" }],
    take: PURGED_PAGE_SIZE + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    select: { id: true, userId: true, purgedAt: true },
  });
  const page = rows.slice(0, PURGED_PAGE_SIZE);
  return {
    items: page.map((r) => ({ id: r.userId, purgedAt: r.purgedAt!.toISOString() })),
    nextCursor: rows.length > PURGED_PAGE_SIZE ? page[page.length - 1]!.id : null,
  };
}

function adminExportDto(row: Parameters<typeof toDataExportDto>[0] & { errorCode: string | null }, now: Date) {
  const dto = toDataExportDto(row, now);
  return {
    id: dto.id,
    status: dto.status,
    bytes: dto.bytes,
    filesIncluded: dto.filesIncluded,
    filesSkipped: dto.filesSkipped,
    // A build cut off before it finished has no stored code.
    errorCode: row.errorCode ?? (dto.status === "FAILED" ? "build_stale" : null),
    createdAt: dto.createdAt,
    finishedAt: dto.finishedAt,
    expiresAt: dto.expiresAt,
  };
}

const EXPORT_SELECT = {
  id: true,
  status: true,
  createdAt: true,
  finishedAt: true,
  expiresAt: true,
  bytes: true,
  filesIncluded: true,
  filesSkipped: true,
  errorCode: true,
} as const;

/** The person's last 20 data exports, when the next can be requested, and whether one extra is allowed. */
export async function listUserExports(caller: AdminCaller, userId: string, now: Date = new Date()) {
  requireAdminPermission(caller, "exports.manage");
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!user) throw Errors.notFound("User");
  const [rows, next, allowance] = await Promise.all([
    db.dataExport.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 20, select: EXPORT_SELECT }),
    nextAllowedAt(userId, now),
    db.dataExportAllowance.findUnique({ where: { userId }, select: { userId: true } }),
  ]);
  return {
    exports: rows.map((r) => adminExportDto(r, now)),
    nextAllowedAt: next && next > now ? next.toISOString() : null,
    extraAllowed: Boolean(allowance),
  };
}

/**
 * Builds a failed export again, as a new export of the same person (the failed
 * row stays as history). Only a failed one (or one cut off); never for a
 * deleted account. The caller starts the build in the background with the
 * returned id. Audited `ADMIN_RERUN_EXPORT`.
 */
export async function adminRerunExport(caller: AdminCaller, exportId: string, now: Date = new Date()) {
  const admin = requireAdminPermission(caller, "exports.manage");
  const row = await db.dataExport.findUnique({
    where: { id: exportId },
    select: { ...EXPORT_SELECT, userId: true, user: { select: { deletedAt: true } } },
  });
  if (!row) throw Errors.notFound("Export");
  if (row.user.deletedAt) throw Errors.conflict("The account is deleted", "account_deleted");
  if (toDataExportDto(row, now).status !== "FAILED") {
    throw Errors.conflict("Only a failed export can be run again", "export_not_failed");
  }
  const created = await db.dataExport.create({ data: { userId: row.userId }, select: EXPORT_SELECT });
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_RERUN_EXPORT", row.userId, { exportId: row.id, newExportId: created.id }),
  });
  return { userId: row.userId, export: adminExportDto(created, now) };
}

/** Lets the person's next export request skip the 24-hour limit once. Audited `ADMIN_ALLOW_EXTRA_EXPORT`. */
export async function adminAllowExtraExport(caller: AdminCaller, userId: string): Promise<{ extraAllowed: true }> {
  const admin = requireAdminPermission(caller, "exports.manage");
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, deletedAt: true } });
  if (!user) throw Errors.notFound("User");
  if (user.deletedAt) throw Errors.conflict("The account is deleted", "account_deleted");
  await db.$transaction([
    db.dataExportAllowance.upsert({
      where: { userId },
      create: { userId, adminId: admin.adminId },
      update: { grantedAt: new Date(), adminId: admin.adminId },
    }),
    db.auditLog.create({ data: adminAuditData(admin, "ADMIN_ALLOW_EXTRA_EXPORT", userId) }),
  ]);
  return { extraAllowed: true };
}
