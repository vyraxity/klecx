/**
 * @jest-environment node
 *
 * Backoffice Step 4.3 — account access recovery (admin API, `users.security`).
 * - change-email: new address verified, sessions revoked, both addresses
 *   emailed (the old one sees it masked), audit with the identity check and no
 *   email; refuses the same, throwaway and taken addresses, deleted and admin
 *   accounts.
 * - send-password-link: Better Auth's reset token; using it on a Google-only
 *   account creates the password; a failed email leaves no usable link.
 * - remove a sign-in method: never the last one unless a set-password link
 *   goes out in the same call.
 */
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { auth } from "@/server/auth/auth";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { sendEmail } from "@/server/email/send";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});
const sendEmailMock = sendEmail as unknown as jest.Mock;

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo43-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = Date.now().toString().slice(-7);
const P = `bo43_p_${sfx}`; // password + google
const G = `bo43_g_${sfx}`; // google only
const T = `bo43_t_${sfx}`; // holds an address already in use
const D = `bo43_d_${sfx}`; // deleted
const ADM = `bo43_a_${sfx}`; // a Klecx ADMIN account
const IDS = [P, G, T, D, ADM];
const emailOf = (id: string) => `${id}@example.com`;
const ALL = [...ADMIN_PERMISSIONS];
const NO_SECURITY = ALL.filter((p) => p !== "users.security");
const CHECK = "Wrote from the account address; confirmed plan and last payment date";

function handler(pattern: string, method: string): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", pattern.replace(/:(\w+)/g, "[$1]"), "route.ts"))[method];
}

async function call(
  method: "POST" | "DELETE",
  pattern: string,
  params: Record<string, string>,
  body?: unknown,
  perms: string[] = ALL
) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, n: string) => params[n]!);
  const raw = body === undefined ? "" : JSON.stringify(body);
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path: urlPath,
    body: raw,
    perms,
    adminId: "adm_bo43",
    email: "support@vyraxity.example",
    reason: "access recovery ticket",
  });
  const res = await handler(pattern, method)(
    new NextRequest(`http://localhost:3000${urlPath}`, {
      method,
      headers: { authorization: `Backoffice ${token}`, "content-type": "application/json", "idempotency-key": `idem-${Math.random()}` },
      ...(raw ? { body: raw } : {}),
    }),
    { params: Promise.resolve(params) }
  );
  const json = (await res.json()) as { data?: unknown; error?: { code: string } };
  return { status: res.status, data: json.data as Record<string, unknown>, code: json.error?.code };
}

const changeEmail = (id: string, body: unknown, perms?: string[]) =>
  call("POST", "/api/v1/admin/users/:id/change-email", { id }, body, perms);
const sendLink = (id: string, perms?: string[]) =>
  call("POST", "/api/v1/admin/users/:id/send-password-link", { id }, undefined, perms);
const removeMethod = (id: string, provider: string, body: unknown, perms?: string[]) =>
  call("DELETE", "/api/v1/admin/users/:id/sign-in-methods/:provider", { id, provider }, body, perms);

async function seedSession(userId: string) {
  await db.session.create({
    data: { id: `${userId}_s_${Math.random()}`, userId, token: `${userId}_t_${Math.random()}`, expiresAt: new Date(Date.now() + 86_400_000) },
  });
}

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  for (const id of IDS) {
    await db.user.create({
      data: {
        id,
        email: emailOf(id),
        name: id,
        emailVerified: true,
        ...(id === D ? { deletedAt: new Date() } : {}),
        ...(id === ADM ? { role: "ADMIN" } : {}),
      },
    });
  }
  await db.account.createMany({
    data: [
      { id: `${P}_cred`, userId: P, accountId: P, providerId: "credential", password: "hash" },
      { id: `${P}_g`, userId: P, accountId: `g_${P}`, providerId: "google" },
      { id: `${G}_g`, userId: G, accountId: `g_${G}`, providerId: "google" },
    ],
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.auditLog.deleteMany({ where: { targetId: { in: IDS } } });
  await db.verification.deleteMany({ where: { value: { in: IDS } } });
  await db.user.deleteMany({ where: { id: { in: IDS } } });
});

