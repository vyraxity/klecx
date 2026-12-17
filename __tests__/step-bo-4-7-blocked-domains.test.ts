/**
 * @jest-environment node
 *
 * Backoffice Step 4.7 — blocked sign-up email domains (`ADMIN_CONSOLE.md` §10).
 * - Domain normalization and validation.
 * - `isBlockedEmail()` checks the built-in list and `blocked_email_domains`
 *   (including subdomains), caches the table for 60 s, and falls back to the
 *   built-in list if the table cannot be read (so a table outage never blocks
 *   legitimate sign-ups).
 * - Better Auth sign-up (`auth.api.signUpEmail`) refuses domains from the table
 *   (and their subdomains) with `DISPOSABLE_EMAIL`, allows them after removal,
 *   and allows normal sign-ups even during a table outage.
 * - `GET|POST|DELETE /api/v1/admin/blocked-domains` require `signups.manage`,
 *   enforce duplicates/built-in rules, invalidate the cache, and write
 *   `ADMIN_ADD_BLOCKED_DOMAIN` / `ADMIN_REMOVE_BLOCKED_DOMAIN` audit rows.
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { auth } from "@/server/auth/auth";
import {
  BLOCKED_DOMAIN_CACHE_MS,
  BLOCKED_DOMAIN_RETRY_MS,
  DISPOSABLE_EMAIL_DOMAINS,
  resetBlockedDomainsCacheForTesting,
  invalidateBlockedDomainsCache,
  isBlockedEmail,
  isDisposableEmail,
  normalizeBlockedDomain,
} from "@/server/auth/disposable-email";
import {
  addBlockedDomain,
  listBlockedDomains,
  removeBlockedDomain,
} from "@/server/services/admin-blocked-domains";
import { GET, POST, DELETE } from "@/app/api/v1/admin/blocked-domains/route";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { AdminActor } from "@/server/admin/actor";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});

const sfx = Date.now().toString().slice(-7);
const D1 = `throwaway-${sfx}.invalid`;
const D2 = `spambox-${sfx}.invalid`;
const D3 = `signup-test-${sfx}.invalid`;
const D4 = `retry-${sfx}.invalid`;
const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo47-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

const adminWithPerm: AdminActor = {
  kind: "admin",
  source: "token",
  adminId: `adm_bo47_${sfx}`,
  email: "trust@klecx.test",
  perms: new Set(["signups.manage"]),
  requestId: `req_bo47_${sfx}`,
  reason: "Abuse wave from throwaway inbox",
  idempotencyKey: `idem_bo47_${sfx}`,
};

const adminWithoutPerm: AdminActor = {
  ...adminWithPerm,
  perms: new Set(["users.read"]),
};

async function callRoute(
  method: "GET" | "POST" | "DELETE",
  perms: string[],
  body?: unknown,
  reason?: string
) {
  const path = "/api/v1/admin/blocked-domains";
  const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path,
    body: bodyStr,
    perms,
    adminId: adminWithPerm.adminId!,
    email: adminWithPerm.email,
    reason,
  });
  const req = new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Backoffice ${token}`,
      ...(method !== "GET" ? { "idempotency-key": `idem_${Math.random().toString(36).slice(2)}` } : {}),
    },
    ...(bodyStr !== undefined ? { body: bodyStr } : {}),
  });
  const handler = method === "GET" ? GET : method === "POST" ? POST : DELETE;
  return handler(req, { params: Promise.resolve({}) });
}

beforeAll(() => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.blockedEmailDomain.deleteMany({ where: { domain: { in: [D1, D2, D3, D4] } } });
  await db.auditLog.deleteMany({ where: { targetId: { in: [D1, D2, D3, D4] } } });
  await db.user.deleteMany({ where: { email: { endsWith: `@${D3}` } } });
  await db.user.deleteMany({ where: { email: `outage-${sfx}@example.com` } });
  invalidateBlockedDomainsCache();
});

beforeEach(async () => {
  resetInMemoryRateLimits();
  resetBlockedDomainsCacheForTesting();
  await db.blockedEmailDomain.deleteMany({ where: { domain: { in: [D1, D2, D3, D4] } } });
});

describe("Backoffice Step 4.7 — domain normalization and built-in checks", () => {
  it("normalizes valid domains and rejects invalid inputs", () => {
    expect(normalizeBlockedDomain("  Example.COM ")).toBe("example.com");
    expect(normalizeBlockedDomain("sub.mail-host.co.uk")).toBe("sub.mail-host.co.uk");

    expect(normalizeBlockedDomain("")).toBeNull();
    expect(normalizeBlockedDomain("localhost")).toBeNull();
    expect(normalizeBlockedDomain("user@example.com")).toBeNull();
    expect(normalizeBlockedDomain("https://example.com")).toBeNull();
    expect(normalizeBlockedDomain("-bad.com")).toBeNull();
    expect(normalizeBlockedDomain("bad-.com")).toBeNull();
    expect(normalizeBlockedDomain("a..b.com")).toBeNull();
    expect(normalizeBlockedDomain("127.0.0.1")).toBeNull();
    expect(normalizeBlockedDomain("a.b")).toBeNull();
  });

  it("matches built-in domains and their subdomains synchronously and asynchronously", async () => {
    expect(isDisposableEmail("a@mailinator.com")).toBe(true);
    expect(isDisposableEmail("a@sub.yopmail.com")).toBe(true);
    expect(isDisposableEmail("a@notmailinator.com")).toBe(false);

    expect(await isBlockedEmail("a@mailinator.com")).toBe(true);
    expect(await isBlockedEmail("a@sub.yopmail.com")).toBe(true);
    expect(await isBlockedEmail("a@gmail.com")).toBe(false);
  });
});

describe("Backoffice Step 4.7 — table lookup, 60 s cache, and outage fallback", () => {
  it("blocks table domains and their subdomains, caches for 60 s, and refreshes after TTL", async () => {
    expect(await isBlockedEmail(`u@${D1}`)).toBe(false);

    const findSpy = jest.spyOn(db.blockedEmailDomain, "findMany");
    try {
      // First call populates the cache (1 DB query).
      invalidateBlockedDomainsCache();
      await isBlockedEmail(`u@${D1}`);
      expect(findSpy).toHaveBeenCalledTimes(1);

      // Direct DB insert behind the cache: still cached within 60 s.
      await db.blockedEmailDomain.create({
        data: { domain: D1, reason: "direct insert", addedByAdminId: "adm_1" },
      });
      expect(await isBlockedEmail(`u@${D1}`)).toBe(false);
      expect(findSpy).toHaveBeenCalledTimes(1);

      // Advance clock past BLOCKED_DOMAIN_CACHE_MS: cache refreshes and blocks domain + subdomain.
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(Date.now() + BLOCKED_DOMAIN_CACHE_MS + 1_000);
      try {
        expect(await isBlockedEmail(`u@${D1}`)).toBe(true);
        expect(await isBlockedEmail(`u@mail.${D1}`)).toBe(true);
        expect(await isBlockedEmail(`u@not${D1}`)).toBe(false);
        expect(findSpy).toHaveBeenCalledTimes(2);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      findSpy.mockRestore();
    }
  });

  it("falls back to the built-in list on a table outage so normal sign-ups are not blocked", async () => {
    const findSpy = jest
      .spyOn(db.blockedEmailDomain, "findMany")
      .mockRejectedValueOnce(new Error("connection refused"));
    try {
      invalidateBlockedDomainsCache();
      // Built-in list still blocks without even hitting the DB.
      expect(await isBlockedEmail("spam@mailinator.com")).toBe(true);
      expect(findSpy).toHaveBeenCalledTimes(0);

      // Normal domain triggers DB read, DB fails, falls back to built-in list → allowed.
      expect(await isBlockedEmail("legit@example.com")).toBe(false);
      expect(findSpy).toHaveBeenCalledTimes(1);
    } finally {
      findSpy.mockRestore();
    }
  });
});

describe("Backoffice Step 4.7 — review fixes: outage keeps the last list, retries after 10 s", () => {
  it("keeps the domains it already knew during an outage and doesn't read the table on every call", async () => {
    await db.blockedEmailDomain.create({ data: { domain: D1, reason: "known", addedByAdminId: "adm_1" } });
    expect(await isBlockedEmail(`u@${D1}`)).toBe(true);

    const start = Date.now();
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(start + BLOCKED_DOMAIN_CACHE_MS + 1_000);
    const findSpy = jest.spyOn(db.blockedEmailDomain, "findMany").mockRejectedValue(new Error("db outage"));
    try {
      // Cache expired, the table fails: the last known list still blocks D1.
      expect(await isBlockedEmail(`u@${D1}`)).toBe(true);
      expect(await isBlockedEmail("legit@example.com")).toBe(false);
      expect(findSpy).toHaveBeenCalledTimes(1);

      // Within the retry delay: no new read.
      nowSpy.mockReturnValue(start + BLOCKED_DOMAIN_CACHE_MS + 1_000 + BLOCKED_DOMAIN_RETRY_MS - 1_000);
      expect(await isBlockedEmail(`u@${D1}`)).toBe(true);
      expect(findSpy).toHaveBeenCalledTimes(1);

      // After it: tries again.
      nowSpy.mockReturnValue(start + BLOCKED_DOMAIN_CACHE_MS + 1_000 + BLOCKED_DOMAIN_RETRY_MS + 1_000);
      expect(await isBlockedEmail(`u@${D1}`)).toBe(true);
      expect(findSpy).toHaveBeenCalledTimes(2);
    } finally {
      findSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });
});

describe("Backoffice Step 4.7 — review fixes: parent domains and retries", () => {
  it("refuses a subdomain of a built-in or already blocked domain", async () => {
    await expect(
      addBlockedDomain(adminWithPerm, { domain: "inbox.mailinator.com", reason: "covered already" })
    ).rejects.toMatchObject({ status: 409, code: "domain_already_built_in" });

    await addBlockedDomain({ ...adminWithPerm, idempotencyKey: `idem_parent_${sfx}` }, { domain: D1, reason: "parent" });
    await expect(
      addBlockedDomain({ ...adminWithPerm, idempotencyKey: `idem_child_${sfx}` }, { domain: `mail.${D1}`, reason: "child" })
    ).rejects.toMatchObject({ status: 409, code: "domain_already_blocked" });
  });

  it("answers a retry with the same idempotency key with the first result", async () => {
    const actor = { ...adminWithPerm, idempotencyKey: `idem_retry_add_${sfx}` };
    const first = await addBlockedDomain(actor, { domain: D4, reason: "retry test" });
    expect(await addBlockedDomain(actor, { domain: D4, reason: "retry test" })).toEqual(first);
    // Another key is a new request: already blocked.
    await expect(
      addBlockedDomain({ ...adminWithPerm, idempotencyKey: `idem_other_${sfx}` }, { domain: D4, reason: "again" })
    ).rejects.toMatchObject({ status: 409, code: "domain_already_blocked" });

    const remover = { ...adminWithPerm, idempotencyKey: `idem_retry_del_${sfx}` };
    expect(await removeBlockedDomain(remover, { domain: D4 })).toEqual({ ok: true, domain: D4 });
    expect(await removeBlockedDomain(remover, { domain: D4 })).toEqual({ ok: true, domain: D4 });
    await expect(
      removeBlockedDomain({ ...adminWithPerm, idempotencyKey: `idem_other_del_${sfx}` }, { domain: D4 })
    ).rejects.toMatchObject({ status: 404, code: "domain_not_found" });
    expect(await db.auditLog.count({ where: { targetId: D4 } })).toBe(2);
  });
});

describe("Backoffice Step 4.7 — sign-up enforcement", () => {
  it("refuses sign-up from a table-blocked domain and its subdomain, and allows after removal", async () => {
    await addBlockedDomain(adminWithPerm, { domain: D3, reason: "Temporary inbox service" });

    // Exact domain refused
    let err: unknown;
    try {
      await auth.api.signUpEmail({
        body: { email: `person@${D3}`, password: "ValidPassword123!", name: "Test Person" },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ body: { code: "DISPOSABLE_EMAIL" } });

    // Subdomain refused
    let subErr: unknown;
    try {
      await auth.api.signUpEmail({
        body: { email: `person@inbox.${D3}`, password: "ValidPassword123!", name: "Test Person" },
      });
    } catch (e) {
      subErr = e;
    }
    expect(subErr).toMatchObject({ body: { code: "DISPOSABLE_EMAIL" } });
    expect(await db.user.count({ where: { email: { endsWith: `@${D3}` } } })).toBe(0);

    // Removing the domain invalidates the cache immediately so sign-up succeeds
    await removeBlockedDomain(adminWithPerm, { domain: D3 });
    const res = await auth.api.signUpEmail({
      body: { email: `person@${D3}`, password: "ValidPassword123!", name: "Test Person" },
    });
    expect(res.user.email).toBe(`person@${D3}`);
  });

  it("does not block normal sign-ups when the blocked_email_domains table is unreachable", async () => {
    const findSpy = jest
      .spyOn(db.blockedEmailDomain, "findMany")
      .mockRejectedValueOnce(new Error("db outage"));
    try {
      invalidateBlockedDomainsCache();
      const res = await auth.api.signUpEmail({
        body: { email: `outage-${sfx}@example.com`, password: "ValidPassword123!", name: "Outage Test" },
      });
      expect(res.user.email).toBe(`outage-${sfx}@example.com`);
    } finally {
      findSpy.mockRestore();
    }
  });
});

describe("Backoffice Step 4.7 — admin service and HTTP routes", () => {
  it("refuses callers without signups.manage", async () => {
    await expect(listBlockedDomains(adminWithoutPerm)).rejects.toMatchObject({
      status: 403,
      code: "admin_permission_missing",
    });
    await expect(
      addBlockedDomain(adminWithoutPerm, { domain: D1, reason: "spam" })
    ).rejects.toMatchObject({ status: 403, code: "admin_permission_missing" });
    await expect(removeBlockedDomain(adminWithoutPerm, { domain: D1 })).rejects.toMatchObject({
      status: 403,
      code: "admin_permission_missing",
    });

    const res = await callRoute("GET", ["users.read"]);
    expect(res.status).toBe(403);
  });

  it("supports GET, POST and DELETE end to end with audit logs and validation", async () => {
    // POST adds domain
    const postRes = await callRoute("POST", ["signups.manage"], {
      domain: `  ${D2.toUpperCase()}  `,
      reason: "Fake free-credit sign-ups",
    });
    expect(postRes.status).toBe(200);
    const { data: created } = await postRes.json();
    expect(created).toMatchObject({
      domain: D2,
      reason: "Fake free-credit sign-ups",
      addedByAdminId: adminWithPerm.adminId,
    });

    // Duplicate POST → 409 domain_already_blocked
    const dupRes = await callRoute("POST", ["signups.manage"], {
      domain: D2,
      reason: "Duplicate attempt",
    });
    expect(dupRes.status).toBe(409);
    expect((await dupRes.json()).error.code).toBe("domain_already_blocked");

    // Built-in domain POST → 409 domain_already_built_in
    const builtInPost = await callRoute("POST", ["signups.manage"], {
      domain: "mailinator.com",
      reason: "Already built in",
    });
    expect(builtInPost.status).toBe(409);
    expect((await builtInPost.json()).error.code).toBe("domain_already_built_in");

    // Invalid domain POST → 400 invalid_domain
    const invalidPost = await callRoute("POST", ["signups.manage"], {
      domain: "user@example.com",
      reason: "Not a domain",
    });
    expect(invalidPost.status).toBe(400);
    expect((await invalidPost.json()).error.code).toBe("invalid_domain");

    // GET lists the new domain and the built-in list
    const getRes = await callRoute("GET", ["signups.manage"]);
    expect(getRes.status).toBe(200);
    const { data: list } = await getRes.json();
    expect(list.items.some((i: { domain: string }) => i.domain === D2)).toBe(true);
    expect(list.builtIn.length).toBe(DISPOSABLE_EMAIL_DOMAINS.size);
    expect(list.builtIn).toContain("mailinator.com");

    // DELETE built-in → 409 domain_built_in
    const builtInDel = await callRoute("DELETE", ["signups.manage"], { domain: "mailinator.com" }, "cannot remove");
    expect(builtInDel.status).toBe(409);
    expect((await builtInDel.json()).error.code).toBe("domain_built_in");

    // DELETE removes domain and records audit row with reason
    const delRes = await callRoute("DELETE", ["signups.manage"], { domain: D2 }, "False positive");
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).data).toEqual({ ok: true, domain: D2 });

    // DELETE again → 404 domain_not_found
    const missingDel = await callRoute("DELETE", ["signups.manage"], { domain: D2 }, "Already gone");
    expect(missingDel.status).toBe(404);
    expect((await missingDel.json()).error.code).toBe("domain_not_found");

    // Audit rows written for add and remove
    const audits = await db.auditLog.findMany({
      where: { targetId: D2 },
      orderBy: { createdAt: "asc" },
    });
    expect(audits.map((a) => a.action)).toEqual([
      "ADMIN_ADD_BLOCKED_DOMAIN",
      "ADMIN_REMOVE_BLOCKED_DOMAIN",
    ]);
    expect(audits[0]!.actorType).toBe("ADMIN");
    expect(audits[0]!.adminId).toBe(adminWithPerm.adminId);
    expect(audits[1]!.metadata).toMatchObject({ domain: D2, reason: "False positive" });
  });
});
