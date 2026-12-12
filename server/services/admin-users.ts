import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { getEntitlements } from "@/server/billing/entitlements";
import { getOwnerCollaborators } from "@/server/services/member-limits";
import type { Prisma } from "@/server/db/generated/client";

/**
 * Backoffice Step 4.1 — find a person and read their account page.
 *
 * Read-only: nothing here changes the account (no lazy credit grant, no
 * expiry). Personal details (name, email, username, sign-in providers) only
 * with `users.pii`; without it the email is masked (`j•••@g•••.com`) and the
 * rest is null. Never content, workspace or project titles (guide A4).
 */

export const SEARCH_LIMIT = 20;
export const EMAIL_PREFIX_MIN = 3;
export const RECENT_AUDIT = 10;
export const AUDIT_PAGE = 50;
export const SIGN_IN_IPS_LIMIT = 50;

/** `jane@gmail.com` → `j•••@g•••.com` (guide A3's masked form). */
export function maskEmailForAdmin(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return "•••";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  const tld = dot > 0 ? domain.slice(dot) : "";
  return `${local[0]}•••@${domain[0]}•••${tld}`;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ── Audit rows ─────────────────────────────────────────────────────────────

/** An id-like value: letters, digits and `_ - : .` (never an email, never free text). */
const ID_VALUE = /^[A-Za-z0-9_\-:.]{1,128}$/;

type AuditRow = {
  id: string;
  createdAt: Date;
  action: string;
  actorType: "USER" | "ADMIN" | "SYSTEM";
  userId: string | null;
  adminId: string | null;
  adminEmail: string | null;
  targetId: string | null;
  metadata: Prisma.JsonValue;
};

/** Ids and, for admin actions, the reason: nothing else of the metadata leaves Klecx. */
export function toAuditEntry(row: AuditRow) {
  const meta =
    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : {};
  const ids: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (/Id$/.test(k) && typeof v === "string" && ID_VALUE.test(v)) ids[k] = v;
  }
  const reason =
    row.actorType === "ADMIN" && typeof meta.reason === "string" ? meta.reason.slice(0, 500) : null;
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    action: row.action,
    actorType: row.actorType,
    actorUserId: row.actorType === "USER" ? row.userId : null,
    adminId: row.adminId,
    adminEmail: row.adminEmail,
    targetId: row.targetId,
    reason,
    ids,
  };
}

const auditSelect = {
  id: true,
  createdAt: true,
  action: true,
  actorType: true,
  userId: true,
  adminId: true,
  adminEmail: true,
  targetId: true,
  metadata: true,
} as const;

/** Rows the person wrote, and rows about them (`target_id`). */
const auditWhere = (userId: string): Prisma.AuditLogWhereInput => ({
  OR: [{ userId }, { targetId: userId }],
});

// ── Search ─────────────────────────────────────────────────────────────────

type MatchedBy = "id" | "email" | "username" | "customer_id" | "subscription_id" | "email_prefix";

const searchSelect = {
  id: true,
  email: true,
  username: true,
  createdAt: true,
  deletedAt: true,
  suspendedAt: true,
  creditAccount: { select: { frozenAt: true } },
  subscription: { select: { status: true, providerCustomerId: true, providerSubscriptionId: true } },
} as const;

/**
 * By exact user id, email, username (with or without `@`), Creem customer id
 * or subscription id; with `users.pii` also by email prefix (≥ 3 characters).
 * Exact matches come first; at most 20 results.
 */
export async function searchUsers(caller: AdminCaller, rawQ: string | undefined) {
  const admin = requireAdminPermission(caller, "users.read");
  const pii = admin.perms.has("users.pii");
  const q = (rawQ ?? "").trim();
  if (!q) return { items: [], truncated: false };

  const handle = q.replace(/^@/, "").toLowerCase();
  const exact = await db.user.findMany({
    where: {
      OR: [
        { id: q },
        { email: { equals: q, mode: "insensitive" } },
        { username: handle },
        { subscription: { providerCustomerId: q } },
        { subscription: { providerSubscriptionId: q } },
      ],
    },
    select: searchSelect,
    orderBy: { createdAt: "desc" },
    take: SEARCH_LIMIT,
  });

  type Row = (typeof exact)[number];
  const found: { row: Row; matchedBy: MatchedBy }[] = exact.map((row) => ({
    row,
    matchedBy:
      row.id === q
        ? "id"
        : row.email.toLowerCase() === q.toLowerCase()
          ? "email"
          : row.username === handle
            ? "username"
            : row.subscription?.providerCustomerId === q
              ? "customer_id"
              : "subscription_id",
  }));

  let truncated = false;
  if (pii && q.length >= EMAIL_PREFIX_MIN && found.length < SEARCH_LIMIT) {
    const seen = new Set(found.map((f) => f.row.id));
    const prefix = await db.user.findMany({
      where: {
        email: { startsWith: q, mode: "insensitive" },
        id: { notIn: [...seen] },
      },
      select: searchSelect,
      orderBy: { createdAt: "desc" },
      take: SEARCH_LIMIT - found.length + 1,
    });
    truncated = prefix.length > SEARCH_LIMIT - found.length;
    for (const row of prefix.slice(0, SEARCH_LIMIT - found.length)) {
      found.push({ row, matchedBy: "email_prefix" });
    }
  }

  const items = await Promise.all(
    found.map(async ({ row, matchedBy }) => {
      const { plan } = await getEntitlements(row.id);
      return {
        id: row.id,
        email: pii ? row.email : maskEmailForAdmin(row.email),
        emailMasked: !pii,
        username: pii ? row.username : null,
        plan,
        status: {
          deleted: row.deletedAt !== null,
          suspended: row.suspendedAt !== null,
          creditsFrozen: row.creditAccount?.frozenAt != null,
          disputed: row.subscription?.status === "DISPUTED",
        },
        createdAt: row.createdAt.toISOString(),
        matchedBy,
      };
    })
  );
  return { items, truncated };
}

