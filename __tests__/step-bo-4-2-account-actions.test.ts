/**
 * @jest-environment node
 *
 * Backoffice Step 4.2 — account actions (admin API):
 * - `POST /users/:id/revoke-sessions` (`users.security`) ends every session,
 *   audited `ADMIN_REVOKE_SESSIONS`;
 * - `POST /users/:id/rename-username` (`users.profile`) validates like a
 *   person's own choice (reserved names refused), keeps it unique, leaves the
 *   change counter, emails the person, audited `ADMIN_RENAME_USERNAME`;
 * - `GET /users/reserved-username-conflicts` (`users.read`) lists accounts on
 *   a reserved group-mention name;
 * - `POST /users/:id/reset-two-factor` needs `identityCheck`, kept in the audit row;
 * - the account page shows the username change count.
 */
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { sendEmail } from "@/server/email/send";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import type { AdminActor } from "@/server/admin/actor";
import {
  adminRenameUsername,
  adminRevokeSessions,
  listReservedUsernameConflicts,
} from "@/server/services/admin-account-actions";
import { adminResetTwoFactor } from "@/server/services/two-factor";
import { getAdminUser } from "@/server/services/admin-users";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo42-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = `${Date.now().toString().slice(-7)}${Math.random().toString(36).slice(2, 5)}`;
const A = `bo42_a_${sfx}`;
const RESERVED = `bo42_r_${sfx}`;
const DELETED = `bo42_d_${sfx}`;
const ADMIN_ID = `adm_bo42_${sfx}`;

function admin(perms: string[]): AdminActor {
  return { kind: "admin", source: "token", adminId: ADMIN_ID, email: "staff@vyraxity.example", perms: new Set(perms), requestId: `req_${sfx}` };
}

function handler(pattern: string, method: "GET" | "POST"): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", pattern.replace(/:(\w+)/g, "[$1]"), "route.ts"))[method];
}

async function call(
  method: "GET" | "POST",
  pattern: string,
  params: Record<string, string>,
  opts: { perms: string[]; body?: unknown; reason?: string }
) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, k: string) => params[k]!);
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path: urlPath,
    body,
    perms: opts.perms,
    adminId: ADMIN_ID,
    email: "staff@vyraxity.example",
    reason: opts.reason,
  });
  const res = await handler(pattern, method)(
    new NextRequest(`http://localhost:3000${urlPath}`, {
      method,
      headers: { authorization: `Backoffice ${token}`, "content-type": "application/json", "idempotency-key": `idem-${Math.random()}` },
      ...(body !== undefined ? { body } : {}),
    }),
    { params: Promise.resolve(params) }
  );
  const json = (await res.json()) as { data?: unknown; error?: { code: string } };
  return { status: res.status, data: json.data as never, code: json.error?.code };
}

const sessionsOf = (userId: string) => db.session.count({ where: { userId } });

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  await db.user.create({
    data: { id: A, email: `${A}@example.com`, name: "A", emailVerified: true, username: `bo42a${sfx}`, displayUsername: `bo42a${sfx}`, usernameChangeCount: 1 },
  });
  // Took "moderator" before it was reserved (unique, so only if no other test holds it).
  const holder = await db.user.findUnique({ where: { username: "moderator" }, select: { id: true } });
  await db.user.create({
    data: {
      id: RESERVED,
      email: `${RESERVED}@example.com`,
      name: "R",
      emailVerified: true,
      username: holder ? `bo42r${sfx}` : "moderator",
      displayUsername: "Moderator",
    },
  });
  await db.user.create({ data: { id: DELETED, email: `${DELETED}@example.com`, name: "D", emailVerified: true, deletedAt: new Date(), username: "team_" + sfx.slice(0, 5), displayUsername: "team" } });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.auditLog.deleteMany({ where: { targetId: { in: [A, RESERVED, DELETED] } } });
  await db.session.deleteMany({ where: { userId: { in: [A, RESERVED, DELETED] } } });
  await db.twoFactor.deleteMany({ where: { userId: A } });
  await db.user.deleteMany({ where: { id: { in: [A, RESERVED, DELETED] } } });
});

beforeEach(() => {
  resetInMemoryRateLimits();
  (sendEmail as jest.Mock).mockClear();
});

describe("Backoffice Step 4.2 — end all sessions", () => {
  test("ends every session and audits the count", async () => {
    for (const n of [1, 2]) {
      await db.session.create({ data: { id: `${A}_s${n}`, userId: A, token: `${A}_t${n}`, expiresAt: new Date(Date.now() + 86_400_000) } });
    }
    const res = await call("POST", "/api/v1/admin/users/:id/revoke-sessions", { id: A }, { perms: ["users.security"], reason: "account takeover report" });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ revoked: 2 });
    expect(await sessionsOf(A)).toBe(0);
    const row = await db.auditLog.findFirstOrThrow({ where: { targetId: A, action: "ADMIN_REVOKE_SESSIONS" } });
    expect(row).toMatchObject({ actorType: "ADMIN", adminId: ADMIN_ID, metadata: expect.objectContaining({ revoked: 2, reason: "account takeover report" }) });
  });

  test("refused without users.security; 404 for an unknown person", async () => {
    const res = await call("POST", "/api/v1/admin/users/:id/revoke-sessions", { id: A }, { perms: ["users.read", "users.moderate"] });
    expect(res).toMatchObject({ status: 403, code: "admin_permission_missing" });
    await expect(adminRevokeSessions(admin(["users.security"]), "nobody")).rejects.toMatchObject({ status: 404 });
  });
});

