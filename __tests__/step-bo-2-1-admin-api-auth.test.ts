/**
 * @jest-environment node
 *
 * Backoffice Step 2.1 — admin API authentication.
 * - A token signed with the test key reaches `GET /api/v1/admin/meta`.
 * - Coverage (like rule 14): every `app/api/v1/admin/**` route method declares
 *   `admin:` with the permission `server/admin/routes.ts` lists, and the list
 *   names only catalog permissions.
 * - For every admin route: a token without the permission → 403; a token for
 *   another audience, an expired one, a replayed `jti`, one for another path,
 *   method or body, an unknown key, another issuer, a too-long lifetime → 401.
 * - No token → 401 in every environment, even for a signed-in Klecx ADMIN
 *   account (Backoffice Step 7.2 removed the local cookie path).
 * - An action through a token is audited with `actor_type = ADMIN`.
 */
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env, envSchema } from "@/server/env";
import type { Actor } from "@/server/auth/session";
import { ADMIN_ROUTES } from "@/server/admin/routes";
import { ADMIN_PERMISSIONS, isAdminPermission } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken, type AdminTokenOptions } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";

let mockActor: Actor | null = null;
jest.mock("../server/auth/session", () => {
  const actual = jest.requireActual("../server/auth/session");
  return { ...actual, getActor: jest.fn(async () => mockActor) };
});
jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("test-key-1");
const otherKey = newTestSigningKey("test-key-other");
const sfx = Date.now().toString().slice(-7);
const target = `bo21_user_${sfx}`;
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const ALL = [...ADMIN_PERMISSIONS];
const ADMIN_DIR = path.join(process.cwd(), "app/api/v1/admin");

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A sample request per route: concrete path and a valid body. */
function sample(entry: { method: Method; path: string }): { path: string; body?: string } {
  const p = entry.path.replace(":id", target).replace(":key", "documentReview").replace(":job", "prune-job-runs");
  if (entry.path.endsWith("/suspend")) return { path: p, body: JSON.stringify({ reason: "spam reports" }) };
  if (entry.path.endsWith("/freeze-credits")) return { path: p, body: JSON.stringify({ reason: "fraud check" }) };
  if (entry.path.endsWith("/purge-deleted")) return { path: p, body: "{}" };
  // Backoffice Step 4.2.
  if (entry.path.endsWith("/reset-two-factor")) return { path: p, body: JSON.stringify({ identityCheck: "Matched the billing email" }) };
  if (entry.path.endsWith("/rename-username")) return { path: p, body: JSON.stringify({ username: `renamed_${sfx}` }) };
  if (entry.path.endsWith("/features/:key")) return { path: p, body: JSON.stringify({ enabled: true }) };
  // Backoffice Step 5.2.
  if (entry.path.endsWith("/credits/adjust")) return { path: p, body: JSON.stringify({ delta: 1, reason: "support gesture", category: "support_gesture" }) };
  // Backoffice Step 4.5.
  if (entry.method === "PATCH" && entry.path.endsWith("/support-tickets/:id")) return { path: p, body: JSON.stringify({ status: "IN_PROGRESS" }) };
  // Backoffice Step 4.7.
  if (entry.method === "POST" && entry.path.endsWith("/blocked-domains")) {
    return { path: p, body: JSON.stringify({ domain: `bo21-blocked-${sfx}.invalid`, reason: "test block" }) };
  }
  if (entry.method === "DELETE" && entry.path.endsWith("/blocked-domains")) {
    return { path: p, body: JSON.stringify({ domain: `bo21-blocked-${sfx}.invalid` }) };
  }
  // Backoffice Step 4.6.
  if (entry.path.endsWith("/member-limit-grace/extend")) return { path: p, body: JSON.stringify({ days: 7, reason: "support extension" }) };
  if (entry.path.endsWith("/member-limit-grace/restore")) return { path: p, body: JSON.stringify({ reason: "support restore" }) };
  // Backoffice Step 5.1.
  if (entry.path.endsWith("/subscriptions/:id/cancel")) return { path: p, body: JSON.stringify({ when: "period_end" }) };
  if (entry.path.endsWith("/change-plan")) return { path: p, body: JSON.stringify({ plan: "PRO", interval: "month", proration: "none", creditsAction: "none" }) };
  if (entry.path.endsWith("/clear-dispute")) return { path: p, body: JSON.stringify({ status: "ACTIVE" }) };
  if (entry.path.endsWith("/refund-approvals")) return { path: p, body: JSON.stringify({ subscriptionId: "sub-none", amountCents: 499, note: "first purchase" }) };
  // Backoffice Step 5.5.
  if (entry.path.endsWith("/billing-drifts/:id/dismiss")) return { path: p, body: JSON.stringify({ reason: "fixed in Creem" }) };
  // Backoffice Step 6.3.
  if (entry.path.endsWith("/alerts/:id/acknowledge")) return { path: p, body: JSON.stringify({ note: "looking into it" }) };
  if (entry.path.endsWith("/alerts/:id/snooze")) return { path: p, body: JSON.stringify({ hours: 2, reason: "known issue" }) };
  return { path: p };
}

