/**
 * @jest-environment node
 *
 * Backoffice Step 4.5 — support tickets (admin API).
 * - list (`support.read`): oldest first by default, filters by status, topic
 *   and person, cursor pages, counts per status; the email masked without
 *   `users.pii`; no message text.
 * - detail (`support.read`): the message, known diagnostics only, 10-minute
 *   screenshot links, the person's plan, the refund check on billing topics.
 * - status (`support.manage`): changes it, audits `ADMIN_SET_TICKET_STATUS`,
 *   the person's own list (Settings → Support) shows it; same status = no-op.
 * - refused without the permission.
 */
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { listMySupportTickets } from "@/server/services/support";
import { ADMIN_SCREENSHOT_LINK_SECONDS, pickDiagnostics } from "@/server/services/admin-support";

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo45-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = Date.now().toString().slice(-7);
const U = `bo45_u_${sfx}`;
const TOPIC_A = `bo45a_${sfx}`; // unique topics keep this test's rows apart from others'
const ALL = [...ADMIN_PERMISSIONS];
const NO_PII = ALL.filter((p) => p !== "users.pii");
const T1 = `bo45_t1_${sfx}`;
const T2 = `bo45_t2_${sfx}`;
const T3 = `bo45_t3_${sfx}`;
const TB = `bo45_tb_${sfx}`;

function handler(pattern: string, method: string): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", pattern.replace(/:(\w+)/g, "[$1]"), "route.ts"))[method];
}

async function call(method: "GET" | "PATCH", pattern: string, params: Record<string, string>, opts: { query?: string; body?: unknown; perms?: string[] } = {}) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, n: string) => params[n]!) + (opts.query ? `?${opts.query}` : "");
  const raw = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path: urlPath,
    body: method === "GET" ? undefined : raw,
    perms: opts.perms ?? ALL,
    adminId: "adm_bo45",
    email: "support@vyraxity.example",
    reason: "ticket triage",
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

const list = (query: string, perms?: string[]) => call("GET", "/api/v1/admin/support-tickets", {}, { query, perms });
const detail = (id: string, perms?: string[]) => call("GET", "/api/v1/admin/support-tickets/:id", { id }, { perms });
const setStatus = (id: string, status: string, perms?: string[]) =>
  call("PATCH", "/api/v1/admin/support-tickets/:id", { id }, { body: { status }, perms });

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  await db.user.create({ data: { id: U, email: `jane.${sfx}@example.com`, name: "Jane", emailVerified: true } });
  const base = Date.now() - 3 * 86_400_000;
  await db.supportTicket.createMany({
    data: [
      { id: T1, userId: U, email: `jane.${sfx}@example.com`, topic: TOPIC_A, message: "First request text", createdAt: new Date(base) },
      { id: T2, userId: null, email: `anon.${sfx}@example.com`, topic: TOPIC_A, message: "Signed-out request", createdAt: new Date(base + 1000) },
      { id: T3, userId: U, email: `jane.${sfx}@example.com`, topic: TOPIC_A, message: "Third", status: "RESOLVED", createdAt: new Date(base + 2000) },
      {
        id: TB,
        userId: U,
        email: `jane.${sfx}@example.com`,
        topic: "billing",
        message: "Please refund me",
        diagnostics: { appVersion: "1.2.3", userAgent: "Mozilla/5.0", language: "en", hasActiveSession: true, workspaceTitle: "Secret" },
      },
    ],
  });
  await db.supportAttachment.create({
    data: { ticketId: T1, providerId: `klecx/test/support/${T1}/a`, mime: "image/png", bytes: 1234, width: 800, height: 600 },
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.supportTicket.deleteMany({ where: { id: { in: [T1, T2, T3, TB] } } });
  await db.auditLog.deleteMany({ where: { adminId: "adm_bo45" } });
  await db.user.deleteMany({ where: { id: U } });
});

beforeEach(() => resetInMemoryRateLimits());

describe("Backoffice Step 4.5 — support ticket list", () => {
  test("oldest first, counts per status, no message text, full email with users.pii", async () => {
    const res = await list(`topic=${TOPIC_A}`);
    expect(res.status).toBe(200);
    const items = res.data.items as Record<string, unknown>[];
    expect(items.map((i) => i.id)).toEqual([T1, T2, T3]);
    expect(items[0]).toMatchObject({ userId: U, email: `jane.${sfx}@example.com`, emailMasked: false, screenshotCount: 1, status: "OPEN" });
    expect(items[1]).toMatchObject({ userId: null });
    expect(JSON.stringify(res.data)).not.toContain("request text");
    expect(res.data.counts).toEqual({ OPEN: 2, IN_PROGRESS: 0, RESOLVED: 1, CLOSED: 0 });
  });

  test("status, person and order filters, and cursor pages", async () => {
    const open = await list(`topic=${TOPIC_A}&status=OPEN&order=newest`);
    expect((open.data.items as { id: string }[]).map((i) => i.id)).toEqual([T2, T1]);
    const mine = await list(`userId=${U}`);
    expect((mine.data.items as { id: string }[]).map((i) => i.id).sort()).toEqual([T1, T3, TB].sort());
    const p1 = await list(`topic=${TOPIC_A}&limit=2`);
    expect((p1.data.items as unknown[]).length).toBe(2);
    expect(p1.data.nextCursor).toBe(T2);
    const p2 = await list(`topic=${TOPIC_A}&limit=2&cursor=${T2}`);
    expect((p2.data.items as { id: string }[]).map((i) => i.id)).toEqual([T3]);
    expect(p2.data.nextCursor).toBeNull();
    expect((await list(`topic=${TOPIC_A}&cursor=nope`)).code).toBe("invalid_cursor");
  });

  test("without users.pii the email is masked", async () => {
    const res = await list(`topic=${TOPIC_A}`, NO_PII);
    const first = (res.data.items as Record<string, unknown>[])[0]!;
    expect(first.email).toBe("j•••@e•••.com");
    expect(first.emailMasked).toBe(true);
  });

  test("refused without support.read", async () => {
    const res = await list("", ALL.filter((p) => p !== "support.read"));
    expect(res.status).toBe(403);
    expect(res.code).toBe("admin_permission_missing");
  });
});

