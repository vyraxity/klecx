/**
 * @jest-environment node
 *
 * Backoffice Step 4.4 — deletions and data exports (admin API):
 * - `GET /deletions?status=` (`users.deletion`): pending / purged / failed;
 * - `POST /users/:id/restore { identityCheck }` (`users.deletion`): what the
 *   restore link does, audited `ADMIN_RESTORE_ACCOUNT`, the person emailed;
 *   refused after an erase was attempted, after the erase date, once erased;
 * - a failed erase keeps its error code; a successful one clears it;
 * - `GET /users/purged?since=` (`users.read`): ids of erased accounts;
 * - `GET /users/:id/exports`, `POST /exports/:id/rerun`,
 *   `POST /users/:id/exports/allow-extra` (`exports.manage`).
 */
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { sendEmail } from "@/server/email/send";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { ApiError } from "@/server/http/errors";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import { setStorageProvider } from "@/server/storage/provider";
import { MockStorageProvider } from "@/server/storage/mock";
import type { RouteHandler } from "@/server/http/route";
import type { AdminActor } from "@/server/admin/actor";
import type { Actor } from "@/server/auth/session";
import {
  adminPurgeDeletedAccount,
  purgeErrorCode,
  restoreAccount,
} from "@/server/services/account-deletion";
import { requestDataExport } from "@/server/services/data-export";
import { listDeletions } from "@/server/services/admin-deletions";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});
// The rerun's background build isn't what's tested here.
jest.mock("../server/services/data-export", () => {
  const actual = jest.requireActual("../server/services/data-export");
  return { ...actual, buildDataExport: jest.fn(async () => undefined) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo44-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = `${Date.now().toString().slice(-7)}${Math.random().toString(36).slice(2, 5)}`;
const PENDING = `bo44_p_${sfx}`;
const FAILED = `bo44_f_${sfx}`;
const PURGED = `bo44_x_${sfx}`;
const LATE = `bo44_l_${sfx}`;
const LIVE = `bo44_v_${sfx}`;
const SELF = `bo44_s_${sfx}`;
const ALL = [PENDING, FAILED, PURGED, LATE, LIVE, SELF];
const ADMIN_ID = `adm_bo44_${sfx}`;
const DAY = 86_400_000;
const NOTE = "Matched the billing email and the last four digits of the card";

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
  opts: { perms: string[]; body?: unknown; reason?: string; query?: string }
) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, k: string) => params[k]!) + (opts.query ? `?${opts.query}` : "");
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

async function makeUser(id: string, deleted: boolean) {
  await db.user.create({ data: { id, email: `${id}@example.com`, name: id, emailVerified: true, ...(deleted ? { deletedAt: new Date() } : {}) } });
}

async function makeDeletion(userId: string, data: { purgeAfter?: Date; purgedAt?: Date; lastErrorCode?: string; lastAttemptAt?: Date }) {
  await db.accountDeletion.create({
    data: { userId, purgeAfter: data.purgeAfter ?? new Date(Date.now() + 10 * DAY), restoreTokenHash: `bo44:${userId}`, ...data },
  });
}

const selfActor = (): Actor => ({ userId: SELF, sessionId: `${SELF}_sess`, sessionCreatedAt: new Date() }) as unknown as Actor;

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  for (const id of [PENDING, FAILED, PURGED, LATE]) await makeUser(id, true);
  await makeUser(LIVE, false);
  await makeUser(SELF, false);
  await makeDeletion(PENDING, {});
  await makeDeletion(FAILED, { purgeAfter: new Date(Date.now() - DAY), lastErrorCode: "storage_error", lastAttemptAt: new Date() });
  await makeDeletion(PURGED, { purgeAfter: new Date(Date.now() - 2 * DAY), purgedAt: new Date() });
  await makeDeletion(LATE, { purgeAfter: new Date(Date.now() - 1000) });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  setStorageProvider(null);
  await db.auditLog.deleteMany({ where: { OR: [{ targetId: { in: ALL } }, { userId: { in: ALL } }] } });
  await db.user.deleteMany({ where: { id: { in: ALL } } });
});

