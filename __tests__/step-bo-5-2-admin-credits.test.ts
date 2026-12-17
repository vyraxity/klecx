/**
 * @jest-environment node
 *
 * Backoffice Step 5.2 — credits from the admin side (`ADMIN_CONSOLE.md` §3, §7, §16):
 * - `GET /users/:id/credits` explains the balance and previews the next grant
 *   without granting anything;
 * - `GET /users/:id/credit-history` and `usage/*` are the person's own views,
 *   without workspace titles or names (names with `users.pii` only);
 * - `POST /users/:id/credits/adjust` writes an `ADJUST` ledger row and the
 *   `ADMIN_ADJUST_CREDITS` audit row together, is idempotent, never goes below
 *   0, and enforces the four-eyes rule from the token's `credits` claim.
 */
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken, type AdminTokenOptions } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import type { AdminActor } from "@/server/admin/actor";
import {
  ADMIN_ADJUST_CREDITS,
  adjustedTodayWithoutApproval,
  adminAdjustCredits,
  getAdminUsageByMember,
  getAdminUserCredits,
  listAdminCreditHistory,
} from "@/server/services/admin-credits";

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo52-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = `${Date.now().toString().slice(-7)}${Math.random().toString(36).slice(2, 5)}`;
const A = `bo52_a_${sfx}`;
const B = `bo52_b_${sfx}`;
const NO_ACCOUNT = `bo52_n_${sfx}`;
const ACC_A = `bo52_acc_a_${sfx}`;
const ACC_B = `bo52_acc_b_${sfx}`;
const ADMIN_ID = `adm_bo52_${sfx}`;
const WS = `bo52_ws_${sfx}`;
const GEN = `bo52_gen_${sfx}`;

function admin(
  perms: string[],
  creditAdjust?: AdminActor["creditAdjust"],
  idempotencyKey = `idem-${Math.random()}`
): AdminActor {
  return {
    kind: "admin",
    source: "token",
    adminId: ADMIN_ID,
    email: "staff@vyraxity.example",
    perms: new Set(perms),
    requestId: `req_${sfx}`,
    idempotencyKey,
    ...(creditAdjust ? { creditAdjust } : {}),
  };
}

function handler(pattern: string, method: "GET" | "POST"): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", pattern.replace(/:(\w+)/g, "[$1]"), "route.ts"))[method];
}

async function call(
  method: "GET" | "POST",
  pattern: string,
  params: Record<string, string>,
  opts: { perms: string[]; body?: unknown; query?: string; token?: Partial<AdminTokenOptions>; idem?: string | null }
) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, k: string) => params[k]!) + (opts.query ?? "");
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path: urlPath,
    body,
    perms: opts.perms,
    adminId: ADMIN_ID,
    ...(opts.token ?? {}),
  });
  const headers: Record<string, string> = { authorization: `Backoffice ${token}`, "content-type": "application/json" };
  if (opts.idem !== null) headers["idempotency-key"] = opts.idem ?? `idem-${Math.random()}`;
  const res = await handler(pattern, method)(
    new NextRequest(`http://localhost:3000${urlPath}`, { method, headers, ...(body !== undefined ? { body } : {}) }),
    { params: Promise.resolve(params) }
  );
  const json = (await res.json()) as { data?: unknown; error?: { code: string; details?: unknown } };
  return { status: res.status, data: json.data as never, code: json.error?.code, details: json.error?.details };
}