describe("Backoffice Step 4.5 — one ticket", () => {
  test("message, screenshots as 10-minute links, person summary; no refund check outside billing", async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await detail(T1);
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ id: T1, message: "First request text", topic: TOPIC_A, refund: null, diagnostics: null });
    const shots = res.data.screenshots as { url: string; width: number }[];
    expect(shots).toHaveLength(1);
    expect(shots[0]!.width).toBe(800);
    const params = new URL(shots[0]!.url).searchParams;
    const exp = Number(params.get("expires_at") ?? params.get("expires"));
    expect(exp - before).toBeGreaterThanOrEqual(ADMIN_SCREENSHOT_LINK_SECONDS - 5);
    expect(exp - before).toBeLessThanOrEqual(ADMIN_SCREENSHOT_LINK_SECONDS + 5);
    expect(res.data.person).toMatchObject({ id: U, deleted: false, suspended: false, effectivePlan: expect.any(String), subscription: null });
  });

  test("billing: the refund check is attached (null without a subscription); diagnostics only known keys", async () => {
    const res = await detail(TB);
    expect(res.status).toBe(200);
    expect(res.data.refund).toBeNull();
    expect(res.data.diagnostics).toMatchObject({ appVersion: "1.2.3", userAgent: "Mozilla/5.0", hasActiveSession: true, build: null });
    expect(JSON.stringify(res.data)).not.toContain("Secret");
  });

  test("a signed-out request has no person; unknown ticket → 404", async () => {
    expect((await detail(T2)).data.person).toBeNull();
    expect((await detail("nope")).status).toBe(404);
  });

  test("pickDiagnostics ignores non-objects", () => {
    expect(pickDiagnostics(null)).toBeNull();
    expect(pickDiagnostics([1, 2])).toBeNull();
    expect(pickDiagnostics({ language: 5 })?.language).toBeNull();
  });
});

describe("Backoffice Step 4.5 — status", () => {
  test("changes the status, audits it, and the person's Settings → Support list shows it", async () => {
    const res = await setStatus(T1, "IN_PROGRESS");
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ id: T1, status: "IN_PROGRESS", previousStatus: "OPEN", changed: true });
    const audit = await db.auditLog.findFirst({ where: { adminId: "adm_bo45", action: "ADMIN_SET_TICKET_STATUS" } });
    expect(audit).toMatchObject({ actorType: "ADMIN", targetId: U });
    expect(audit?.metadata).toMatchObject({ ticketId: T1, previousStatus: "OPEN", status: "IN_PROGRESS", reason: "ticket triage" });
    const mine = await listMySupportTickets(U);
    expect(mine.find((t) => t.id === T1)?.status).toBe("IN_PROGRESS");
  });

  test("the same status again writes nothing", async () => {
    const before = await db.auditLog.count({ where: { adminId: "adm_bo45" } });
    const res = await setStatus(T1, "IN_PROGRESS");
    expect(res.data.changed).toBe(false);
    expect(await db.auditLog.count({ where: { adminId: "adm_bo45" } })).toBe(before);
  });

  test("a signed-out request's change is audited without a person", async () => {
    await setStatus(T2, "CLOSED");
    const audit = await db.auditLog.findFirst({ where: { adminId: "adm_bo45", action: "ADMIN_SET_TICKET_STATUS", targetId: null } });
    expect(audit?.metadata).toMatchObject({ ticketId: T2, status: "CLOSED" });
  });

  test("refused without support.manage, and for an unknown status or ticket", async () => {
    const refused = await setStatus(T1, "RESOLVED", ALL.filter((p) => p !== "support.manage"));
    expect(refused.status).toBe(403);
    expect((await db.supportTicket.findUnique({ where: { id: T1 } }))?.status).toBe("IN_PROGRESS");
    expect((await setStatus(T1, "DONE")).status).toBe(422);
    expect((await setStatus("nope", "RESOLVED")).status).toBe(404);
  });
});