function loadHandler(urlPath: string, method: string): RouteHandler<Record<string, string>> {
  const file = path.join(process.cwd(), "app", urlPath.replace(/:(\w+)/g, "[$1]"), "route.ts");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(file);
  return mod[method];
}

function paramsFor(pattern: string, concrete: string): Record<string, string> {
  const a = pattern.split("/");
  const b = concrete.split("?")[0]!.split("/");
  const out: Record<string, string> = {};
  a.forEach((seg, i) => {
    if (seg.startsWith(":")) out[seg.slice(1)] = b[i]!;
  });
  return out;
}

async function call(
  entry: { method: Method; path: string },
  token: Partial<AdminTokenOptions> | null,
  over: { path?: string; body?: string; headers?: Record<string, string> } = {}
) {
  const s = sample(entry);
  const reqPath = over.path ?? s.path;
  const body = over.body ?? s.body;
  const headers: Record<string, string> = { "content-type": "application/json", ...(over.headers ?? {}) };
  if (token) {
    headers.authorization = `Backoffice ${await signTestAdminToken({
      key,
      audience: AUDIENCE,
      method: entry.method,
      path: reqPath,
      body: s.body,
      perms: ALL,
      ...token,
    })}`;
  }
  const req = new NextRequest(`http://localhost:3000${reqPath}`, {
    method: entry.method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  return loadHandler(entry.path, entry.method)(req, { params: Promise.resolve(paramsFor(entry.path, reqPath)) });
}

async function errorCode(res: Response) {
  return ((await res.json()) as { error?: { code?: string } }).error?.code;
}

const meta = { method: "GET" as const, path: "/api/v1/admin/meta" };
const savedNodeEnv = env.NODE_ENV;

beforeAll(async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  await db.user.create({ data: { id: target, email: `${target}@example.com`, name: "Target", emailVerified: true } });
  await db.creditAccount.create({ data: { userId: target } });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  mutableEnv.NODE_ENV = savedNodeEnv;
  await db.featureFlag.deleteMany({ where: { key: "documentReview" } });
  await db.blockedEmailDomain.deleteMany({ where: { domain: `bo21-blocked-${sfx}.invalid` } });
  await db.auditLog.deleteMany({
    where: {
      OR: [
        { targetId: target },
        { targetId: "documentReview", adminId: "adm_bo21" },
        { targetId: `bo21-blocked-${sfx}.invalid` },
      ],
    },
  });
  await db.session.deleteMany({ where: { userId: target } });
  await db.creditAccount.deleteMany({ where: { userId: target } });
  await db.user.deleteMany({ where: { id: target } });
});

beforeEach(() => {
  mockActor = null;
  mutableEnv.NODE_ENV = savedNodeEnv;
  resetInMemoryRateLimits();
});

describe("Backoffice Step 2.1 — GET /api/v1/admin/meta", () => {
  test("a token signed with the test key reaches it", async () => {
    const res = await call(meta, { perms: [] });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.environment).toBe(AUDIENCE);
    expect(data.permissions).toEqual(ALL);
    expect(data.routes).toEqual(ADMIN_ROUTES.map((r) => ({ ...r })));
  });

  test("without the keys configured, every admin call is 401", async () => {
    mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
    try {
      const res = await call(meta, {});
      expect(res.status).toBe(401);
      expect(await errorCode(res)).toBe("admin_token_invalid");
    } finally {
      mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
    }
  });
});

