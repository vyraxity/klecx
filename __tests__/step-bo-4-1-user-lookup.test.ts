/**
 * @jest-environment node
 *
 * Backoffice Step 4.1 — find a person and the account page (admin API).
 * - Search: exact id, email, username (with `@`), Creem customer and
 *   subscription ids; email prefix only with `users.pii` and ≥ 3 characters;
 *   emails masked and usernames hidden without `users.pii`.
 * - Account page: state, sign-in methods (pii only), subscription, credits,
 *   counts, grace, recent audit with ids and admin reasons only; 404 unknown.
 * - Audit history: cursor pages, newest first.
 * - Sign-in IPs: only with an approved reveal of this person in the token,
 *   audited `ADMIN_VIEWED_IPS` with the approval id.
 */
import { testAdminActor } from "@/server/testing/admin-token";
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { listSignInIps, maskEmailForAdmin, toAuditEntry } from "@/server/services/admin-users";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo41-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = Date.now().toString().slice(-7);
const A = `bo41_a_${sfx}`;
const B = `bo41_b_${sfx}`;
const OTHER = `bo41_o_${sfx}`;
const emailA = `zed.bo41a${sfx}@example.com`;
const usernameA = `bo41user${sfx}`;
const customerId = `cust_bo41_${sfx}`;
const subscriptionId = `sub_bo41_${sfx}`;
const ALL = [...ADMIN_PERMISSIONS];
const NO_PII = ALL.filter((p) => p !== "users.pii");

function handler(pattern: string): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", pattern.replace(/:(\w+)/g, "[$1]"), "route.ts")).GET;
}

async function get(
  pattern: string,
  urlPath: string,
  opts: { perms?: string[]; ipSubject?: string; approvalId?: string } = {}
) {
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method: "GET",
    path: urlPath,
    perms: opts.perms ?? ALL,
    adminId: "adm_bo41",
    email: "staff@vyraxity.example",
    ...(opts.ipSubject ? { ipSubject: opts.ipSubject } : {}),
    ...(opts.approvalId ? { approvalId: opts.approvalId } : {}),
  });
  const params: Record<string, string> = {};
  const a = pattern.split("/");
  const b = urlPath.split("?")[0]!.split("/");
  a.forEach((seg, i) => {
    if (seg.startsWith(":")) params[seg.slice(1)] = b[i]!;
  });
  const res = await handler(pattern)(
    new NextRequest(`http://localhost:3000${urlPath}`, { headers: { authorization: `Backoffice ${token}` } }),
    { params: Promise.resolve(params) }
  );
  const json = (await res.json()) as { data?: unknown; error?: { code: string } };
  return { status: res.status, data: json.data as never, code: json.error?.code };
}

