import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { getEntitlements } from "@/server/billing/entitlements";
import {
  countPlanLimitSuspendedCollaborators,
  extendGrace,
  getOwnerCollaborators,
  restoreWithinLimit,
} from "@/server/services/member-limits";
import { maskEmailForAdmin } from "@/server/services/admin-users";
import type { Prisma } from "@/server/db/generated/client";

/**
 * Backoffice Step 4.6 — collaborator-limit grace periods (`ADMIN_CONSOLE.md` §8).
 *
 * - `listMemberLimitGraces()` (`users.read`): owners with an active or enforced
 *   collaborator-limit grace period, their effective plan, current collaborator
 *   count vs limit, grace end date and plan-limit suspended member count.
 *   Email/name gated by `users.pii`.
 * - `adminExtendMemberLimitGrace()` (`collaborators.manage`): extends an active
 *   grace period by 1–30 days via `extendGrace()`, audited
 *   `ADMIN_EXTEND_MEMBER_LIMIT_GRACE`.
 * - `adminRestoreMemberLimit()` (`collaborators.manage`): restores plan-limit
 *   suspended members within the owner's current plan limit via
 *   `restoreWithinLimit()` and clears the grace record, audited
 *   `ADMIN_RESTORE_MEMBER_LIMIT`.
 */

const PAGE_SIZE = 50;
const REASON_MIN = 3;
const REASON_MAX = 500;

export type MemberLimitGraceState = "active" | "enforced";

function resolveReason(bodyReason: string | undefined, adminReason: string | undefined): string {
  const reason = (bodyReason ?? adminReason ?? "").trim();
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    throw Errors.validation(`Reason must be between ${REASON_MIN} and ${REASON_MAX} characters`);
  }
  return reason;
}

function graceWhere(state?: MemberLimitGraceState): Prisma.MemberLimitGraceWhereInput {
  if (state === "active") return { enforcedAt: null };
  if (state === "enforced") return { enforcedAt: { not: null } };
  return {};
}

/**
 * Lists collaborator-limit grace periods. Active graces are ordered by soonest
 * `graceEndsAt` first; enforced graces by most recently enforced first.
 */
export async function listMemberLimitGraces(
  caller: AdminCaller,
  query: { state?: MemberLimitGraceState; cursor?: string; limit?: number } = {}
) {
  const admin = requireAdminPermission(caller, "users.read");
  const pii = admin.perms.has("users.pii");
  const take = Math.min(Math.max(query.limit ?? PAGE_SIZE, 1), 100);

  const orderBy: Prisma.MemberLimitGraceOrderByWithRelationInput[] =
    query.state === "enforced"
      ? [{ enforcedAt: "desc" }, { id: "desc" }]
      : [{ graceEndsAt: "asc" }, { id: "asc" }];

  const [rows, activeCount, enforcedCount] = await Promise.all([
    db.memberLimitGrace.findMany({
      where: graceWhere(query.state),
      orderBy,
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        ownerId: true,
        limit: true,
        graceEndsAt: true,
        enforcedAt: true,
        createdAt: true,
        owner: { select: { id: true, name: true, email: true } },
      },
    }),
    db.memberLimitGrace.count({ where: { enforcedAt: null } }),
    db.memberLimitGrace.count({ where: { enforcedAt: { not: null } } }),
  ]);

  const page = rows.slice(0, take);
  const items = await Promise.all(
    page.map(async (row) => {
      const [entitlements, collaborators, suspendedMembersCount] = await Promise.all([
        getEntitlements(row.ownerId),
        getOwnerCollaborators(row.ownerId),
        countPlanLimitSuspendedCollaborators(row.ownerId),
      ]);
      return {
        id: row.id,
        ownerId: row.ownerId,
        ownerName: pii ? row.owner.name : null,
        ownerEmail: pii ? row.owner.email : maskEmailForAdmin(row.owner.email),
        ownerEmailMasked: !pii,
        plan: entitlements.plan,
        collaborators: collaborators.keys.size,
        limit: row.limit,
        currentLimit: entitlements.limits.members,
        suspendedMembersCount,
        state: (row.enforcedAt ? "enforced" : "active") as MemberLimitGraceState,
        graceEndsAt: row.graceEndsAt.toISOString(),
        enforcedAt: row.enforcedAt ? row.enforcedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
      };
    })
  );

  return {
    items,
    counts: { active: activeCount, enforced: enforcedCount },
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    hasPii: pii,
  };
}