const balanceOf = async (accountId: string) => {
  const a = await db.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { planBalance: true, topupBalance: true } });
  return a.planBalance + a.topupBalance;
};

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  for (const [id, name] of [
    [A, "Alice Owner"],
    [B, "Bob Member"],
    [NO_ACCOUNT, "No Account"],
  ] as const) {
    await db.user.create({
      data: { id, email: `${id}@example.com`, name, emailVerified: true, username: id.replace(/_/g, ""), displayUsername: id },
    });
  }
  const freeKey = `bo52-grant-${sfx}`;
  await db.creditAccount.create({
    data: { id: ACC_A, userId: A, planBalance: 80, topupBalance: 0, allowancePlan: "FREE", allowanceKey: freeKey },
  });
  await db.creditAccount.create({ data: { id: ACC_B, userId: B, planBalance: 100, topupBalance: 0 } });
  await db.creditLedger.create({
    data: { accountId: ACC_A, type: "GRANT", planDelta: 100, topupDelta: 0, planAfter: 100, topupAfter: 0, reason: "monthly_free", idempotencyKey: freeKey, createdAt: new Date(Date.now() - 3_600_000) },
  });
  // A call B made in A's workspace (A pays): 20 credits.
  await db.workspace.create({ data: { id: WS, ownerId: A, title: "Secret plans" } });
  await db.generation.create({
    data: { id: GEN, workspaceId: WS, actorId: B, billedAccountId: ACC_A, kind: "TEXT", modelKey: "text-economy", providerModelId: "fake-model", promptVersion: "test", idempotencyKey: `bo52-gen-${sfx}`, status: "COMPLETED" } as never,
  });
  await db.creditLedger.create({
    data: { accountId: ACC_A, type: "RESERVE", planDelta: -30, topupDelta: 0, planAfter: 70, topupAfter: 0, generationId: GEN, idempotencyKey: `bo52-r-${sfx}` },
  });
  await db.creditLedger.create({
    data: { accountId: ACC_A, type: "SETTLE", planDelta: 10, topupDelta: 0, planAfter: 80, topupAfter: 0, generationId: GEN, idempotencyKey: `bo52-s-${sfx}` },
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.auditLog.deleteMany({ where: { targetId: { in: [A, B, NO_ACCOUNT] } } });
  await db.creditLedger.deleteMany({ where: { accountId: { in: [ACC_A, ACC_B] } } });
  await db.generation.deleteMany({ where: { id: GEN } });
  await db.workspace.deleteMany({ where: { id: WS } });
  await db.creditAccount.deleteMany({ where: { id: { in: [ACC_A, ACC_B] } } });
  await db.user.deleteMany({ where: { id: { in: [A, B, NO_ACCOUNT] } } });
});

beforeEach(() => resetInMemoryRateLimits());

describe("reads", () => {
  test("credits: balance, allowance, next grant explained, recent rows; nothing granted", async () => {
    const before = await db.creditLedger.count({ where: { accountId: ACC_A } });
    const c = await getAdminUserCredits(admin(["credits.read"]), A);
    expect(c.balance).toEqual({ plan: 80, topup: 0, total: 80 });
    expect(c.allowance).toMatchObject({ plan: "FREE", credits: 100, key: `bo52-grant-${sfx}` });
    expect(c.allowance.since).not.toBeNull();
    expect(c.nextGrant.explanation.length).toBeGreaterThan(10);
    expect(c.recent.map((r) => r.reason)).toContain("monthly_free");
    expect(c.recent.every((r) => ["GRANT", "EXPIRE", "REFUND", "ADJUST"].includes(r.type))).toBe(true);
    expect(await db.creditLedger.count({ where: { accountId: ACC_A } })).toBe(before);
  });

  test("credits without a credit account answers zeros", async () => {
    const c = await getAdminUserCredits(admin(["credits.read"]), NO_ACCOUNT);
    expect(c.hasAccount).toBe(false);
    expect(c.balance.total).toBe(0);
  });

  test("history has no workspace titles or names; usage call shows as byOther", async () => {
    const h = await listAdminCreditHistory(admin(["credits.read"]), A, { type: "all" });
    const usage = h.entries.find((e) => e.type === "usage");
    expect(usage).toMatchObject({ amount: -20, byOther: true, modelKey: "text-economy" });
    expect(JSON.stringify(h)).not.toContain("Secret plans");
    expect(JSON.stringify(h)).not.toContain("Bob Member");
  });

  test("by-member: ids always, names only with users.pii", async () => {
    const without = await getAdminUsageByMember(admin(["credits.read"]), A, "current");
    expect(without.members).toEqual([expect.objectContaining({ userId: B, name: null, username: null, total: 20 })]);
    const withPii = await getAdminUsageByMember(admin(["credits.read", "users.pii"]), A, "current");
    expect(withPii.members[0]).toMatchObject({ userId: B, name: "Bob Member" });
  });

  test("routes: summary lists byKind, timeseries has 30 days, an unknown person is 404", async () => {
    const s = await call("GET", "/api/v1/admin/users/:id/usage/summary", { id: A }, { perms: ["credits.read"] });
    expect(s.status).toBe(200);
    expect((s.data as { byKind: { kind: string; credits: number }[] }).byKind).toEqual(
      expect.arrayContaining([{ kind: "text", credits: 20 }])
    );
    const t = await call("GET", "/api/v1/admin/users/:id/usage/timeseries", { id: A }, { perms: ["credits.read"] });
    expect((t.data as { points: unknown[] }).points).toHaveLength(30);
    const missing = await call("GET", "/api/v1/admin/users/:id/credits", { id: `nobody_${sfx}` }, { perms: ["credits.read"] });
    expect(missing.status).toBe(404);
    const refused = await call("GET", "/api/v1/admin/users/:id/credits", { id: A }, { perms: ["users.read"] });
    expect(refused.code).toBe("admin_permission_missing");
  });
});