const search = (q: string, perms?: string[]) =>
  get("/api/v1/admin/users/search", `/api/v1/admin/users/search?q=${encodeURIComponent(q)}`, { perms });

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  const now = Date.now();
  await db.user.create({
    data: {
      id: A,
      email: emailA,
      name: "Zed Person",
      username: usernameA,
      emailVerified: true,
      suspendedAt: new Date(now - 1000),
      suspendedReason: "spam reports",
      twoFactorEnabled: true,
    },
  });
  await db.user.create({ data: { id: B, email: `zed.bo41b${sfx}@example.com`, name: "Other Zed", emailVerified: true } });
  await db.user.create({ data: { id: OTHER, email: `member.bo41${sfx}@example.com`, name: "Member", emailVerified: true } });
  await db.twoFactor.create({
    data: { id: `${A}_2fa`, userId: A, secret: "s3cret", backupCodes: "codes", lockedUntil: new Date(now + 600_000) },
  });
  await db.account.createMany({
    data: [
      { id: `${A}_cred`, userId: A, accountId: A, providerId: "credential", password: "hash" },
      { id: `${A}_g`, userId: A, accountId: `g_${A}`, providerId: "google" },
    ],
  });
  await db.creditAccount.create({
    data: { userId: A, planBalance: 700, topupBalance: 50, allowancePlan: "LITE", frozenAt: new Date(now), frozenReason: "fraud check" },
  });
  await db.subscription.create({
    data: {
      userId: A,
      plan: "LITE",
      interval: "month",
      status: "ACTIVE",
      providerCustomerId: customerId,
      providerSubscriptionId: subscriptionId,
      currentPeriodStart: new Date(now - 86_400_000),
      currentPeriodEnd: new Date(now + 20 * 86_400_000),
    },
  });
  await db.workspace.create({ data: { id: `${A}_ws`, ownerId: A, title: "Private plans" } });
  await db.workspace.create({ data: { id: `${OTHER}_ws`, ownerId: OTHER, title: "Their workspace" } });
  await db.workspaceMember.create({ data: { workspaceId: `${OTHER}_ws`, userId: A, role: "EDITOR", invitedById: OTHER } });
  await db.session.createMany({
    data: [
      { id: `${A}_s1`, userId: A, token: `${A}_t1`, expiresAt: new Date(now + 86_400_000), ipAddress: "198.51.100.1", userAgent: "UA one", createdAt: new Date(now - 5000) },
      { id: `${A}_s2`, userId: A, token: `${A}_t2`, expiresAt: new Date(now - 1000), ipAddress: "198.51.100.2", userAgent: "UA two", createdAt: new Date(now - 90_000_000) },
    ],
  });
  // Audit: a USER row with content in its metadata, an ADMIN row with a reason, and older filler rows.
  for (let i = 0; i < 4; i++) {
    await db.auditLog.create({
      data: { userId: A, action: `filler.${i}`, createdAt: new Date(now - 100_000 + i), metadata: { n: i } },
    });
  }
  await db.auditLog.create({
    data: {
      userId: A,
      action: "workspace.renamed",
      targetId: `${A}_ws`,
      createdAt: new Date(now - 2000),
      metadata: { workspaceId: `${A}_ws`, title: "Private plans", reason: "user text", email: "x@example.com" },
    },
  });
  await db.auditLog.create({
    data: {
      actorType: "ADMIN",
      adminId: "adm_x",
      adminEmail: "mod@vyraxity.example",
      action: "ADMIN_SUSPEND",
      targetId: A,
      createdAt: new Date(now - 1000),
      metadata: { reason: "spam reports", backofficeRequestId: "bo-req-9" },
    },
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.auditLog.deleteMany({ where: { OR: [{ targetId: A }, { userId: { in: [A, B, OTHER] } }] } });
  await db.workspaceMember.deleteMany({ where: { userId: A } });
  await db.workspace.deleteMany({ where: { ownerId: { in: [A, OTHER] } } });
  await db.user.deleteMany({ where: { id: { in: [A, B, OTHER] } } });
});

beforeEach(() => {
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
});

describe("maskEmailForAdmin", () => {
  test("keeps the first letters and the top-level domain", () => {
    expect(maskEmailForAdmin("jane@gmail.com")).toBe("j•••@g•••.com");
    expect(maskEmailForAdmin("a@b")).toBe("a•••@b•••");
    expect(maskEmailForAdmin("nope")).toBe("•••");
  });
});

