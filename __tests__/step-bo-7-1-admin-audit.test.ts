/**
 * @jest-environment node
 *
 * Backoffice Step 7.1 — every admin write is audited (guide A7 rule 5).
 * - `route({ admin })` fails (in tests) a successful write through a token
 *   that wrote no `audit_logs` row; a write marked unchanged, or a replay
 *   whose first call wrote the row (same idempotency key), passes.
 * - Outside tests it never fails the request: it logs the route instead.
 * - The write routes no other test calls successfully with a token are called
 *   here, each checked by the same guard and for its row.
 *   `npm run check:admin-audit` lists any write route no test covers.
 */
import path from "path";
import { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { log } from "@/server/log";
import { route } from "@/server/http/route";
import { adminAuditData, markAdminWriteUnchanged } from "@/server/admin/actor";
import { uuidV7LowerBound } from "@/server/admin/audit-check";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo71-key");
const sfx = Date.now().toString().slice(-7);
const ADMIN_ID = `adm_bo71_${sfx}`;
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const ALL = [...ADMIN_PERMISSIONS];
const savedNodeEnv = env.NODE_ENV;
const person = `bo71_user_${sfx}`;
const deleted = `bo71_deleted_${sfx}`;

async function call(
  handler: RouteHandler<Record<string, string>>,
  method: string,
  reqPath: string,
  opts: { body?: string; params?: Record<string, string>; idempotencyKey?: string; reason?: string } = {}
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Backoffice ${await signTestAdminToken({
      key,
      audience: AUDIENCE,
      method,
      path: reqPath,
      body: opts.body,
      perms: ALL,
      adminId: ADMIN_ID,
      ...(opts.reason ? { reason: opts.reason } : {}),
    })}`,
  };
  if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
  const req = new NextRequest(`http://localhost:3000${reqPath}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
  return handler(req, { params: Promise.resolve(opts.params ?? {}) });
}

function load(file: string, method: string): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app/api/v1/admin", file, "route.ts"))[method];
}

async function rowsOf(action: string, targetId: string | null) {
  return db.auditLog.findMany({ where: { adminId: ADMIN_ID, action, targetId, actorType: "ADMIN" } });
}