/**
 * Extends an owner's active collaborator-limit grace period by 1–30 days.
 * Audited `ADMIN_EXTEND_MEMBER_LIMIT_GRACE`.
 */
export async function adminExtendMemberLimitGrace(
  caller: AdminCaller,
  ownerId: string,
  input: { days: number; reason?: string }
) {
  const admin = requireAdminPermission(caller, "collaborators.manage");
  const reason = resolveReason(input.reason, admin.reason);

  const user = await db.user.findUnique({ where: { id: ownerId }, select: { id: true, deletedAt: true } });
  if (!user) throw Errors.notFound("User");
  if (user.deletedAt) throw Errors.conflict("This account is deleted", "account_deleted");

  // A retried request (same Idempotency-Key) answers what the first one did
  // instead of adding the days twice.
  if (admin.idempotencyKey) {
    const earlier = await db.auditLog.findFirst({
      where: {
        action: "ADMIN_EXTEND_MEMBER_LIMIT_GRACE",
        targetId: ownerId,
        metadata: { path: ["idempotencyKey"], equals: admin.idempotencyKey },
      },
      select: { metadata: true },
    });
    const meta = earlier?.metadata as Record<string, unknown> | null | undefined;
    if (meta) {
      const limit = typeof meta.limit === "number" ? meta.limit : null;
      if (limit !== null) {
        return {
          ownerId,
          limit,
          previousGraceEndsAt: String(meta.previousGraceEndsAt),
          graceEndsAt: String(meta.graceEndsAt),
          daysAdded: Number(meta.days),
        };
      }
    }
  }

  const result = await extendGrace(ownerId, input.days);

  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_EXTEND_MEMBER_LIMIT_GRACE", ownerId, {
      days: result.daysAdded,
      limit: result.limit,
      previousGraceEndsAt: result.previousGraceEndsAt.toISOString(),
      graceEndsAt: result.graceEndsAt.toISOString(),
      reason,
    }),
  });

  return {
    ownerId: result.ownerId,
    limit: result.limit,
    previousGraceEndsAt: result.previousGraceEndsAt.toISOString(),
    graceEndsAt: result.graceEndsAt.toISOString(),
    daysAdded: result.daysAdded,
  };
}

/**
 * Restores plan-limit suspended collaborators within the owner's current plan
 * limit (reusing `restoreWithinLimit()`) and clears the grace record.
 * Audited `ADMIN_RESTORE_MEMBER_LIMIT`.
 */
export async function adminRestoreMemberLimit(
  caller: AdminCaller,
  ownerId: string,
  input?: { reason?: string }
) {
  const admin = requireAdminPermission(caller, "collaborators.manage");
  const reason = resolveReason(input?.reason, admin.reason);

  const user = await db.user.findUnique({ where: { id: ownerId }, select: { id: true, deletedAt: true } });
  if (!user) throw Errors.notFound("User");
  if (user.deletedAt) throw Errors.conflict("This account is deleted", "account_deleted");

  const [grace, suspendedCount] = await Promise.all([
    db.memberLimitGrace.findUnique({ where: { ownerId }, select: { id: true, enforcedAt: true } }),
    countPlanLimitSuspendedCollaborators(ownerId),
  ]);
  if (!grace && suspendedCount === 0) {
    throw Errors.notFound("Collaborator-limit grace period");
  }
  // `restoreWithinLimit()` deletes the grace row. While a grace is still
  // running and the owner is still over their limit, that would cancel it:
  // nobody would ever be suspended. Extend it instead.
  if (grace && grace.enforcedAt === null) {
    const [entitlements, collaborators] = await Promise.all([
      getEntitlements(ownerId),
      getOwnerCollaborators(ownerId),
    ]);
    if (collaborators.keys.size > entitlements.limits.members) {
      throw Errors.conflict(
        "The grace period is still running and the owner is still over their limit; extend it instead",
        "grace_active"
      );
    }
  }

  const { restoredCount } = await restoreWithinLimit(ownerId);

  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_RESTORE_MEMBER_LIMIT", ownerId, {
      restoredCount,
      reason,
    }),
  });

  return { ownerId, restoredCount };
}
