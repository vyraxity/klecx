import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { maskEmailForAdmin } from "@/server/services/admin-users";
import { MAX_METRICS_DAYS } from "@/server/services/metrics";
import type { LimitKind } from "@/server/monitoring/limit-hits";
import type { Prisma } from "@/server/db/generated/client";

/**
 * Backoffice Step 6.2 — per-person plan-limit hits (`GET /api/v1/admin/limit-hits`,
 * `ADMIN_CONSOLE.md` §21).
 *
 * Reads `usage_limit_hits` over `[from, to)` (UTC, `to` excluded, ≤ 92 days —
 * matching `GET /api/v1/admin/metrics`), optionally filtered by `userId` and/or
 * `kind`. Returns paginated daily rows (`items`), top 20 accounts by total hits
 * in the filtered range (`topAccounts`), and aggregate `totals`. Person name
 * and email are gated by `users.pii` (masked with `maskEmailForAdmin()` when
 * absent).
 */

const PAGE_SIZE = 50;
const TOP_ACCOUNTS_LIMIT = 20;

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export async function listAdminLimitHits(
  caller: AdminCaller,
  query: {
    from?: Date;
    to?: Date;
    userId?: string;
    kind?: LimitKind;
    cursor?: string;
    limit?: number;
  } = {}
) {
  const admin = requireAdminPermission(caller, "metrics.read");
  const pii = admin.perms.has("users.pii");
  const take = Math.min(Math.max(query.limit ?? PAGE_SIZE, 1), 100);

  const to = query.to ?? new Date();
  const from =
    query.from ??
    new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate() - 7));
  if (!(from < to)) throw Errors.badRequest("`from` must be before `to`", "invalid_range");
  if (to.getTime() - from.getTime() > MAX_METRICS_DAYS * 86_400_000) {
    throw Errors.badRequest(`At most ${MAX_METRICS_DAYS} days`, "range_too_long");
  }

  const where: Prisma.UsageLimitHitWhereInput = {
    day: { gte: from, lt: to },
    ...(query.userId ? { userId: query.userId } : {}),
    ...(query.kind ? { kind: query.kind } : {}),
  };

  if (query.cursor) {
    const at = await db.usageLimitHit.findFirst({
      where: { id: query.cursor, ...where },
      select: { id: true },
    });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
  }

  const [rows, allMatching] = await Promise.all([
    db.usageLimitHit.findMany({
      where,
      orderBy: [{ day: "desc" }, { lastAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        userId: true,
        kind: true,
        day: true,
        count: true,
        firstAt: true,
        lastAt: true,
      },
    }),
    db.usageLimitHit.findMany({
      where,
      select: {
        userId: true,
        kind: true,
        day: true,
        count: true,
        lastAt: true,
      },
    }),
  ]);

  const page = rows.slice(0, take);

  let totalHits = 0;
  const byUser = new Map<
    string,
    { totalHits: number; days: Set<string>; kinds: Set<string>; lastAt: Date }
  >();
  for (const r of allMatching) {
    totalHits += r.count;
    const entry = byUser.get(r.userId) ?? {
      totalHits: 0,
      days: new Set<string>(),
      kinds: new Set<string>(),
      lastAt: r.lastAt,
    };
    entry.totalHits += r.count;
    entry.days.add(dayOf(r.day));
    entry.kinds.add(r.kind);
    if (r.lastAt > entry.lastAt) entry.lastAt = r.lastAt;
    byUser.set(r.userId, entry);
  }

  const sortedAccounts = [...byUser.entries()]
    .sort(
      (a, b) =>
        b[1].totalHits - a[1].totalHits ||
        b[1].lastAt.getTime() - a[1].lastAt.getTime() ||
        a[0].localeCompare(b[0])
    )
    .slice(0, TOP_ACCOUNTS_LIMIT);

  const userIds = [
    ...new Set([
      ...page.map((r) => r.userId),
      ...sortedAccounts.map(([id]) => id),
    ]),
  ];

  const [users, accounts] = userIds.length
    ? await Promise.all([
        db.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
        }),
        db.creditAccount.findMany({
          where: { userId: { in: userIds } },
          select: { userId: true, allowancePlan: true },
        }),
      ])
    : [[], []];

  const userById = new Map(users.map((u) => [u.id, u]));
  const planByUser = new Map(accounts.map((a) => [a.userId, String(a.allowancePlan)]));

  const personInfo = (uid: string) => {
    const u = userById.get(uid);
    const plan = planByUser.get(uid) ?? "FREE";
    if (!u) {
      return {
        userName: null,
        userEmail: null,
        userEmailMasked: false,
        plan,
      };
    }
    return {
      userName: pii ? u.name : null,
      userEmail: pii ? u.email : maskEmailForAdmin(u.email),
      userEmailMasked: !pii,
      plan,
    };
  };

  return {
    range: { from: from.toISOString(), to: to.toISOString() },
    items: page.map((r) => ({
      id: r.id,
      userId: r.userId,
      ...personInfo(r.userId),
      kind: r.kind,
      day: dayOf(r.day),
      count: r.count,
      firstAt: r.firstAt.toISOString(),
      lastAt: r.lastAt.toISOString(),
    })),
    topAccounts: sortedAccounts.map(([uid, agg]) => ({
      userId: uid,
      ...personInfo(uid),
      totalHits: agg.totalHits,
      daysHit: agg.days.size,
      kinds: [...agg.kinds].sort(),
      lastAt: agg.lastAt.toISOString(),
    })),
    totals: {
      hits: totalHits,
      people: byUser.size,
      rows: allMatching.length,
    },
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    hasPii: pii,
  };
}