describe("Backoffice Step 4.2 — rename a username", () => {
  test("renames without using up the person's change, emails them and audits it", async () => {
    const before = await db.user.findUniqueOrThrow({ where: { id: A }, select: { username: true } });
    const next = `renamed${sfx}`;
    const res = await call("POST", "/api/v1/admin/users/:id/rename-username", { id: A }, { perms: ["users.profile"], body: { username: `  ${next.toUpperCase()} ` }, reason: "ticket 42" });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ previous: before.username, username: next });
    const after = await db.user.findUniqueOrThrow({ where: { id: A }, select: { username: true, displayUsername: true, usernameChangeCount: true } });
    expect(after).toEqual({ username: next, displayUsername: next, usernameChangeCount: 1 });
    expect(sendEmail).toHaveBeenCalledWith("username-changed", `${A}@example.com`, { previous: before.username, username: next }, expect.anything());
    const row = await db.auditLog.findFirstOrThrow({ where: { targetId: A, action: "ADMIN_RENAME_USERNAME" } });
    expect(row.metadata).toMatchObject({ previous: before.username, username: next, reason: "ticket 42" });
  });

  test("refuses reserved, malformed, taken and unchanged names, and deleted accounts", async () => {
    const a = admin(["users.profile"]);
    await expect(adminRenameUsername(a, A, { username: "all" })).rejects.toMatchObject({ status: 400, code: "invalid_username" });
    await expect(adminRenameUsername(a, A, { username: "1bad" })).rejects.toMatchObject({ status: 400, code: "invalid_username" });
    const other = await db.user.findUniqueOrThrow({ where: { id: RESERVED }, select: { username: true } });
    const current = await db.user.findUniqueOrThrow({ where: { id: A }, select: { username: true } });
    if (other.username !== "moderator") {
      await expect(adminRenameUsername(a, A, { username: other.username! })).rejects.toMatchObject({ status: 409, code: "username_taken" });
    }
    await expect(adminRenameUsername(a, A, { username: current.username! })).rejects.toMatchObject({ status: 409, code: "same_username" });
    await expect(adminRenameUsername(a, DELETED, { username: `fine${sfx}` })).rejects.toMatchObject({ status: 409, code: "account_deleted" });
    await expect(adminRenameUsername(a, "nobody", { username: `fine${sfx}` })).rejects.toMatchObject({ status: 404 });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test("refused without users.profile", async () => {
    const res = await call("POST", "/api/v1/admin/users/:id/rename-username", { id: A }, { perms: ["users.security"], body: { username: `x${sfx}` } });
    expect(res).toMatchObject({ status: 403, code: "admin_permission_missing" });
    await expect(adminRenameUsername(admin(["users.read"]), A, { username: `x${sfx}` })).rejects.toMatchObject({ status: 403 });
  });
});

describe("Backoffice Step 4.2 — reserved username conflicts", () => {
  test("lists live accounts on a reserved name (username or display username), not deleted ones", async () => {
    const res = await call("GET", "/api/v1/admin/users/reserved-username-conflicts", {}, { perms: ["users.read"] });
    expect(res.status).toBe(200);
    const data = res.data as { checked: number; items: Array<{ id: string; reservedName: string }> };
    expect(data.checked).toBeGreaterThan(10);
    expect(data.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: RESERVED, reservedName: "moderator" })]));
    expect(data.items.map((i) => i.id)).not.toContain(DELETED);
    expect(data.items.map((i) => i.id)).not.toContain(A);
  });

  test("refused without users.read", async () => {
    const res = await call("GET", "/api/v1/admin/users/reserved-username-conflicts", {}, { perms: ["users.pii"] });
    expect(res).toMatchObject({ status: 403, code: "admin_permission_missing" });
    await expect(listReservedUsernameConflicts(admin([]))).rejects.toMatchObject({ status: 403 });
  });
});

describe("Backoffice Step 4.2 — reset two-factor with an identity check", () => {
  test("requires the identity-check note and stores it in the audit row", async () => {
    await db.user.update({ where: { id: A }, data: { twoFactorEnabled: true } });
    await db.twoFactor.create({ data: { id: `${A}_2fa`, userId: A, secret: "s", backupCodes: "b" } });

    const missing = await call("POST", "/api/v1/admin/users/:id/reset-two-factor", { id: A }, { perms: ["users.security"], body: {} });
    expect(missing.status).toBe(422);
    const short = await call("POST", "/api/v1/admin/users/:id/reset-two-factor", { id: A }, { perms: ["users.security"], body: { identityCheck: "ok" } });
    expect(short.status).toBe(422);
    await expect(adminResetTwoFactor(admin(["users.security"]), A, { identityCheck: "   short  " })).rejects.toMatchObject({ code: "identity_check_required" });

    const res = await call(
      "POST",
      "/api/v1/admin/users/:id/reset-two-factor",
      { id: A },
      { perms: ["users.security"], body: { identityCheck: "Video call, matched the last invoice number" }, reason: "lost phone" }
    );
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true, wasEnabled: true });
    const row = await db.auditLog.findFirstOrThrow({ where: { targetId: A, action: "ADMIN_RESET_TWO_FACTOR" } });
    expect(row.metadata).toMatchObject({ identityCheck: "Video call, matched the last invoice number", reason: "lost phone" });
  });
});

describe("Backoffice Step 4.2 — account page", () => {
  test("shows the username change count", async () => {
    const detail = await getAdminUser(admin(["users.read"]), A);
    expect(detail.state.usernameChangeCount).toBe(1);
  });
});