beforeEach(() => {
  resetInMemoryRateLimits();
  (sendEmail as jest.Mock).mockClear();
});

describe("Backoffice Step 4.4 — deletions list", () => {
  test("filters by status and answers ids, dates and error codes only", async () => {
    const collect = async (status: string) => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { items: { userId: string }[]; nextCursor: string | null } = await listDeletions(admin(["users.deletion"]), {
          status: status as "pending",
          ...(cursor ? { cursor } : {}),
        });
        ids.push(...page.items.map((i) => i.userId));
        cursor = page.nextCursor;
      } while (cursor);
      return ids;
    };
    const pending = await collect("pending");
    expect(pending).toEqual(expect.arrayContaining([PENDING, LATE]));
    expect(pending).not.toContain(FAILED);
    expect(await collect("failed")).toContain(FAILED);
    expect(await collect("purged")).toContain(PURGED);

    const res = await call("GET", "/api/v1/admin/deletions", {}, { perms: ["users.deletion"], query: "status=failed" });
    expect(res.status).toBe(200);
    const row = (res.data as { items: Record<string, unknown>[] }).items.find((i) => i.userId === FAILED)!;
    expect(Object.keys(row).sort()).toEqual(["lastAttemptAt", "lastErrorCode", "purgeAfter", "purgedAt", "requestedAt", "status", "userId"]);
    expect(row).toMatchObject({ status: "failed", lastErrorCode: "storage_error" });
  });

  test("refused without users.deletion", async () => {
    const res = await call("GET", "/api/v1/admin/deletions", {}, { perms: ["users.read", "users.erase"] });
    expect(res).toMatchObject({ status: 403, code: "admin_permission_missing" });
  });
});

describe("Backoffice Step 4.4 — restore", () => {
  test("restores like the link, audits the identity check and emails the person", async () => {
    const res = await call("POST", "/api/v1/admin/users/:id/restore", { id: PENDING }, {
      perms: ["users.deletion"],
      body: { identityCheck: NOTE },
      reason: "changed their mind on a call",
    });
    expect(res).toMatchObject({ status: 200, data: { restored: true } });
    expect((await db.user.findUniqueOrThrow({ where: { id: PENDING } })).deletedAt).toBeNull();
    expect(await db.accountDeletion.findUnique({ where: { userId: PENDING } })).toBeNull();
    const row = await db.auditLog.findFirstOrThrow({ where: { targetId: PENDING, action: "ADMIN_RESTORE_ACCOUNT" } });
    expect(row).toMatchObject({
      actorType: "ADMIN",
      adminId: ADMIN_ID,
      metadata: expect.objectContaining({ identityCheck: NOTE, reason: "changed their mind on a call" }),
    });
    expect(sendEmail).toHaveBeenCalledWith("account-restored", `${PENDING}@example.com`, {}, expect.anything());
  });

  test("needs an identity-check note", async () => {
    const res = await call("POST", "/api/v1/admin/users/:id/restore", { id: LATE }, { perms: ["users.deletion"], body: { identityCheck: "ok" } });
    expect(res.status).toBe(422);
    const missing = await call("POST", "/api/v1/admin/users/:id/restore", { id: LATE }, { perms: ["users.deletion"], body: {} });
    expect(missing.status).toBe(422);
  });

  test("refused after an erase attempt, past the erase date, once erased, and for an account that isn't deleted", async () => {
    const perms = ["users.deletion"];
    const body = { identityCheck: NOTE };
    expect(await call("POST", "/api/v1/admin/users/:id/restore", { id: FAILED }, { perms, body })).toMatchObject({ status: 409, code: "purge_started" });
    expect(await call("POST", "/api/v1/admin/users/:id/restore", { id: LATE }, { perms, body })).toMatchObject({ status: 409, code: "restore_window_over" });
    expect(await call("POST", "/api/v1/admin/users/:id/restore", { id: PURGED }, { perms, body })).toMatchObject({ status: 409, code: "account_purged" });
    expect(await call("POST", "/api/v1/admin/users/:id/restore", { id: LIVE }, { perms, body })).toMatchObject({ status: 404 });
    expect(await call("POST", "/api/v1/admin/users/:id/restore", { id: LATE }, { perms: ["users.read", "users.erase"], body })).toMatchObject({
      status: 403,
      code: "admin_permission_missing",
    });
  });

  test("the emailed link refuses an account whose erase was attempted", async () => {
    const id = `bo44_t_${sfx}`;
    ALL.push(id);
    await makeUser(id, true);
    const token = "bo44-restore-token-value-long-enough";
    const { createHash } = await import("node:crypto");
    await makeDeletion(id, { lastAttemptAt: new Date() });
    await db.accountDeletion.update({ where: { userId: id }, data: { restoreTokenHash: createHash("sha256").update(token).digest("hex") } });
    await expect(restoreAccount(token)).rejects.toMatchObject({ status: 410, code: "restore_link_invalid" });
  });
});