beforeEach(() => {
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
  sendEmailMock.mockClear();
  sendEmailMock.mockImplementation(async () => ({ success: true, id: "mock" }));
});

describe("POST /api/v1/admin/users/:id/change-email", () => {
  test("refuses an admin without users.security, and a missing identity check", async () => {
    expect((await changeEmail(P, { newEmail: "new@example.com", identityCheck: CHECK }, NO_SECURITY)).status).toBe(403);
    expect((await changeEmail(P, { newEmail: "new@example.com" })).status).toBe(422);
    expect((await changeEmail(P, { newEmail: "new@example.com", identityCheck: "short" })).status).toBe(422);
  });

  test("refuses the same, throwaway and taken addresses, unknown, deleted and admin accounts", async () => {
    expect((await changeEmail(P, { newEmail: emailOf(P).toUpperCase(), identityCheck: CHECK })).code).toBe("same_email");
    expect((await changeEmail(P, { newEmail: "x@mailinator.com", identityCheck: CHECK })).code).toBe("DISPOSABLE_EMAIL");
    const taken = await changeEmail(P, { newEmail: emailOf(T).toUpperCase(), identityCheck: CHECK });
    expect([taken.status, taken.code]).toEqual([409, "email_in_use"]);
    expect((await changeEmail(`nope_${sfx}`, { newEmail: "a1@example.com", identityCheck: CHECK })).status).toBe(404);
    expect((await changeEmail(D, { newEmail: "a2@example.com", identityCheck: CHECK })).code).toBe("account_deleted");
    expect((await changeEmail(ADM, { newEmail: "a3@example.com", identityCheck: CHECK })).code).toBe("admin_target");
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("sets the new address as verified, ends every session, emails both, audits without emails", async () => {
    await db.user.update({ where: { id: T }, data: { emailVerified: false } });
    await seedSession(T);
    await seedSession(T);
    const newEmail = `Moved.${sfx}@Example.org`;
    const res = await changeEmail(T, { newEmail, identityCheck: CHECK });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true, revokedSessions: 2 });

    const user = await db.user.findUniqueOrThrow({ where: { id: T } });
    expect(user.email).toBe(newEmail.toLowerCase());
    expect(user.emailVerified).toBe(true);
    expect(await db.session.count({ where: { userId: T } })).toBe(0);

    const calls = sendEmailMock.mock.calls.map((c) => [c[0], c[1], (c[2] as { kind: string }).kind]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ["account-recovery", emailOf(T), "emailChangedOld"],
        ["account-recovery", newEmail.toLowerCase(), "emailChangedNew"],
      ])
    );
    const toOld = sendEmailMock.mock.calls.find((c) => c[1] === emailOf(T))![2] as { newEmail: string };
    expect(toOld.newEmail).toBe("m•••@e•••.org");

    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: T, action: "ADMIN_CHANGE_EMAIL" } });
    expect(audit.actorType).toBe("ADMIN");
    expect(audit.adminId).toBe("adm_bo43");
    expect(audit.metadata).toMatchObject({ identityCheck: CHECK, revokedSessions: 2, reason: "access recovery ticket" });
    expect(JSON.stringify(audit.metadata)).not.toContain("@");
  });
});

describe("POST /api/v1/admin/users/:id/send-password-link", () => {
  test("refused without users.security", async () => {
    expect((await sendLink(G, NO_SECURITY)).status).toBe(403);
  });

  test("a failed email leaves no usable link and changes nothing", async () => {
    sendEmailMock.mockImplementation(async () => ({ success: false, error: "down" }));
    const res = await sendLink(G);
    expect([res.status, res.code]).toEqual([502, "email_failed"]);
    expect(await db.verification.count({ where: { value: G, identifier: { startsWith: "reset-password:" } } })).toBe(0);
    expect(await db.auditLog.count({ where: { targetId: G, action: "ADMIN_SEND_PASSWORD_LINK" } })).toBe(0);
  });

  test("a Google-only account gets a link that creates its password", async () => {
    const res = await sendLink(G);
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ ok: true, hadPassword: false });
    const sent = sendEmailMock.mock.calls.find((c) => c[0] === "account-recovery")!;
    expect(sent[1]).toBe(emailOf(G));
    const data = sent[2] as { kind: string; url: string; hours: number };
    expect(data.kind).toBe("passwordLink");
    expect(data.hours).toBe(1);
    expect(data.url).toContain("callbackURL=%2Fauth%2Freset-password");
    const token = data.url.match(/\/reset-password\/([^?]+)\?/)![1]!;

    await auth.api.resetPassword({ body: { token, newPassword: "a-long-new-password-1" } });
    const cred = await db.account.findFirst({ where: { userId: G, providerId: "credential" } });
    expect(cred?.password).toBeTruthy();
    expect(await db.auditLog.count({ where: { targetId: G, action: "ADMIN_SEND_PASSWORD_LINK" } })).toBe(1);
    // Used once: the same link no longer works.
    await expect(auth.api.resetPassword({ body: { token, newPassword: "another-long-password-2" } })).rejects.toThrow();
    await db.account.deleteMany({ where: { userId: G, providerId: "credential" } });
  });
});