describe("Backoffice Step 2.1 — coverage", () => {
  function routeFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return routeFiles(full);
      return e.name === "route.ts" ? [full] : [];
    });
  }

  test("every admin route method declares admin: with the listed permission", () => {
    const found: { method: string; path: string; permission: string | null }[] = [];
    for (const file of routeFiles(ADMIN_DIR)) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(file);
      const urlPath =
        "/" +
        path
          .relative(path.join(process.cwd(), "app"), path.dirname(file))
          .split(path.sep)
          .map((seg) => seg.replace(/^\[(\w+)\]$/, ":$1"))
          .join("/");
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        const handler = mod[method] as RouteHandler<unknown> | undefined;
        if (!handler) continue;
        expect({ route: `${method} ${urlPath}`, admin: handler.adminPermission ?? "MISSING" }).toEqual({
          route: `${method} ${urlPath}`,
          admin: expect.any(String),
        });
        found.push({ method, path: urlPath, permission: handler.adminPermission === "any" ? null : handler.adminPermission! });
      }
    }
    const sort = (l: { method: string; path: string }[]) => [...l].sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
    expect(sort(found)).toEqual(sort(ADMIN_ROUTES.map((r) => ({ ...r }))));
  });

  test("the listed permissions are all in the catalog", () => {
    for (const r of ADMIN_ROUTES) if (r.permission) expect(isAdminPermission(r.permission)).toBe(true);
  });
});

const guarded = ADMIN_ROUTES.filter((r) => r.permission !== null);

describe("Backoffice Step 2.1 — refusals on every admin route", () => {
  test.each(guarded.map((r) => [`${r.method} ${r.path}`, r] as const))("%s: token without the permission → 403", async (_l, r) => {
    const res = await call(r, { perms: ALL.filter((p) => p !== r.permission) });
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("admin_permission_missing");
  });

  const bad: [string, (r: (typeof ADMIN_ROUTES)[number]) => Partial<AdminTokenOptions> | { over: Parameters<typeof call>[2]; token: Partial<AdminTokenOptions> }][] = [
    ["another audience", () => ({ audience: "klecx-production" })],
    ["expired", () => ({ iat: Math.floor(Date.now() / 1000) - 200 })],
    ["issued in the future", () => ({ iat: Math.floor(Date.now() / 1000) + 120 })],
    ["lifetime over 60 s", () => ({ lifetime: 600 })],
    ["another issuer", () => ({ issuer: "someone-else" })],
    ["an unknown key", () => ({ key: otherKey })],
    ["signed by another key under a known kid", () => ({ key: { ...otherKey, kid: key.kid } })],
    ["another path", () => ({ path: "/api/v1/admin/users/someone-else/suspend" })],
    ["another method", (r) => ({ method: r.method === "GET" ? "POST" : "GET" })],
    ["another body", () => ({ token: {}, over: { body: JSON.stringify({ reason: "different body", enabled: false }) } })],
  ];

  for (const [label, make] of bad) {
    // GET requests can't carry a body.
    const routes = label === "another body" ? ADMIN_ROUTES.filter((r) => r.method !== "GET") : ADMIN_ROUTES;
    test.each(routes.map((r) => [`${r.method} ${r.path}`, r] as const))(`%s: ${label} → 401`, async (_l, r) => {
      const m = make(r);
      const res = "over" in m ? await call(r, m.token, m.over) : await call(r, m);
      expect(res.status).toBe(401);
      expect(await errorCode(res)).toBe("admin_token_invalid");
    });
  }

  test.each(ADMIN_ROUTES.map((r) => [`${r.method} ${r.path}`, r] as const))("%s: a replayed jti → 401", async (_l, r) => {
    const jti = `replay-${r.method}-${r.path}-${sfx}`;
    // The first use may succeed or fail on its own merits (e.g. the test drill throws a 500).
    await call(r, { jti, perms: [] });
    const res = await call(r, { jti, perms: [] });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe("admin_token_invalid");
  });

  test("a write without a body hash → 401", async () => {
    const res = await call({ method: "POST", path: "/api/v1/admin/users/:id/unsuspend" }, { bh: null });
    expect(res.status).toBe(401);
  });

  test("a malformed or non-Backoffice Authorization → 401", async () => {
    mutableEnv.NODE_ENV = "production";
    const r = await call(meta, null, { headers: { authorization: "Backoffice not-a-jwt" } });
    expect(r.status).toBe(401);
    const bearer = await call(meta, null, { headers: { authorization: "Bearer abc" } });
    expect(bearer.status).toBe(401);
  });
});

