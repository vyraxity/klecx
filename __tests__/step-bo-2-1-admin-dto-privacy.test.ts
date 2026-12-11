/**
 * @jest-environment node
 *
 * Backoffice Step 2.1 — the admin API never answers with content (Backoffice
 * guide A4). Two checks:
 * - statically: every admin route (except the test-error drill, which only
 *   throws) declares a `response` allow-list, and no key anywhere in those
 *   schemas is a forbidden one;
 * - at runtime: every GET admin route, called with a full-permission token
 *   over seeded data, answers without a forbidden key at any depth.
 * A forbidden key is allowed only where `ALLOWED` names it (with a reason).
 */
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import type { ZodTypeAny } from "zod";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ADMIN_ROUTES } from "@/server/admin/routes";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { adminFeatureListDto, adminMetricsDto } from "@/lib/schemas/admin";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});

/**
 * Keys that would carry what people wrote, or secrets. Compared exactly (data
 * values used as record keys, such as the generation kind `TEXT`, aren't field names).
 */
const FORBIDDEN = [
  "title",
  "content",
  "text",
  "prompt",
  "body",
  "markdown",
  "html",
  "token",
  "tokenHash",
  "secret",
  "password",
  "backupCodes",
  "answer",
  "transcript",
  "instruction",
  "quote",
  "anchorExact",
  "snippet",
  "messages",
  "originalName",
  "ipAddress",
  "userAgent",
];

/**
 * Explicit exceptions: `"<METHOD> <path>": ["dotted.key.path", …]` with the
 * reason. Billing event payloads (`billing.read`) and support ticket messages
 * (`support.read`) will be listed here by the steps that add those routes.
 */
const ALLOWED: Record<string, string[]> = {};

/** Routes that answer no data. */
const NO_RESPONSE = new Set(["POST /api/v1/admin/monitoring/test-error"]);

const key = newTestSigningKey("privacy-key");
const AUDIENCE = "klecx-local";
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

function loadHandler(urlPath: string, method: string): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", urlPath.replace(/:(\w+)/g, "[$1]"), "route.ts"))[method];
}

/** Every object key a zod schema can produce, as dotted paths (`[]` for arrays, `*` for records). */
function schemaKeys(schema: ZodTypeAny, prefix = ""): string[] {
  const def = (schema as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
  switch (def.type) {
    case "object": {
      const shape = def.shape as Record<string, ZodTypeAny>;
      return Object.entries(shape).flatMap(([k, v]) => [`${prefix}${k}`, ...schemaKeys(v, `${prefix}${k}.`)]);
    }
    case "array":
      return schemaKeys(def.element as ZodTypeAny, `${prefix}[].`);
    case "record":
      return schemaKeys(def.valueType as ZodTypeAny, `${prefix}*.`);
    case "nullable":
    case "optional":
    case "default":
    case "readonly":
      return schemaKeys(def.innerType as ZodTypeAny, prefix);
    case "union":
      return (def.options as ZodTypeAny[]).flatMap((o) => schemaKeys(o, prefix));
    default:
      return [];
  }
}

/** Every object key in a JSON value, as dotted paths. */
function valueKeys(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => valueKeys(v, `${prefix}[].`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => [`${prefix}${k}`, ...valueKeys(v, `${prefix}${k}.`)]);
  }
  return [];
}

function forbiddenIn(paths: string[], route: string): string[] {
  const allowed = new Set(ALLOWED[route] ?? []);
  return paths.filter((p) => {
    const last = p.split(".").pop()!;
    return FORBIDDEN.includes(last) && !allowed.has(p);
  });
}

const sfx = Date.now().toString().slice(-7);
const userId = `bo21p_user_${sfx}`;
const accountId = `bo21p_acc_${sfx}`;
const todayUtc = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));

