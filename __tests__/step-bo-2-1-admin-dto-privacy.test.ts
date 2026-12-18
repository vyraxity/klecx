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
const ALLOWED: Record<string, string[]> = {
  // Backoffice Step 4.1: the IP reveal shows sessions' IP address and browser,
  // only with `users.ip.request` and a token carrying an approved reveal of
  // that person (guide A3), and is audited `ADMIN_VIEWED_IPS`.
  "GET /api/v1/admin/users/:id/sign-in-ips": ["items.[].ipAddress", "items.[].userAgent"],
  // Backoffice Step 4.5: a support ticket is what the person wrote **to
  // support** (guide A4, `support.read`), including the browser they chose to
  // send with the support form's diagnostics.
  "GET /api/v1/admin/support-tickets/:id": ["diagnostics.userAgent"],
  // Backoffice Step 5.4: dispute evidence pack includes sign-in IP addresses
  // ONLY when the token carries an approved reveal for that person (`ipSubject`
  // + `approvalId`) and `users.ip.request`; otherwise every `ipAddress` is null.
  "GET /api/v1/admin/subscriptions/:id/dispute-evidence": ["signIns.[].ipAddress"],
};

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
const ticketId = `bo21p_ticket_${sfx}`;
const subscriptionId = `bo21p_sub_${sfx}`;
const billingEventId = `bo21p_evt_${sfx}`;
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

let jobRunId = "";

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  // Seed data the GET routes read: a user with content, a paused feature, an alert, and cost rollups.
  await db.user.create({ data: { id: userId, email: `${userId}@example.com`, name: "Privacy", emailVerified: true } });
  await db.creditAccount.create({ data: { id: accountId, userId, allowancePlan: "LITE" } });
  await db.subscription.create({
    data: {
      id: subscriptionId,
      userId,
      plan: "LITE",
      interval: "month",
      status: "DISPUTED",
      providerCustomerId: `cus_${sfx}`,
      providerSubscriptionId: `sub_${sfx}`,
    },
  });
  await db.workspace.create({ data: { id: `${userId}_ws`, ownerId: userId, title: "Secret workspace title" } });
  // Step 4.1: a session (IP reveal) and an audit row whose metadata holds content.
  await db.session.create({
    data: { id: `${userId}_s`, userId, token: `${userId}_tok`, expiresAt: new Date(Date.now() + 86_400_000), ipAddress: "203.0.113.9", userAgent: "Mozilla/5.0" },
  });
  await db.auditLog.create({
    data: { userId, action: "workspace.renamed", targetId: `${userId}_ws`, metadata: { workspaceId: `${userId}_ws`, title: "Secret workspace title" } },
  });
  // Step 4.5: a support ticket (its message is allowed: it was written to support).
  await db.supportTicket.create({
    data: {
      id: ticketId,
      userId,
      email: `${userId}@example.com`,
      topic: "billing",
      message: "Please refund my last payment",
      diagnostics: { userAgent: "Mozilla/5.0", language: "en", workspaceTitle: "Secret workspace title" },
    },
  });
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
  // Step 4.4: an erased-account row (the user itself isn't deleted: only the
  // lists need a row) and an export with a stored file whose name must not leave.
  await db.accountDeletion.create({
    data: { userId, purgeAfter: new Date(), purgedAt: new Date(), restoreTokenHash: `privacy:${userId}`, lastErrorCode: null },
  });
  await db.dataExport.create({
    data: { userId, status: "READY", storageId: `klecx/exports/${userId}/secret-file`, bytes: 10, finishedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) },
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
  // Step 5.3: a checkout and a billing event whose payload names the buyer.
  await db.billingCheckout.create({ data: { id: `${userId}_co`, userId, plan: "LITE", interval: "month" } });
  await db.billingEvent.create({
    data: {
      id: billingEventId,
      provider: "creem",
      providerEventId: `evt_bo21p_${sfx}`,
      type: "checkout.completed",
      status: "PROCESSED",
      userId,
      payload: {
        id: `evt_bo21p_${sfx}`,
        eventType: "checkout.completed",
        object: { id: "ch_1", request_id: `${userId}_co`, customer: { id: "cust_1", email: `${userId}@example.com`, name: "Privacy" } },
      },
    },
  });
  // Step 4.6: a collaborator-limit grace period for the seeded user.
  await db.memberLimitGrace.upsert({
    where: { ownerId: userId },
    create: { ownerId: userId, limit: 2, graceEndsAt: new Date(Date.now() + 7 * 86_400_000) },
    update: {},
  });
  // Step 6.5: a read-aloud cache entry (holds no text).
  await db.speechCache.upsert({
    where: { key: `bo21p_speech_${sfx}`.padEnd(64, "0") },
    create: {
      key: `bo21p_speech_${sfx}`.padEnd(64, "0"),
      provider: "natural",
      modelId: "gemini-3.8-flash-lite-tts",
      voiceId: "Achird",
      chars: 42,
      seconds: 3.1,
      storageId: `klecx/dev/speech/${`bo21p_speech_${sfx}`.padEnd(64, "0")}`,
      mime: "audio/mpeg",
      bytes: 18432,
    },
    update: {},
  });
  // Step 6.4: a job run whose counter is called "messages" (reap-ask-messages): sent as data, never as a key.
  jobRunId = (
    await db.jobRun.create({
      data: { job: "reap-ask-messages", status: "SUCCEEDED", startedAt: new Date(), finishedAt: new Date(), result: { messages: 1, questions: 0 } },
    })
  ).id;
  // Step 6.2: a plan-limit hit row for the seeded user.
  await db.usageLimitHit.upsert({
    where: { userId_kind_day: { userId, kind: "SEARCH_CAP", day: todayUtc } },
    create: { userId, kind: "SEARCH_CAP", day: todayUtc, count: 3, firstAt: new Date(), lastAt: new Date() },
    update: {},
  });
});