describe("adjust", () => {
  const support = { limit: 500, dailyLimit: 2000 };

  test("adds to the top-up balance, writes ledger + audit together, idempotent", async () => {
    const start = await balanceOf(ACC_B);
    const a = admin(["credits.adjust"], support, `idem-add-${sfx}`);
    const r = await adminAdjustCredits(a, B, { delta: 100, reason: "Outage on Tuesday", category: "outage_compensation" });
    expect(r).toMatchObject({ delta: 100, replayed: false, approvalId: null });
    expect(r.balance.topup).toBe(100);
    expect(await balanceOf(ACC_B)).toBe(start + 100);
    const ledger = await db.creditLedger.findUniqueOrThrow({ where: { id: r.ledgerId } });
    expect(ledger).toMatchObject({ type: "ADJUST", topupDelta: 100, reason: "admin_adjust:outage_compensation" });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: ADMIN_ADJUST_CREDITS, targetId: B } });
    expect(audit).toMatchObject({ actorType: "ADMIN", adminId: ADMIN_ID });
    expect(audit.metadata).toMatchObject({ delta: 100, category: "outage_compensation", reason: "Outage on Tuesday", ledgerId: r.ledgerId });

    const again = await adminAdjustCredits(a, B, { delta: 100, reason: "Outage on Tuesday", category: "outage_compensation" });
    expect(again).toMatchObject({ replayed: true, ledgerId: r.ledgerId });
    expect(await balanceOf(ACC_B)).toBe(start + 100);
    expect(await db.auditLog.count({ where: { action: ADMIN_ADJUST_CREDITS, targetId: B } })).toBe(1);
  });

  test("removing more than the balance is refused (409), nothing written", async () => {
    const balance = await balanceOf(ACC_B);
    await expect(
      adminAdjustCredits(admin(["credits.adjust"], { limit: 5000, dailyLimit: null }), B, { delta: -(balance + 1), reason: "Correction", category: "correction" })
    ).rejects.toMatchObject({ status: 409, code: "insufficient_balance" });
    expect(await balanceOf(ACC_B)).toBe(balance);
  });

  test("four eyes: over the limit, over the daily limit, over 5,000 or without a limit claim → approval_required", async () => {
    const reason = "Gesture";
    const over = admin(["credits.adjust"], support);
    await expect(adminAdjustCredits(over, B, { delta: 501, reason, category: "support_gesture" })).rejects.toMatchObject({ status: 403, code: "approval_required" });
    await expect(adminAdjustCredits(admin(["credits.adjust"]), B, { delta: 1, reason, category: "support_gesture" })).rejects.toMatchObject({ code: "approval_required" });
    await expect(
      adminAdjustCredits(admin(["credits.adjust"], { limit: 1_000_000, dailyLimit: null }), B, { delta: 5001, reason, category: "support_gesture" })
    ).rejects.toMatchObject({ code: "approval_required" });

    // Daily: 100 used above + 3 × 500 = 1,600; another 500 would make 2,100.
    const used = await adjustedTodayWithoutApproval(ADMIN_ID);
    for (let i = 0; used + (i + 1) * 500 <= 2000; i++) {
      await adminAdjustCredits(admin(["credits.adjust"], support), B, { delta: 500, reason, category: "support_gesture" });
    }
    await expect(adminAdjustCredits(admin(["credits.adjust"], support), B, { delta: 500, reason, category: "support_gesture" })).rejects.toMatchObject({
      code: "approval_required",
      details: expect.objectContaining({ reason: "over_daily_limit" }),
    });
  });

  test("an approval runs only the exact approved delta, once", async () => {
    const approval = { id: `appr_${sfx}`, delta: 6000 };
    const start = await balanceOf(ACC_B);
    await expect(
      adminAdjustCredits(admin(["credits.adjust"], { ...support, approval: { ...approval, delta: 5999 } }), B, { delta: 6000, reason: "Lost payment", category: "lost_payment" })
    ).rejects.toMatchObject({ code: "approval_mismatch" });
    const r = await adminAdjustCredits(admin(["credits.adjust"], { ...support, approval }), B, { delta: 6000, reason: "Lost payment", category: "lost_payment" });
    expect(r).toMatchObject({ replayed: false, approvalId: approval.id });
    // Another submission with the same approval (new idempotency key) changes nothing.
    const twice = await adminAdjustCredits(admin(["credits.adjust"], { ...support, approval }), B, { delta: 6000, reason: "Lost payment", category: "lost_payment" });
    expect(twice.replayed).toBe(true);
    expect(await balanceOf(ACC_B)).toBe(start + 6000);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: ADMIN_ADJUST_CREDITS, targetId: B, metadata: { path: ["approvalId"], equals: approval.id } } });
    expect(audit.metadata).toMatchObject({ delta: 6000, approvalId: approval.id });
  });

  test("route: needs an Idempotency-Key, reads the credits claim, refuses deleted accounts", async () => {
    const body = { delta: 5, reason: "Support gesture", category: "support_gesture" };
    const noKey = await call("POST", "/api/v1/admin/users/:id/credits/adjust", { id: A }, { perms: ["credits.adjust"], body, token: { credits: { limit: 5000, dailyLimit: null } }, idem: null });
    expect(noKey.code).toBe("idempotency_key_required");
    const noClaim = await call("POST", "/api/v1/admin/users/:id/credits/adjust", { id: A }, { perms: ["credits.adjust"], body });
    expect(noClaim).toMatchObject({ status: 403, code: "approval_required" });
    const ok = await call("POST", "/api/v1/admin/users/:id/credits/adjust", { id: A }, { perms: ["credits.adjust"], body, token: { adminId: `${ADMIN_ID}_2`, credits: { limit: 5000, dailyLimit: null } } });
    expect(ok.status).toBe(200);
    expect((ok.data as { balance: { topup: number } }).balance.topup).toBe(5);
    const approved = await call("POST", "/api/v1/admin/users/:id/credits/adjust", { id: A }, {
      perms: ["credits.adjust"],
      body: { ...body, delta: 7000 },
      token: { adminId: `${ADMIN_ID}_2`, approvalId: `appr2_${sfx}`, credits: { limit: 500, dailyLimit: 2000, approvedDelta: 7000 } },
    });
    expect(approved.status).toBe(200);
    expect((approved.data as { approvalId: string }).approvalId).toBe(`appr2_${sfx}`);

    await db.user.update({ where: { id: A }, data: { deletedAt: new Date() } });
    const deleted = await call("POST", "/api/v1/admin/users/:id/credits/adjust", { id: A }, { perms: ["credits.adjust"], body, token: { credits: { limit: 5000, dailyLimit: null } } });
    expect(deleted.code).toBe("account_deleted");
    await db.user.update({ where: { id: A }, data: { deletedAt: null } });
  });
});
