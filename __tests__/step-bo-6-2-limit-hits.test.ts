/**
 * @jest-environment node
 *
 * Backoffice Step 6.2 — `GET /api/v1/admin/limit-hits` (`metrics.read`).
 * - Lists daily `usage_limit_hits` rows and top accounts in `[from, to)` (≤ 92 d).
 * - Filters by `userId` and `kind`, and paginates with forward `cursor`.
 * - Gates `userName` and unmasked `userEmail` on `users.pii` (masks otherwise).
 * - Refuses missing/invalid tokens (401), missing `metrics.read` (403),
 *   invalid ranges (400 `invalid_range` / `range_too_long`), and unknown cursors.
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import { listAdminLimitHits } from "@/server/services/admin-limit-hits";
import { GET } from "@/app/api/v1/admin/limit-hits/route";
import type { AdminCaller } from "@/server/admin/actor";

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo62-limit-hits-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = Date.now().toString().slice(-7);

const userA = `bo62_user_a_${sfx}`;
const userB = `bo62_user_b_${sfx}`;
const savedNodeEnv = env.NODE_ENV;

function adminCaller(perms: string[]): AdminCaller {
  return {
    kind: "admin",
    source: "token",
    adminId: "adm_bo62",
    email: "ops@example.com",
    perms: new Set(perms),
    requestId: "req_bo62",
  };
}

async function callRoute(pathWithQuery: string, perms: string[] | null, opts: { audience?: string } = {}) {
  const headers: Record<string, string> = {};
  if (perms !== null) {
    const token = await signTestAdminToken({
      key,
      audience: opts.audience ?? AUDIENCE,
      method: "GET",
      path: pathWithQuery,
      perms: perms as never[],
    });
    headers.authorization = `Backoffice ${token}`;
  }
  return GET(new NextRequest(`http://localhost:3000${pathWithQuery}`, { method: "GET", headers }), {
    params: Promise.resolve({}),
  });
}

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;

  await db.user.createMany({
    data: [
      { id: userA, email: `alice.${sfx}@example.com`, name: "Alice A", emailVerified: true },
      { id: userB, email: `bob.${sfx}@example.com`, name: "Bob B", emailVerified: true },
    ],
  });
  await db.creditAccount.createMany({
    data: [
      { userId: userA, allowancePlan: "LITE" },
      { userId: userB, allowancePlan: "PRO" },
    ],
  });

  await db.usageLimitHit.createMany({
    data: [
      {
        userId: userA,
        kind: "SEARCH_CAP",
        day: new Date("2026-12-10T00:00:00.000Z"),
        count: 4,
        firstAt: new Date("2026-12-10T09:00:00.000Z"),
        lastAt: new Date("2026-12-10T11:00:00.000Z"),
      },
      {
        userId: userA,
        kind: "DAILY_CREDIT_CAP",
        day: new Date("2026-12-11T00:00:00.000Z"),
        count: 6,
        firstAt: new Date("2026-12-11T10:00:00.000Z"),
        lastAt: new Date("2026-12-11T15:30:00.000Z"),
      },
      {
        userId: userB,
        kind: "CONCURRENCY",
        day: new Date("2026-12-11T00:00:00.000Z"),
        count: 3,
        firstAt: new Date("2026-12-11T12:00:00.000Z"),
        lastAt: new Date("2026-12-11T12:05:00.000Z"),
      },
      // Outside range [2026-12-10, 2026-12-12)
      {
        userId: userB,
        kind: "VOICE_CAP",
        day: new Date("2026-12-01T00:00:00.000Z"),
        count: 9,
        firstAt: new Date("2026-12-01T08:00:00.000Z"),
        lastAt: new Date("2026-12-01T08:10:00.000Z"),
      },
    ],
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  mutableEnv.NODE_ENV = savedNodeEnv;
  await db.usageLimitHit.deleteMany({ where: { userId: { in: [userA, userB] } } });
  await db.creditAccount.deleteMany({ where: { userId: { in: [userA, userB] } } });
  await db.user.deleteMany({ where: { id: { in: [userA, userB] } } });
});

beforeEach(() => {
  mutableEnv.NODE_ENV = savedNodeEnv;
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
});

describe("Backoffice Step 6.2 — listAdminLimitHits & GET /api/v1/admin/limit-hits", () => {
  const from = new Date("2026-12-10T00:00:00.000Z");
  const to = new Date("2026-12-12T00:00:00.000Z");

  test("aggregates topAccounts, totals, and daily items, masking email without users.pii", async () => {
    const res = await listAdminLimitHits(adminCaller(["metrics.read"]), {
      from,
      to,
    });

    // Scope to our two seeded users in case parallel suites touched the DB on those dates.
    const ours = res.items.filter((i) => i.userId === userA || i.userId === userB);
    expect(ours).toHaveLength(3);
    expect(res.hasPii).toBe(false);

    const topA = res.topAccounts.find((a) => a.userId === userA)!;
    expect(topA).toBeDefined();
    expect(topA.totalHits).toBe(10);
    expect(topA.daysHit).toBe(2);
    expect(topA.kinds).toEqual(["DAILY_CREDIT_CAP", "SEARCH_CAP"]);
    expect(topA.plan).toBe("LITE");
    expect(topA.userName).toBeNull();
    expect(topA.userEmailMasked).toBe(true);
    expect(topA.userEmail).toBe("a•••@e•••.com");

    const topB = res.topAccounts.find((a) => a.userId === userB)!;
    expect(topB).toBeDefined();
    expect(topB.totalHits).toBe(3);
    expect(topB.daysHit).toBe(1);
    expect(topB.kinds).toEqual(["CONCURRENCY"]);
    expect(topB.plan).toBe("PRO");
  });

  test("returns unmasked email and userName when admin holds users.pii", async () => {
    const res = await listAdminLimitHits(adminCaller(["metrics.read", "users.pii"]), {
      from,
      to,
      userId: userA,
    });

    expect(res.hasPii).toBe(true);
    expect(res.totals).toEqual({ hits: 10, people: 1, rows: 2 });
    expect(res.topAccounts).toHaveLength(1);
    expect(res.topAccounts[0]?.userName).toBe("Alice A");
    expect(res.topAccounts[0]?.userEmail).toBe(`alice.${sfx}@example.com`);
    expect(res.topAccounts[0]?.userEmailMasked).toBe(false);
    // Ordered newest day first.
    expect(res.items.map((i) => `${i.day}:${i.kind}`)).toEqual([
      "2026-12-11:DAILY_CREDIT_CAP",
      "2026-12-10:SEARCH_CAP",
    ]);
  });

  test("filters by kind and paginates with cursor via HTTP route", async () => {
    const p1 = await callRoute(
      `/api/v1/admin/limit-hits?from=2026-12-10&to=2026-12-12&userId=${userA}&limit=1`,
      ["metrics.read"]
    );
    expect(p1.status).toBe(200);
    const b1 = (await p1.json()).data;
    expect(b1.items).toHaveLength(1);
    expect(b1.items[0].kind).toBe("DAILY_CREDIT_CAP");
    expect(b1.nextCursor).toBeTruthy();

    const p2 = await callRoute(
      `/api/v1/admin/limit-hits?from=2026-12-10&to=2026-12-12&userId=${userA}&limit=1&cursor=${encodeURIComponent(b1.nextCursor)}`,
      ["metrics.read"]
    );
    expect(p2.status).toBe(200);
    const b2 = (await p2.json()).data;
    expect(b2.items).toHaveLength(1);
    expect(b2.items[0].kind).toBe("SEARCH_CAP");
    expect(b2.nextCursor).toBeNull();

    const byKind = await callRoute(
      `/api/v1/admin/limit-hits?from=2026-12-10&to=2026-12-12&userId=${userA}&kind=SEARCH_CAP`,
      ["metrics.read"]
    );
    expect(byKind.status).toBe(200);
    const bKind = (await byKind.json()).data;
    expect(bKind.totals).toEqual({ hits: 4, people: 1, rows: 1 });
  });

  test("validates ranges and cursors (400)", async () => {
    const inverted = await callRoute(
      "/api/v1/admin/limit-hits?from=2026-12-12&to=2026-12-10",
      ["metrics.read"]
    );
    expect(inverted.status).toBe(400);
    expect((await inverted.json()).error.code).toBe("invalid_range");

    const tooLong = await callRoute(
      "/api/v1/admin/limit-hits?from=2026-01-01&to=2026-06-01",
      ["metrics.read"]
    );
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error.code).toBe("range_too_long");

    const badCursor = await callRoute(
      `/api/v1/admin/limit-hits?from=2026-12-10&to=2026-12-12&userId=${userA}&cursor=unknown-cursor-id`,
      ["metrics.read"]
    );
    expect(badCursor.status).toBe(400);
    expect((await badCursor.json()).error.code).toBe("invalid_cursor");
  });

  test("refuses missing token (401), wrong audience (401), and missing metrics.read (403)", async () => {
    const noPerm = await callRoute("/api/v1/admin/limit-hits", ["users.read"]);
    expect(noPerm.status).toBe(403);
    expect((await noPerm.json()).error.code).toBe("admin_permission_missing");

    const badAud = await callRoute("/api/v1/admin/limit-hits", ["metrics.read"], {
      audience: "klecx-production",
    });
    expect(badAud.status).toBe(401);
    expect((await badAud.json()).error.code).toBe("admin_token_invalid");

    mutableEnv.NODE_ENV = "production";
    const noToken = await callRoute("/api/v1/admin/limit-hits", null);
    expect(noToken.status).toBe(401);
    expect((await noToken.json()).error.code).toBe("admin_token_invalid");
  });
});