describe("Backoffice Step 7.2 — no cookie path", () => {
  const cookieAdmin: Actor = { userId: "u_admin", role: "ADMIN", sessionId: "s", email: "a@example.com" };

  test.each(["production", "development", "test"] as const)(
    "%s: a signed-in Klecx ADMIN account without a token → 401 on every admin route",
    async (nodeEnv) => {
      mutableEnv.NODE_ENV = nodeEnv;
      mockActor = cookieAdmin;
      for (const r of ADMIN_ROUTES) {
        const res = await call(r, null);
        expect({ route: `${r.method} ${r.path}`, status: res.status }).toEqual({ route: `${r.method} ${r.path}`, status: 401 });
        expect(await errorCode(res)).toBe("admin_token_invalid");
      }
    }
  );

  test("the session is never even read on an admin route", async () => {
    mockActor = cookieAdmin;
    const { getActor } = jest.requireMock("../server/auth/session") as { getActor: jest.Mock };
    getActor.mockClear();
    expect((await call(meta, null)).status).toBe(401);
    expect((await call(meta, { perms: [] })).status).toBe(200);
    expect(getActor).not.toHaveBeenCalled();
  });

  test("the code keeps no cookie fallback", () => {
    const route = fs.readFileSync(path.join(process.cwd(), "server/http/route.ts"), "utf8");
    const actor = fs.readFileSync(path.join(process.cwd(), "server/admin/actor.ts"), "utf8");
    expect(route).not.toMatch(/devCookieAdmin|dev-cookie/);
    expect(actor).not.toMatch(/devCookieAdmin|source: "token" \| "dev-cookie"/);
  });
});