// ── The account page ─────────────────────────────────────────────────────────

export async function getAdminUser(caller: AdminCaller, userId: string) {
  const admin = requireAdminPermission(caller, "users.read");
  const pii = admin.perms.has("users.pii");
  const now = new Date();

  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      username: true,
      emailVerified: true,
      role: true,
      createdAt: true,
      deletedAt: true,
      suspendedAt: true,
      suspendedReason: true,
      twoFactorEnabled: true,
      usernameChangeCount: true,
      twoFactor: { select: { lockedUntil: true } },
      accounts: { select: { providerId: true } },
      creditAccount: {
        select: {
          planBalance: true,
          topupBalance: true,
          allowancePlan: true,
          allowanceKey: true,
          frozenAt: true,
          frozenReason: true,
        },
      },
      subscription: {
        select: {
          plan: true,
          interval: true,
          status: true,
          currentPeriodStart: true,
          currentPeriodEnd: true,
          cancelAtPeriodEnd: true,
          providerCustomerId: true,
          providerSubscriptionId: true,
          lastEventAt: true,
        },
      },
      accountDeletion: { select: { requestedAt: true, purgeAfter: true, purgedAt: true } },
      memberLimitGrace: { select: { limit: true, graceEndsAt: true, enforcedAt: true } },
    },
  });
  if (!user) throw Errors.notFound("User");

  const [
    entitlements,
    lastSession,
    activeSessions,
    ownedWorkspaces,
    ownedProjects,
    workspaceMemberships,
    projectMemberships,
    collaborators,
    supportTickets,
    dataExports,
    recent,
  ] = await Promise.all([
    getEntitlements(userId),
    db.session.findFirst({ where: { userId }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
    db.session.count({ where: { userId, expiresAt: { gt: now } } }),
    db.workspace.count({ where: { ownerId: userId, deletedAt: null } }),
    db.project.count({ where: { ownerId: userId, deletedAt: null } }),
    db.workspaceMember.count({ where: { userId, workspace: { ownerId: { not: userId }, deletedAt: null } } }),
    db.projectMember.count({ where: { userId, project: { ownerId: { not: userId }, deletedAt: null } } }),
    getOwnerCollaborators(userId),
    db.supportTicket.count({ where: { userId } }),
    db.dataExport.count({ where: { userId } }),
    db.auditLog.findMany({
      where: auditWhere(userId),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: RECENT_AUDIT,
      select: auditSelect,
    }),
  ]);

  const sub = user.subscription;
  const lockedUntil = user.twoFactor?.lockedUntil;
  const grace = user.memberLimitGrace;
  return {
    id: user.id,
    createdAt: user.createdAt.toISOString(),
    pii,
    profile: {
      name: pii ? user.name : null,
      email: pii ? user.email : maskEmailForAdmin(user.email),
      emailMasked: !pii,
      username: pii ? user.username : null,
    },
    account: {
      emailVerified: user.emailVerified,
      role: user.role,
      lastSignInAt: iso(lastSession?.createdAt),
      activeSessions,
    },
    state: {
      deletedAt: iso(user.deletedAt),
      deletion: user.accountDeletion
        ? {
            requestedAt: user.accountDeletion.requestedAt.toISOString(),
            purgeAfter: user.accountDeletion.purgeAfter.toISOString(),
            purgedAt: iso(user.accountDeletion.purgedAt),
          }
        : null,
      suspendedAt: iso(user.suspendedAt),
      suspendedReason: user.suspendedReason,
      creditsFrozenAt: iso(user.creditAccount?.frozenAt),
      creditsFrozenReason: user.creditAccount?.frozenReason ?? null,
      twoFactorEnabled: user.twoFactorEnabled,
      twoFactorLockedUntil: lockedUntil && lockedUntil > now ? lockedUntil.toISOString() : null,
      usernameChangeCount: user.usernameChangeCount,
    },
    signInMethods: pii ? [...new Set(user.accounts.map((a) => a.providerId))].sort() : null,
    subscription: sub
      ? {
          plan: sub.plan,
          interval: sub.interval,
          status: sub.status,
          currentPeriodStart: iso(sub.currentPeriodStart),
          currentPeriodEnd: iso(sub.currentPeriodEnd),
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          providerCustomerId: sub.providerCustomerId,
          providerSubscriptionId: sub.providerSubscriptionId,
          lastEventAt: iso(sub.lastEventAt),
        }
      : null,
    effectivePlan: entitlements.plan,
    generationBlocked: entitlements.generationBlocked,
    credits: user.creditAccount
      ? {
          planBalance: user.creditAccount.planBalance,
          topupBalance: user.creditAccount.topupBalance,
          total: user.creditAccount.planBalance + user.creditAccount.topupBalance,
          allowancePlan: user.creditAccount.allowancePlan,
          allowanceKey: user.creditAccount.allowanceKey,
        }
      : null,
    counts: {
      ownedWorkspaces,
      ownedProjects,
      workspaceMemberships,
      projectMemberships,
      collaborators: collaborators.keys.size,
      collaboratorLimit: entitlements.limits.members,
      supportTickets,
      dataExports,
    },
    collaboratorGrace: grace
      ? {
          limit: grace.limit,
          graceEndsAt: grace.graceEndsAt.toISOString(),
          enforcedAt: iso(grace.enforcedAt),
          active: grace.graceEndsAt > now && grace.enforcedAt === null,
        }
      : null,
    recentAudit: recent.map(toAuditEntry),
  };
}

// ── Full history ───────────────────────────────────────────────────────────

/** The person's `audit_logs` history, newest first; `cursor` = the last id of the previous page. */
export async function listUserAudit(
  caller: AdminCaller,
  userId: string,
  opts: { cursor?: string; limit?: number } = {}
) {
  requireAdminPermission(caller, "users.read");
  const exists = await db.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!exists) throw Errors.notFound("User");
  const take = Math.min(Math.max(opts.limit ?? AUDIT_PAGE, 1), 100);

  let where = auditWhere(userId);
  if (opts.cursor) {
    const at = await db.auditLog.findFirst({
      where: { id: opts.cursor, ...auditWhere(userId) },
      select: { id: true, createdAt: true },
    });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
    where = {
      AND: [
        where,
        {
          OR: [
            { createdAt: { lt: at.createdAt } },
            { createdAt: at.createdAt, id: { lt: at.id } },
          ],
        },
      ],
    };
  }
  const rows = await db.auditLog.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    select: auditSelect,
  });
  const page = rows.slice(0, take);
  return {
    items: page.map(toAuditEntry),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
  };
}

