/**
 * @jest-environment node
 *
 * Backoffice Step 6.3 — the alerts inbox: states (open, acknowledged, snoozed,
 * cleared), acknowledging stops the emails for an incident, snoozing stops them
 * for a while, a cleared alert that fires again is a new incident, and the
 * admin routes (`alerts.read` / `alerts.manage`, audited).
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { runAlertChecks, ALERT_STALE_MS } from "@/server/monitoring/alerts";
import { acknowledgeAlert, listAdminAlerts, snoozeAlert } from "@/server/services/admin-alerts";
import type { AdminActor } from "@/server/admin/actor";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import { GET as listRoute } from "@/app/api/v1/admin/alerts/route";
import { POST as ackRoute } from "@/app/api/v1/admin/alerts/[id]/acknowledge/route";
import { POST as snoozeRoute } from "@/app/api/v1/admin/alerts/[id]/snooze/route";
import { POST as runRoute } from "@/app/api/v1/admin/alerts/run/route";
import { POST as testErrorRoute } from "@/app/api/v1/admin/monitoring/test-error/route";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock-alert" })) };
});

const key = newTestSigningKey("step-6-3-key");
const AUDIENCE = "klecx-local";
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

// A fixed date far from other suites' data (they use 2001 and 2031): runs only touch alerts seen near their own time.
const NOW = new Date("2041-03-10T12:00:00.000Z");
const H = 60 * 60_000;
const DAY = 24 * H;
const at = (hours: number) => new Date(NOW.getTime() + hours * H);
const sfx = Date.now().toString().slice(-7);
const USER = `bo63_user_${sfx}`;
const ALERT_KEY = `limit_abuse:${USER}:SEARCH_CAP`;
const ADMIN_ID = "adm_63";

const admin: AdminActor = {
  kind: "admin",
  source: "token",
  adminId: ADMIN_ID,
  email: "ops@example.com",
  perms: new Set(["alerts.read", "alerts.manage"]),
  requestId: "req_63",
};

async function seedHits() {
  for (let d = -6; d <= 3; d++) {
    const day = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate() + d));
    await db.usageLimitHit.create({ data: { userId: USER, kind: "SEARCH_CAP", day } });
  }
}

async function clean() {
  await db.usageLimitHit.deleteMany({ where: { userId: USER } });
  await db.monitoringAlert.deleteMany({ where: { key: ALERT_KEY } });
  await db.auditLog.deleteMany({ where: { adminId: ADMIN_ID } });
}

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  await clean();
});

afterAll(async () => {
  await clean();
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
});

beforeEach(() => resetInMemoryRateLimits());

async function signedReq(method: "GET" | "POST", urlPath: string, perms: string[], body?: unknown, reason?: string) {
  const rawBody = body === undefined ? undefined : JSON.stringify(body);
  const token = await signTestAdminToken({ key, audience: AUDIENCE, method, path: urlPath, body: rawBody, perms, reason, adminId: ADMIN_ID });
  const headers: Record<string, string> = { authorization: `Backoffice ${token}` };
  if (rawBody !== undefined) headers["content-type"] = "application/json";
  if (method === "POST") headers["idempotency-key"] = `idem-${Math.random()}`;
  return new NextRequest(`http://localhost:3000${urlPath}`, { method, headers, body: rawBody });
}

async function row() {
  return db.monitoringAlert.findUniqueOrThrow({ where: { key: ALERT_KEY } });
}

describe("Backoffice Step 6.3 — alert lifecycle", () => {
  test("acknowledge stops the emails for this incident; a new incident reopens it; snooze stops them until it ends", async () => {
    await seedHits();

    // Fires and is emailed; open.
    const first = await runAlertChecks(NOW);
    expect(first.firing.map((a) => a.key)).toContain(ALERT_KEY);
    expect(first.emailed).toContain(ALERT_KEY);
    const id = (await row()).id;
    let open = await listAdminAlerts(admin, { state: "open", limit: 200 }, NOW);
    expect(open.items.find((a) => a.id === id)).toMatchObject({ key: ALERT_KEY, kind: "limitAbuse", state: "open", values: { userId: USER } });

    // Acknowledged: no email after the 6-hour quiet period while it keeps firing.
    const ack = await acknowledgeAlert(admin, id, { note: "  looking into it  " }, at(1));
    expect(ack).toMatchObject({ changed: true, alert: { state: "acknowledged", ackNote: "looking into it", acknowledgedByAdminId: ADMIN_ID } });
    expect((await acknowledgeAlert(admin, id, { note: "again" }, at(1))).changed).toBe(false);
    const quiet = await runAlertChecks(at(7));
    expect(quiet.firing.map((a) => a.key)).toContain(ALERT_KEY);
    expect(quiet.emailed).not.toContain(ALERT_KEY);
    expect((await listAdminAlerts(admin, { state: "acknowledged", limit: 200 }, at(7))).items.map((a) => a.id)).toContain(id);
    expect(await db.auditLog.count({ where: { adminId: ADMIN_ID, action: "ADMIN_ACKNOWLEDGE_ALERT" } })).toBe(1);

    // It stops firing: cleared; acknowledging it is refused.
    await db.usageLimitHit.deleteMany({ where: { userId: USER } });
    await runAlertChecks(at(8));
    expect((await row()).clearedAt).toEqual(at(8));
    expect((await listAdminAlerts(admin, { state: "cleared", limit: 200 }, at(8))).items.map((a) => a.id)).toContain(id);
    await expect(acknowledgeAlert(admin, id, { note: "late" }, at(8))).rejects.toMatchObject({ status: 409, code: "alert_cleared" });

    // It fires again: a new incident, open again, emailed (the quiet period has passed).
    await seedHits();
    const again = await runAlertChecks(at(9));
    expect(again.emailed).toContain(ALERT_KEY);
    expect(await row()).toMatchObject({ clearedAt: null, acknowledgedAt: null, ackNote: null, occurrences: 1, firstSeenAt: at(9) });
    open = await listAdminAlerts(admin, { state: "open", limit: 200 }, at(9));
    expect(open.items.map((a) => a.id)).toContain(id);

    // Snoozed for 24 hours: not emailed while it lasts, emailed after.
    const snoozed = await snoozeAlert(admin, id, { hours: 24, reason: "known, fixing tomorrow" }, at(9));
    expect(snoozed.alert).toMatchObject({ state: "snoozed", snoozedUntil: at(33).toISOString(), snoozeReason: "known, fixing tomorrow" });
    expect((await runAlertChecks(at(16))).emailed).not.toContain(ALERT_KEY);
    expect((await runAlertChecks(at(32))).emailed).not.toContain(ALERT_KEY);
    expect((await listAdminAlerts(admin, { state: "snoozed", limit: 200 }, at(32))).items.map((a) => a.id)).toContain(id);
    expect((await runAlertChecks(at(34))).emailed).toContain(ALERT_KEY);
    expect((await listAdminAlerts(admin, { state: "open", limit: 200 }, at(34))).items.map((a) => a.id)).toContain(id);
    expect(await db.auditLog.count({ where: { adminId: ADMIN_ID, action: "ADMIN_SNOOZE_ALERT" } })).toBe(1);

    await expect(snoozeAlert(admin, id, { hours: 73, reason: "too long" }, at(34))).rejects.toMatchObject({ status: 400 });

    // Not seen for two days (the checks stopped): counts as cleared without a run.
    const stale = new Date(at(34).getTime() + ALERT_STALE_MS);
    expect((await listAdminAlerts(admin, { state: "cleared", limit: 200 }, stale)).items.find((a) => a.id === id)?.clearedAt).toBe(at(34).toISOString());
  });
});

describe("Backoffice Step 6.3 — admin routes", () => {
  test("list, acknowledge and snooze through signed requests; permissions enforced", async () => {
    await clean();
    const live = await db.monitoringAlert.create({
      data: { key: ALERT_KEY, severity: "warning", summary: "limitAbuse", details: { kind: "limitAbuse", values: { userId: USER, days: 4, nested: { no: 1 } } } },
    });

    const noPerm = await listRoute(await signedReq("GET", "/api/v1/admin/alerts", ["metrics.read"]), { params: Promise.resolve({}) });
    expect(noPerm.status).toBe(403);
    const list = await listRoute(await signedReq("GET", "/api/v1/admin/alerts?state=open&limit=200", ["alerts.read"]), { params: Promise.resolve({}) });
    expect(list.status).toBe(200);
    const body = (await list.json()).data;
    expect(body.counts).toEqual(expect.objectContaining({ open: expect.any(Number), cleared: expect.any(Number) }));
    // Only flat string/number values leave Klecx.
    expect(body.items.find((a: { id: string }) => a.id === live.id)).toMatchObject({ values: { userId: USER, days: 4 }, state: "open" });
    expect(body.items.find((a: { id: string }) => a.id === live.id).values.nested).toBeUndefined();

    const readOnly = await ackRoute(await signedReq("POST", `/api/v1/admin/alerts/${live.id}/acknowledge`, ["alerts.read"], { note: "seen it" }), {
      params: Promise.resolve({ id: live.id }),
    });
    expect(readOnly.status).toBe(403);
    const shortNote = await ackRoute(await signedReq("POST", `/api/v1/admin/alerts/${live.id}/acknowledge`, ["alerts.manage"], { note: "x" }), {
      params: Promise.resolve({ id: live.id }),
    });
    expect(shortNote.status).toBe(422);
    const ack = await ackRoute(await signedReq("POST", `/api/v1/admin/alerts/${live.id}/acknowledge`, ["alerts.manage"], { note: "seen it" }, "on it"), {
      params: Promise.resolve({ id: live.id }),
    });
    expect(ack.status).toBe(200);
    expect((await ack.json()).data).toMatchObject({ changed: true, alert: { state: "acknowledged", acknowledgedByAdminId: ADMIN_ID } });

    const missing = await snoozeRoute(await signedReq("POST", "/api/v1/admin/alerts/nope/snooze", ["alerts.manage"], { hours: 2, reason: "known" }), {
      params: Promise.resolve({ id: "nope" }),
    });
    expect(missing.status).toBe(404);
    const tooLong = await snoozeRoute(await signedReq("POST", `/api/v1/admin/alerts/${live.id}/snooze`, ["alerts.manage"], { hours: 100, reason: "known" }), {
      params: Promise.resolve({ id: live.id }),
    });
    expect(tooLong.status).toBe(422);
    const snooze = await snoozeRoute(await signedReq("POST", `/api/v1/admin/alerts/${live.id}/snooze`, ["alerts.manage"], { hours: 2, reason: "known" }), {
      params: Promise.resolve({ id: live.id }),
    });
    expect(snooze.status).toBe(200);
    expect((await snooze.json()).data.alert.state).toBe("snoozed");

    const audit = await db.auditLog.findMany({ where: { adminId: ADMIN_ID, targetId: null }, orderBy: { createdAt: "asc" } });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["ADMIN_ACKNOWLEDGE_ALERT", "ADMIN_SNOOZE_ALERT"]));
    expect(audit.every((a) => a.actorType === "ADMIN")).toBe(true);
  });

  test("run and test-error are audited", async () => {
    const run = await runRoute(await signedReq("POST", "/api/v1/admin/alerts/run", ["alerts.manage"]), { params: Promise.resolve({}) });
    expect(run.status).toBe(200);
    const drill = await testErrorRoute(await signedReq("POST", "/api/v1/admin/monitoring/test-error", ["alerts.manage"]), { params: Promise.resolve({}) });
    expect(drill.status).toBe(500);
    const actions = (await db.auditLog.findMany({ where: { adminId: ADMIN_ID }, select: { action: true } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["ADMIN_RUN_ALERT_CHECKS", "ADMIN_MONITORING_TEST_ERROR"]));
  });
});