describe("DELETE /api/v1/admin/users/:id/sign-in-methods/:provider", () => {
  test("refuses without users.security, an unknown or unlinked provider", async () => {
    expect((await removeMethod(P, "google", { identityCheck: CHECK }, NO_SECURITY)).status).toBe(403);
    expect((await removeMethod(P, "twitter", { identityCheck: CHECK })).status).toBe(404);
    expect((await removeMethod(P, "github", { identityCheck: CHECK })).status).toBe(404);
    expect((await removeMethod(P, "google", {})).status).toBe(422);
  });

  test("removes Google when a password remains, ends sessions and emails the person", async () => {
    await seedSession(P);
    const res = await removeMethod(P, "google", { identityCheck: CHECK });
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true, provider: "google", passwordLinkSent: false, revokedSessions: 1 });
    expect(await db.account.count({ where: { userId: P, providerId: "google" } })).toBe(0);
    expect(await db.session.count({ where: { userId: P } })).toBe(0);
    expect(sendEmailMock.mock.calls.map((c) => c[2])).toEqual([expect.objectContaining({ kind: "methodRemoved", providerName: "Google" })]);
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: P, action: "ADMIN_REMOVE_SIGN_IN_METHOD" } });
    expect(audit.metadata).toMatchObject({ provider: "google", identityCheck: CHECK, passwordLinkSent: false });
  });

  test("the last method only with a set-password link in the same call", async () => {
    const refused = await removeMethod(G, "google", { identityCheck: CHECK });
    expect([refused.status, refused.code]).toEqual([409, "last_sign_in_method"]);
    expect(await db.account.count({ where: { userId: G, providerId: "google" } })).toBe(1);

    // The link's email fails: nothing is removed.
    sendEmailMock.mockImplementation(async () => ({ success: false, error: "down" }));
    expect((await removeMethod(G, "google", { identityCheck: CHECK, sendPasswordLink: true })).code).toBe("email_failed");
    expect(await db.account.count({ where: { userId: G, providerId: "google" } })).toBe(1);
    sendEmailMock.mockImplementation(async () => ({ success: true, id: "mock" }));
    sendEmailMock.mockClear();

    const res = await removeMethod(G, "google", { identityCheck: CHECK, sendPasswordLink: true });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ passwordLinkSent: true });
    expect(await db.account.count({ where: { userId: G } })).toBe(0);
    expect(sendEmailMock.mock.calls.map((c) => (c[2] as { kind: string }).kind).sort()).toEqual(["methodRemoved", "passwordLink"]);
    expect(await db.verification.count({ where: { value: G, identifier: { startsWith: "reset-password:" } } })).toBe(1);
  });

  test("the password itself can be removed while another method remains", async () => {
    await db.account.create({ data: { id: `${P}_gh`, userId: P, accountId: `gh_${P}`, providerId: "github" } });
    const res = await removeMethod(P, "credential", { identityCheck: CHECK });
    expect(res.status).toBe(200);
    expect(sendEmailMock.mock.calls.map((c) => (c[2] as { kind: string }).kind)).toEqual(["passwordRemoved"]);
    expect(await db.account.count({ where: { userId: P, providerId: "credential" } })).toBe(0);
  });
});