describe("Backoffice Step 2.1 — actions through a token", () => {
  test("suspend and unsuspend are audited as the backoffice admin", async () => {
    const suspend = ADMIN_ROUTES.find((r) => r.path.endsWith("/suspend"))!;
    const res = await call(
      suspend,
      { perms: ["users.moderate"], adminId: "adm_bo21", email: "staff@vyraxity.example", rid: "bo-req-1", reason: "AUP report #12" },
      { headers: { "idempotency-key": "idem-bo21-1" } }
    );
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ suspendedAt: expect.any(String), creditsFrozen: false });
    const row = await db.auditLog.findFirstOrThrow({ where: { targetId: target, action: "ADMIN_SUSPEND_USER" } });
    expect(row).toMatchObject({
      actorType: "ADMIN",
      userId: null,
      adminId: "adm_bo21",
      adminEmail: "staff@vyraxity.example",
      metadata: {
        reason: "spam reports",
        freezeCredits: false,
        backofficeRequestId: "bo-req-1",
        idempotencyKey: "idem-bo21-1",
      },
    });

    const unsuspend = ADMIN_ROUTES.find((r) => r.path.endsWith("/unsuspend"))!;
    const res2 = await call(unsuspend, { perms: ["users.moderate"], adminId: "adm_bo21", reason: "appeal accepted" });
    expect(res2.status).toBe(200);
    expect(await db.user.findUniqueOrThrow({ where: { id: target }, select: { suspendedAt: true } })).toEqual({ suspendedAt: null });
    const row2 = await db.auditLog.findFirstOrThrow({ where: { targetId: target, action: "ADMIN_UNSUSPEND_USER" } });
    expect(row2).toMatchObject({ actorType: "ADMIN", adminId: "adm_bo21", metadata: { reason: "appeal accepted" } });
  });

  test("a feature pause records the backoffice admin", async () => {
    const put = ADMIN_ROUTES.find((r) => r.path.endsWith("/features/:key"))!;
    const body = JSON.stringify({ enabled: false, reason: "drill" });
    const res = await call(put, { perms: ["features.manage"], adminId: "adm_bo21", body }, { body });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toMatchObject({ key: "documentReview", enabled: false, paused: { reason: "drill", byAdminId: "adm_bo21", byUserId: null } });
    const resume = await call(put, { perms: ["features.manage"], adminId: "adm_bo21" });
    expect(resume.status).toBe(200);
    expect(await db.auditLog.count({ where: { adminId: "adm_bo21", targetId: "documentReview", actorType: "ADMIN" } })).toBe(2);
  });
});

describe("Backoffice Step 2.1 — environment", () => {
  const base = {
    NODE_ENV: "test",
    APP_URL: "http://localhost:3000",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/testdb",
    BETTER_AUTH_SECRET: "test-auth-secret-min-32-chars-long!",
    GEMINI_API_KEY: "test-gemini-key",
    RESEND_API_KEY: `re_${"fixture"}`, // not a real key
    EMAIL_FROM: "onboarding@resend.dev",
  };
  const parse = (extra: Record<string, string>) => envSchema.safeParse({ ...base, ...extra });

  test("public keys and the audience are optional", () => {
    const r = parse({});
    expect(r.success && r.data.BACKOFFICE_PUBLIC_KEYS).toBeUndefined();
  });

  test("accepts a JSON array of public JWKs and a known audience", () => {
    const r = parse({
      BACKOFFICE_PUBLIC_KEYS: JSON.stringify([key.publicJwk, otherKey.publicJwk]),
      BACKOFFICE_AUDIENCE: "klecx-preview",
    });
    expect(r.success).toBe(true);
    expect(r.success && r.data.BACKOFFICE_PUBLIC_KEYS?.map((k) => k.kid)).toEqual(["test-key-1", "test-key-other"]);
  });

  test.each([
    ["not JSON", "{oops"],
    ["not an array", JSON.stringify(key.publicJwk)],
    ["a private key (d)", JSON.stringify([{ ...key.publicJwk, d: "x".repeat(43) }])],
    ["another curve", JSON.stringify([{ ...key.publicJwk, crv: "X25519" }])],
    ["no kid", JSON.stringify([{ kty: "OKP", crv: "Ed25519", x: key.publicJwk.x }])],
    ["duplicate kids", JSON.stringify([key.publicJwk, { ...otherKey.publicJwk, kid: key.kid }])],
  ])("refuses %s", (_l, value) => {
    expect(parse({ BACKOFFICE_PUBLIC_KEYS: value }).success).toBe(false);
  });

  test("refuses an unknown audience", () => {
    expect(parse({ BACKOFFICE_AUDIENCE: "klecx-staging" }).success).toBe(false);
  });
});

afterEach(() => resetAdminJtisForTesting());