// ── Sign-in IPs (four eyes) ──────────────────────────────────────────────────

/**
 * The person's sessions with IP address and browser, newest first (50). Needs
 * `users.ip.request` **and** an approved reveal for this exact person, signed
 * by the backoffice into the token (`ipSubject`, `approvalId`; guide A3).
 * Written to `audit_logs` as `ADMIN_VIEWED_IPS` with the approval id.
 */
export async function listSignInIps(caller: AdminCaller, userId: string) {
  const admin = requireAdminPermission(caller, "users.ip.request");
  if (!admin.ipReveal || admin.ipReveal.subject !== userId) {
    throw Errors.forbidden("An approved IP reveal for this person is required", "ip_reveal_not_approved");
  }
  const exists = await db.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!exists) throw Errors.notFound("User");
  const now = new Date();
  const sessions = await db.session.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: SIGN_IN_IPS_LIMIT,
    select: {
      ipAddress: true,
      userAgent: true,
      deviceLabel: true,
      country: true,
      client: true,
      createdAt: true,
      updatedAt: true,
      expiresAt: true,
    },
  });
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_VIEWED_IPS", userId, {
      approvalId: admin.ipReveal.approvalId,
      sessions: sessions.length,
    }),
  });
  return {
    approvalId: admin.ipReveal.approvalId,
    items: sessions.map((s) => ({
      ipAddress: s.ipAddress,
      userAgent: s.userAgent ? s.userAgent.slice(0, 300) : null,
      deviceLabel: s.deviceLabel,
      country: s.country,
      client: s.client,
      createdAt: s.createdAt.toISOString(),
      lastActiveAt: s.updatedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      active: s.expiresAt > now,
    })),
  };
}