describe("GET /api/v1/admin/users/search", () => {
  test("finds by exact id, email (any case), username with @, customer and subscription id", async () => {
    for (const [q, by] of [
      [A, "id"],
      [emailA.toUpperCase(), "email"],
      [`@${usernameA}`, "username"],
      [customerId, "customer_id"],
      [subscriptionId, "subscription_id"],
    ] as const) {
      const res = await search(q);
      expect(res.status).toBe(200);
      const items = (res.data as { items: { id: string; matchedBy: string }[] }).items;
      expect(items.map((i) => [i.id, i.matchedBy])).toEqual([[A, by]]);
    }
  });

  test("a result carries the plan, status flags and the full email with users.pii", async () => {
    const res = await search(A);
    const [item] = (res.data as { items: Record<string, unknown>[] }).items;
    expect(item).toMatchObject({
      email: emailA,
      emailMasked: false,
      username: usernameA,
      plan: "LITE",
      status: { deleted: false, suspended: true, creditsFrozen: true, disputed: false },
    });
  });

  test("without users.pii: masked email, no username, no prefix search", async () => {
    const res = await search(emailA, NO_PII);
    const [item] = (res.data as { items: Record<string, unknown>[] }).items;
    expect(item).toMatchObject({ id: A, email: "z•••@e•••.com", emailMasked: true, username: null });
    const prefix = await search("zed.bo41", NO_PII);
    expect((prefix.data as { items: unknown[] }).items).toEqual([]);
  });

  test("with users.pii: email prefix of 3+ characters, exact matches first", async () => {
    const res = await search(`zed.bo41`);
    const ids = (res.data as { items: { id: string; matchedBy: string }[] }).items.map((i) => i.id);
    expect(ids).toEqual(expect.arrayContaining([A, B]));
    const exactFirst = await search(emailA);
    expect((exactFirst.data as { items: { id: string; matchedBy: string }[] }).items[0]).toMatchObject({ id: A, matchedBy: "email" });
    const short = await search("ze");
    expect((short.data as { items: unknown[] }).items).toEqual([]);
  });

  test("an empty query answers nothing; users.read is needed", async () => {
    expect((await search("")).data).toEqual({ items: [], truncated: false });
    const refused = await search(A, ALL.filter((p) => p !== "users.read"));
    expect(refused.status).toBe(403);
    expect(refused.code).toBe("admin_permission_missing");
  });
});

describe("GET /api/v1/admin/users/:id", () => {
  const detail = (id: string, perms?: string[]) => get("/api/v1/admin/users/:id", `/api/v1/admin/users/${id}`, { perms });

  test("the account page with users.pii", async () => {
    const res = await detail(A);
    expect(res.status).toBe(200);
    const d = res.data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(d.pii).toBe(true);
    expect(d.profile).toEqual({ name: "Zed Person", email: emailA, emailMasked: false, username: usernameA });
    expect(d.account).toMatchObject({ emailVerified: true, role: "USER", activeSessions: 1 });
    expect(d.account.lastSignInAt).not.toBeNull();
    expect(d.state).toMatchObject({ suspendedReason: "spam reports", creditsFrozenReason: "fraud check", twoFactorEnabled: true, deletion: null });
    expect(d.state.twoFactorLockedUntil).not.toBeNull();
    expect(d.signInMethods).toEqual(["credential", "google"]);
    expect(d.subscription).toMatchObject({ plan: "LITE", status: "ACTIVE", providerCustomerId: customerId });
    expect(d.effectivePlan).toBe("LITE");
    expect(d.credits).toMatchObject({ planBalance: 700, topupBalance: 50, total: 750, allowancePlan: "LITE" });
    expect(d.counts).toMatchObject({ ownedWorkspaces: 1, ownedProjects: 0, workspaceMemberships: 1, projectMemberships: 0, collaborators: 0 });
    expect(d.collaboratorGrace).toBeNull();
    // Content never leaves: no workspace title anywhere, the secret isn't there.
    const raw = JSON.stringify(d);
    expect(raw).not.toContain("Private plans");
    expect(raw).not.toContain("s3cret");
    expect(raw).not.toContain("user text");
    expect(raw).not.toContain("x@example.com");
  });

  test("recent audit: newest first, ids kept, the reason only on admin rows", async () => {
    const d = (await detail(A)).data as { recentAudit: Record<string, unknown>[] };
    expect(d.recentAudit[0]).toMatchObject({
      action: "ADMIN_SUSPEND",
      actorType: "ADMIN",
      adminEmail: "mod@vyraxity.example",
      reason: "spam reports",
      ids: { backofficeRequestId: "bo-req-9" },
    });
    expect(d.recentAudit[1]).toMatchObject({
      action: "workspace.renamed",
      actorType: "USER",
      actorUserId: A,
      reason: null,
      ids: { workspaceId: `${A}_ws` },
    });
  });

  test("without users.pii: no name, username or sign-in methods; masked email", async () => {
    const d = (await detail(A, NO_PII)).data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(d.pii).toBe(false);
    expect(d.profile).toEqual({ name: null, email: "z•••@e•••.com", emailMasked: true, username: null });
    expect(d.signInMethods).toBeNull();
  });

  test("an unknown person → 404", async () => {
    const res = await detail(`nobody_${sfx}`);
    expect(res.status).toBe(404);
  });
});