afterAll(async () => {
  await db.jobRun.deleteMany({ where: { id: jobRunId } });
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.speechCache.deleteMany({ where: { key: `bo21p_speech_${sfx}`.padEnd(64, "0") } });
  await db.usageLimitHit.deleteMany({ where: { userId } });
  await db.memberLimitGrace.deleteMany({ where: { ownerId: userId } });
  await db.billingEvent.deleteMany({ where: { id: billingEventId } });
  await db.costDailyUserBreakdown.deleteMany({ where: { userId } });
  await db.costDailyAccount.deleteMany({ where: { billedAccountId: accountId } });
  await db.featureFlag.deleteMany({ where: { key: "voiceInput", updatedByAdminId: "adm_privacy" } });
  await db.auditLog.deleteMany({ where: { adminId: "adm_privacy", targetId: "voiceInput" } });
  await db.auditLog.deleteMany({ where: { targetId: userId } });
  await db.monitoringAlert.deleteMany({ where: { key: `privacy_${sfx}` } });
  await db.supportTicket.deleteMany({ where: { id: ticketId } });
  await db.subscription.deleteMany({ where: { id: subscriptionId } });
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
      const id = r.path.includes("/support-tickets/")
        ? ticketId
        : r.path.includes("/billing-events/")
          ? billingEventId
          : r.path.includes("/subscriptions/")
            ? subscriptionId
            : userId;
      let urlPath = r.path.replace(":id", id).replace(":key", "ai").replace(":job", "reap-ask-messages");
      if (r.path.endsWith("/users/search")) urlPath += `?q=${userId}`;
      if (r.path.endsWith("/users/purged")) urlPath += "?since=2000-01-01T00:00:00.000Z";
      const token = await signTestAdminToken({
        key,
        audience: AUDIENCE,
        method: "GET",
        path: urlPath,
        perms: [...ADMIN_PERMISSIONS],
        // The IP reveal needs an approved reveal of this person (Step 4.1).
        ...(r.path.endsWith("/sign-in-ips") ? { ipSubject: userId, approvalId: "apr_privacy" } : {}),
      });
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