beforeAll(async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  await db.user.create({ data: { id: person, email: `${person}@example.com`, name: "Person", emailVerified: true } });
  await db.creditAccount.create({ data: { userId: person } });
  await db.user.create({
    data: { id: deleted, email: `${deleted}@example.com`, name: "Gone", emailVerified: true, deletedAt: new Date() },
  });
  await db.accountDeletion.create({
    data: { userId: deleted, purgeAfter: new Date(Date.now() + 30 * 86_400_000), restoreTokenHash: `bo71-hash-${sfx}` },
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  mutableEnv.NODE_ENV = savedNodeEnv;
  await db.auditLog.deleteMany({ where: { adminId: ADMIN_ID } });
  await db.memberLimitGrace.deleteMany({ where: { ownerId: person } });
  await db.accountDeletion.deleteMany({ where: { userId: deleted } });
  await db.creditAccount.deleteMany({ where: { userId: { in: [person, deleted] } } });
  await db.user.deleteMany({ where: { id: { in: [person, deleted] } } });
});

beforeEach(() => {
  mutableEnv.NODE_ENV = savedNodeEnv;
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
});

describe("Backoffice Step 7.1 — the audit guard in route()", () => {
  const body = z.object({ audit: z.boolean(), unchanged: z.boolean().optional() });
  const probe = route({
    admin: "users.moderate",
    body,
    handler: async ({ admin, body: b }) => {
      if (b.unchanged) markAdminWriteUnchanged(admin);
      else if (b.audit) await db.auditLog.create({ data: adminAuditData(admin, "BO71_PROBE", person) });
      return { ok: true };
    },
  }) as RouteHandler<Record<string, string>>;
  const readProbe = route({ admin: "users.read", handler: async () => ({ ok: true }) }) as RouteHandler<
    Record<string, string>
  >;

  test("an audited write answers 200", async () => {
    const res = await call(probe, "POST", "/api/v1/admin/bo71-probe", { body: JSON.stringify({ audit: true }) });
    expect(res.status).toBe(200);
  });

  test("a write without an audit row fails in tests (500)", async () => {
    const res = await call(probe, "POST", "/api/v1/admin/bo71-probe", { body: JSON.stringify({ audit: false }) });
    expect(res.status).toBe(500);
  });

  test("a write marked unchanged needs no row", async () => {
    const res = await call(probe, "POST", "/api/v1/admin/bo71-probe", {
      body: JSON.stringify({ audit: false, unchanged: true }),
    });
    expect(res.status).toBe(200);
  });

  test("a replay with the same idempotency key finds the first call's row", async () => {
    const idempotencyKey = `bo71-idem-${sfx}`;
    const first = await call(probe, "POST", "/api/v1/admin/bo71-probe", { body: JSON.stringify({ audit: true }), idempotencyKey });
    expect(first.status).toBe(200);
    const again = await call(probe, "POST", "/api/v1/admin/bo71-probe", { body: JSON.stringify({ audit: false }), idempotencyKey });
    expect(again.status).toBe(200);
  });

  test("another admin's row doesn't count", async () => {
    await db.auditLog.create({
      data: { actorType: "ADMIN", adminId: `${ADMIN_ID}_other`, adminEmail: "x@example.com", action: "BO71_OTHER", targetId: person },
    });
    const res = await call(probe, "POST", "/api/v1/admin/bo71-probe", { body: JSON.stringify({ audit: false }) });
    expect(res.status).toBe(500);
    await db.auditLog.deleteMany({ where: { adminId: `${ADMIN_ID}_other` } });
  });

  test("reads are not checked", async () => {
    const res = await call(readProbe, "GET", "/api/v1/admin/bo71-read");
    expect(res.status).toBe(200);
  });

  test("outside tests a missing row is logged, never a failed request", async () => {
    const spy = jest.spyOn(log, "error");
    mutableEnv.NODE_ENV = "development";
    try {
      const res = await call(probe, "POST", "/api/v1/admin/bo71-probe", { body: JSON.stringify({ audit: false }) });
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ adminId: ADMIN_ID }),
        "admin write not audited"
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("UUID v7 lower bound sorts like the ids written at that time", async () => {
    const before = uuidV7LowerBound(Date.now() - 1000);
    const row = await db.auditLog.create({
      data: { actorType: "ADMIN", adminId: ADMIN_ID, adminEmail: "x@example.com", action: "BO71_ORDER", targetId: person },
    });
    expect(row.id >= before).toBe(true);
    expect(row.id < uuidV7LowerBound(Date.now() + 60_000)).toBe(true);
  });
});

describe("Backoffice Step 7.1 — write routes not covered by the other admin tests", () => {
  test("freeze and unfreeze credits", async () => {
    const freeze = await call(load("users/[id]/freeze-credits", "POST"), "POST", `/api/v1/admin/users/${person}/freeze-credits`, {
      body: JSON.stringify({ reason: "fraud check" }),
      params: { id: person },
    });
    expect(freeze.status).toBe(200);
    expect(await rowsOf("ADMIN_FREEZE_CREDITS", person)).toHaveLength(1);
    const unfreeze = await call(load("users/[id]/unfreeze-credits", "POST"), "POST", `/api/v1/admin/users/${person}/unfreeze-credits`, {
      params: { id: person },
      reason: "check done",
    });
    expect(unfreeze.status).toBe(200);
    expect(await rowsOf("ADMIN_UNFREEZE_CREDITS", person)).toHaveLength(1);
  });

  test("reset the username-change limit", async () => {
    const res = await call(load("users/[id]/reset-username-limit", "POST"), "POST", `/api/v1/admin/users/${person}/reset-username-limit`, {
      params: { id: person },
      reason: "support request",
    });
    expect(res.status).toBe(200);
    expect((await db.auditLog.count({ where: { adminId: ADMIN_ID, targetId: person, action: { contains: "USERNAME" } } }))).toBe(1);
  });

  test("restore collaborators after an enforced grace", async () => {
    await db.memberLimitGrace.create({
      data: { ownerId: person, limit: 0, graceEndsAt: new Date(Date.now() - 86_400_000), enforcedAt: new Date() },
    });
    const res = await call(
      load("users/[id]/member-limit-grace/restore", "POST"),
      "POST",
      `/api/v1/admin/users/${person}/member-limit-grace/restore`,
      { body: JSON.stringify({ reason: "plan upgraded" }), params: { id: person } }
    );
    expect(res.status).toBe(200);
    expect(await rowsOf("ADMIN_RESTORE_MEMBER_LIMIT", person)).toHaveLength(1);
  });

  test("erase a deleted account now", async () => {
    const res = await call(load("users/[id]/purge-deleted", "POST"), "POST", `/api/v1/admin/users/${deleted}/purge-deleted`, {
      body: JSON.stringify({ force: true }),
      params: { id: deleted },
      reason: "verified erasure request",
    });
    expect(res.status).toBe(200);
    expect(await rowsOf("ADMIN_PURGE_DELETED_ACCOUNT", deleted)).toHaveLength(1);
  });

  test("the monitoring test error is audited before it fails on purpose", async () => {
    const res = await call(load("monitoring/test-error", "POST"), "POST", "/api/v1/admin/monitoring/test-error", {
      body: "",
      reason: "drill",
    });
    expect(res.status).toBe(500);
    expect(await rowsOf("ADMIN_MONITORING_TEST_ERROR", null)).toHaveLength(1);
  });
});