function paramsFor(pattern: string, concrete: string): Record<string, string> {
  const a = pattern.split("/");
  const b = concrete.split("?")[0]!.split("/");
  const out: Record<string, string> = {};
  a.forEach((seg, i) => {
    if (seg.startsWith(":")) out[seg.slice(1)] = b[i]!;
  });
  return out;
}

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  // Seed data the GET routes read: a user with content, a paused feature, an alert, and cost rollups.
  await db.user.create({ data: { id: userId, email: `${userId}@example.com`, name: "Privacy", emailVerified: true } });
  await db.creditAccount.create({ data: { id: accountId, userId, allowancePlan: "LITE" } });
  await db.workspace.create({ data: { id: `${userId}_ws`, ownerId: userId, title: "Secret workspace title" } });
  await db.costDailyAccount.upsert({
    where: { day_billedAccountId: { day: todayUtc, billedAccountId: accountId } },
    create: {
      day: todayUtc,
      billedAccountId: accountId,
      userId,
      payerPlan: "LITE",
      payerInterval: "month",
      calls: 1,
      providerCostMicroUsd: BigInt(1000),
      creditsCharged: BigInt(10),
      listValueMicroUsd: BigInt(20000),
      realizedValueMicroUsd: BigInt(62375),
    },
    update: {},
  });
  await db.costDailyUserBreakdown.upsert({
    where: {
      day_userId_scope_kind_modelKey: {
        day: todayUtc,
        userId,
        scope: "PAID_BY_USER",
        kind: "TEXT",
        modelKey: "text-economy",
      },
    },
    create: {
      day: todayUtc,
      userId,
      scope: "PAID_BY_USER",
      kind: "TEXT",
      modelKey: "text-economy",
      calls: 1,
      failedCalls: 0,
      providerCostMicroUsd: BigInt(1000),
      creditsCharged: BigInt(10),
      listValueMicroUsd: BigInt(20000),
      realizedValueMicroUsd: BigInt(62375),
    },
    update: {},
  });
  await db.featureFlag.upsert({
    where: { key: "voiceInput" },
    create: { key: "voiceInput", reason: "privacy test", updatedByAdminId: "adm_privacy" },
    update: {},
  });
  await db.auditLog.create({
    data: {
      actorType: "ADMIN",
      adminId: "adm_privacy",
      adminEmail: "privacy@example.com",
      action: "FEATURE_PAUSED",
      targetId: "voiceInput",
      metadata: { reason: "privacy test", backofficeRequestId: `req_priv_${sfx}` },
    },
  });
  await db.monitoringAlert.upsert({
    where: { key: `privacy_${sfx}` },
    create: {
      key: `privacy_${sfx}`,
      severity: "warning",
      summary: "provider_errors",
      details: { kind: "provider_errors", values: { failures: 3 } },
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    },
    update: {},
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.costDailyUserBreakdown.deleteMany({ where: { userId } });
  await db.costDailyAccount.deleteMany({ where: { billedAccountId: accountId } });
  await db.featureFlag.deleteMany({ where: { key: "voiceInput", updatedByAdminId: "adm_privacy" } });
  await db.auditLog.deleteMany({ where: { adminId: "adm_privacy", targetId: "voiceInput" } });
  await db.monitoringAlert.deleteMany({ where: { key: `privacy_${sfx}` } });
  await db.workspace.deleteMany({ where: { ownerId: userId } });
  await db.creditAccount.deleteMany({ where: { id: accountId } });
  await db.user.deleteMany({ where: { id: userId } });
});

beforeEach(() => resetInMemoryRateLimits());

describe("Backoffice Step 2.1 — admin answers are allow-listed", () => {
  test.each(ADMIN_ROUTES.map((r) => [`${r.method} ${r.path}`, r] as const))("%s declares a response schema without forbidden keys", (label, r) => {
    const handler = loadHandler(r.path, r.method);
    if (NO_RESPONSE.has(label)) {
      expect(handler.responseSchema).toBeUndefined();
      return;
    }
    expect(handler.responseSchema).toBeDefined();
    expect(forbiddenIn(schemaKeys(handler.responseSchema!), label)).toEqual([]);
  });

  test("the forbidden list itself catches a content key (self-check)", () => {
    expect(forbiddenIn(["items.[].title", "items.[].id"], "x")).toEqual(["items.[].title"]);
    // The schema walker reaches nested objects, records, arrays and nullables.
    const keys = schemaKeys(adminMetricsDto);
    expect(keys).toEqual(expect.arrayContaining(["generations.byKind.*.providerUsd", "daily.[].day", "cost.costToRevenue"]));
    expect(schemaKeys(adminFeatureListDto)).toEqual(expect.arrayContaining(["[].paused.byAdminId"]));
  });

  test.each(ADMIN_ROUTES.filter((r) => r.method === "GET").map((r) => [`${r.method} ${r.path}`, r] as const))(
    "%s answers without forbidden keys",
    async (label, r) => {
      const urlPath = r.path.replace(":id", userId).replace(":key", "ai");
      const token = await signTestAdminToken({ key, audience: AUDIENCE, method: "GET", path: urlPath, perms: [...ADMIN_PERMISSIONS] });
      const res = await loadHandler(r.path, "GET")(
        new NextRequest(`http://localhost:3000${urlPath}`, { headers: { authorization: `Backoffice ${token}` } }),
        { params: Promise.resolve(paramsFor(r.path, urlPath)) }
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(forbiddenIn(valueKeys(body.data), label)).toEqual([]);
      // Nothing the seed wrote as content comes back.
      expect(JSON.stringify(body)).not.toContain("Secret workspace title");
    }
  );

  test("every admin route file is listed in ADMIN_ROUTES (so it is checked here)", () => {
    const count = (dir: string): number =>
      fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) return n + count(full);
        if (e.name !== "route.ts") return n;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const mod = require(full);
        return n + ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((m) => mod[m]).length;
      }, 0);
    expect(count(path.join(process.cwd(), "app/api/v1/admin"))).toBe(ADMIN_ROUTES.length);
  });
});