describe("Backoffice Step 4.4 — erase failures", () => {
  test("an admin's erase that fails keeps the error code; a later success clears it", async () => {
    const id = `bo44_e_${sfx}`;
    ALL.push(id);
    await makeUser(id, true);
    await makeDeletion(id, {});
    await db.attachment.create({
      data: { ownerId: id, kind: "IMAGE", status: "READY", providerId: `bo44/${id}`, resourceType: "image", mime: "image/png", bytes: 1, originalName: "a.png" },
    });
    class Failing extends MockStorageProvider {
      override async delete(): Promise<boolean> {
        throw Object.assign(new Error("storage down"), { code: "storage_unavailable" });
      }
    }
    setStorageProvider(new Failing());
    await expect(adminPurgeDeletedAccount(admin(["users.erase"]), id, true)).rejects.toThrow("storage down");
    expect(await db.accountDeletion.findUniqueOrThrow({ where: { userId: id } })).toMatchObject({ lastErrorCode: "storage_unavailable", purgedAt: null });

    setStorageProvider(new MockStorageProvider());
    await expect(adminPurgeDeletedAccount(admin(["users.erase"]), id, true)).resolves.toEqual({ purged: true });
    const done = await db.accountDeletion.findUniqueOrThrow({ where: { userId: id } });
    expect(done.lastErrorCode).toBeNull();
    expect(done.purgedAt).not.toBeNull();
  });

  test("a refusal (not due) isn't recorded as a failure", async () => {
    await expect(adminPurgeDeletedAccount(admin(["users.erase"]), LATE.replace("_l_", "_none_"), false)).rejects.toMatchObject({ status: 404 });
    expect(purgeErrorCode(new ApiError(409, "purge_not_due", "x"))).toBe("purge_not_due");
    expect(purgeErrorCode(new Error("plain"))).toBe("Error");
    expect(purgeErrorCode(Object.assign(new Error("x"), { code: "has spaces and more" }))).toBe("Error");
  });
});

describe("Backoffice Step 4.4 — erased ids", () => {
  test("lists accounts erased since a time, ids only", async () => {
    const since = new Date(Date.now() - DAY).toISOString();
    const res = await call("GET", "/api/v1/admin/users/purged", {}, { perms: ["users.read"], query: `since=${encodeURIComponent(since)}` });
    expect(res.status).toBe(200);
    const items = (res.data as { items: { id: string; purgedAt: string }[] }).items;
    expect(items.map((i) => i.id)).toContain(PURGED);
    expect(items.map((i) => i.id)).not.toContain(PENDING);
    expect(Object.keys(items[0]!).sort()).toEqual(["id", "purgedAt"]);
    const later = await call("GET", "/api/v1/admin/users/purged", {}, { perms: ["users.read"], query: `since=${encodeURIComponent(new Date(Date.now() + DAY).toISOString())}` });
    expect((later.data as { items: unknown[] }).items).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: PURGED })]));
  });

  test("needs a valid since", async () => {
    expect((await call("GET", "/api/v1/admin/users/purged", {}, { perms: ["users.read"] })).status).toBe(422);
    expect((await call("GET", "/api/v1/admin/users/purged", {}, { perms: ["users.read"], query: "since=yesterday" })).status).toBe(422);
  });
});