describe("GET /api/v1/admin/users/:id/audit", () => {
  const page = (cursor?: string, limit = 2) =>
    get(
      "/api/v1/admin/users/:id/audit",
      `/api/v1/admin/users/${A}/audit?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`
    );

  test("pages through the whole history, newest first", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const res = await page(cursor);
      expect(res.status).toBe(200);
      const d = res.data as { items: { action: string }[]; nextCursor: string | null };
      seen.push(...d.items.map((x) => x.action));
      if (!d.nextCursor) break;
      cursor = d.nextCursor;
    }
    expect(seen).toEqual(["ADMIN_SUSPEND", "workspace.renamed", "filler.3", "filler.2", "filler.1", "filler.0"]);
  });

  test("an unknown cursor → 400", async () => {
    expect((await page("not-a-row")).status).toBe(400);
  });
});

describe("GET /api/v1/admin/users/:id/sign-in-ips", () => {
  const ips = (id: string, opts: { perms?: string[]; ipSubject?: string; approvalId?: string } = {}) =>
    get("/api/v1/admin/users/:id/sign-in-ips", `/api/v1/admin/users/${id}/sign-in-ips`, opts);

  test("refused without an approved reveal, or with one for someone else", async () => {
    const none = await ips(A);
    expect(none.status).toBe(403);
    expect(none.code).toBe("ip_reveal_not_approved");
    const other = await ips(A, { ipSubject: B, approvalId: "apr_1" });
    expect(other.status).toBe(403);
    const noApproval = await ips(A, { ipSubject: A });
    expect(noApproval.status).toBe(403);
    const noPerm = await ips(A, { ipSubject: A, approvalId: "apr_1", perms: ALL.filter((p) => p !== "users.ip.request") });
    expect(noPerm.code).toBe("admin_permission_missing");
  });

  test("with the reveal: sessions newest first, audited with the approval id", async () => {
    const res = await ips(A, { ipSubject: A, approvalId: "apr_ok_41" });
    expect(res.status).toBe(200);
    const d = res.data as { approvalId: string; items: { ipAddress: string; userAgent: string; active: boolean }[] };
    expect(d.approvalId).toBe("apr_ok_41");
    expect(d.items.map((i) => [i.ipAddress, i.userAgent, i.active])).toEqual([
      ["198.51.100.1", "UA one", true],
      ["198.51.100.2", "UA two", false],
    ]);
    const row = await db.auditLog.findFirst({ where: { action: "ADMIN_VIEWED_IPS", targetId: A } });
    expect(row).toMatchObject({ actorType: "ADMIN", adminId: "adm_bo41", adminEmail: "staff@vyraxity.example" });
    expect(row?.metadata).toMatchObject({ approvalId: "apr_ok_41", sessions: 2 });
  });

  test("an admin without an approved reveal gets no addresses", async () => {
    await expect(
      listSignInIps(testAdminActor(["users.read", "users.ip.request"]), A)
    ).rejects.toMatchObject({ code: "ip_reveal_not_approved" });
  });
});

describe("toAuditEntry", () => {
  test("drops non-id metadata and values that aren't ids", () => {
    const e = toAuditEntry({
      id: "1",
      createdAt: new Date(0),
      action: "x",
      actorType: "USER",
      userId: "u",
      adminId: null,
      adminEmail: null,
      targetId: null,
      metadata: { workspaceId: "w_1", inviteeId: "a@b.com", prompt: "hello", reason: "free text", count: 3 },
    });
    expect(e.ids).toEqual({ workspaceId: "w_1" });
    expect(e.reason).toBeNull();
  });
});