describe("Backoffice Step 4.4 — data exports", () => {
  test("lists exports without links; reruns a failed one; refuses others", async () => {
    const failed = await db.dataExport.create({ data: { userId: SELF, status: "FAILED", errorCode: "build_failed", finishedAt: new Date() } });
    const ready = await db.dataExport.create({
      data: { userId: SELF, status: "READY", storageId: `bo44/exports/${SELF}`, bytes: 1234, filesIncluded: 3, filesSkipped: 1, finishedAt: new Date(), expiresAt: new Date(Date.now() + DAY) },
    });
    const list = await call("GET", "/api/v1/admin/users/:id/exports", { id: SELF }, { perms: ["exports.manage"] });
    expect(list.status).toBe(200);
    const data = list.data as { exports: Record<string, unknown>[]; nextAllowedAt: string | null; extraAllowed: boolean };
    expect(data.extraAllowed).toBe(false);
    expect(data.nextAllowedAt).not.toBeNull(); // the READY one counts
    const readyRow = data.exports.find((e) => e.id === ready.id)!;
    expect(readyRow).toMatchObject({ status: "READY", bytes: 1234, filesIncluded: 3, filesSkipped: 1 });
    expect(readyRow).not.toHaveProperty("storageId");
    expect(data.exports.find((e) => e.id === failed.id)).toMatchObject({ status: "FAILED", errorCode: "build_failed" });

    const rerun = await call("POST", "/api/v1/admin/exports/:id/rerun", { id: failed.id }, { perms: ["exports.manage"], reason: "build failed overnight" });
    expect(rerun.status).toBe(200);
    const created = (rerun.data as { export: { id: string; status: string } }).export;
    expect(created.status).toBe("PENDING");
    expect(created.id).not.toBe(failed.id);
    expect(await db.auditLog.findFirst({ where: { targetId: SELF, action: "ADMIN_RERUN_EXPORT" } })).toMatchObject({
      metadata: expect.objectContaining({ exportId: failed.id, newExportId: created.id, reason: "build failed overnight" }),
    });

    expect(await call("POST", "/api/v1/admin/exports/:id/rerun", { id: ready.id }, { perms: ["exports.manage"] })).toMatchObject({ status: 409, code: "export_not_failed" });
    expect(await call("POST", "/api/v1/admin/exports/:id/rerun", { id: "nope" }, { perms: ["exports.manage"] })).toMatchObject({ status: 404 });
    expect(await call("GET", "/api/v1/admin/users/:id/exports", { id: SELF }, { perms: ["users.read"] })).toMatchObject({ status: 403 });
  });

  test("allow one more: the next request inside the limit goes through once", async () => {
    await expect(requestDataExport(selfActor())).rejects.toMatchObject({ status: 429, code: "export_limit" });
    const res = await call("POST", "/api/v1/admin/users/:id/exports/allow-extra", { id: SELF }, { perms: ["exports.manage"], reason: "first export was empty" });
    expect(res).toMatchObject({ status: 200, data: { extraAllowed: true } });
    const listed = await call("GET", "/api/v1/admin/users/:id/exports", { id: SELF }, { perms: ["exports.manage"] });
    expect((listed.data as { extraAllowed: boolean }).extraAllowed).toBe(true);
    expect(await db.auditLog.findFirst({ where: { targetId: SELF, action: "ADMIN_ALLOW_EXTRA_EXPORT" } })).not.toBeNull();

    await expect(requestDataExport(selfActor())).resolves.toMatchObject({ status: "PENDING" });
    await expect(requestDataExport(selfActor())).rejects.toMatchObject({ status: 429 });
    expect(await db.dataExportAllowance.findUnique({ where: { userId: SELF } })).toBeNull();
  });

  test("not for a deleted account or an unknown one", async () => {
    expect(await call("POST", "/api/v1/admin/users/:id/exports/allow-extra", { id: LATE }, { perms: ["exports.manage"] })).toMatchObject({ status: 409, code: "account_deleted" });
    expect(await call("POST", "/api/v1/admin/users/:id/exports/allow-extra", { id: "nobody" }, { perms: ["exports.manage"] })).toMatchObject({ status: 404 });
  });
});
