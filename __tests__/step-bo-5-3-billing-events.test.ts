/**
 * @jest-environment node
 *
 * Backoffice Step 5.3 — billing events inbox, re-run and checkouts (admin API).
 * - the inbox lists events needing a person (FAILED, the ignore reasons of
 *   ADMIN_CONSOLE.md §4, stuck RECEIVED), filters, paginates;
 * - an event's payload leaves with the buyer's email masked without `users.pii`;
 * - a re-run applies an unmatched event once its checkout exists ("linking
 *   the checkout"), or for a person the admin names; a paid event never grants
 *   twice; PROCESSED events are never re-run; idempotent per key;
 * - the person's checkouts show the events that carry their id, side by side.
 */
import path from "path";
import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { createCreemProvider, type CreemProductIds } from "@/server/billing/creem";
import { setBillingProviderForTests } from "@/server/billing/get-provider";
import { handleBillingWebhook } from "@/server/services/billing-webhook";
import { redactBillingPayload } from "@/server/services/admin-billing-events";
import { PLANS } from "@/server/billing/plans";

const mockSendEmail = jest.fn(async () => ({ success: true, id: "mock" }));
jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: (...args: unknown[]) => (mockSendEmail as (...a: unknown[]) => unknown)(...args) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo53-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = Date.now().toString().slice(-7);
const ALL = [...ADMIN_PERMISSIONS];
const NO_PII = ALL.filter((p) => p !== "users.pii");
const DAY = 24 * 60 * 60 * 1000;
const SECRET = "whsec_test_bo53";
const PRODUCTS: CreemProductIds = {
  LITE: { month: "prod_lite_m", year: "prod_lite_y" },
  STANDARD: { month: "prod_std_m", year: "prod_std_y" },
  PRO: { month: "prod_pro_m", year: "prod_pro_y" },
};
const creem = createCreemProvider(
  { apiKey: "creem_test_x", apiBase: "https://test-api.creem.io", webhookSecret: SECRET, products: PRODUCTS },
  jest.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch
);

const ids: string[] = [];

function handler(pattern: string, method: string): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", pattern.replace(/:(\w+)/g, "[$1]"), "route.ts"))[method];
}

async function call(
  method: "GET" | "POST",
  pattern: string,
  params: Record<string, string>,
  opts: { query?: string; body?: unknown; perms?: string[]; reason?: string | null; idem?: string } = {}
) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, n: string) => params[n]!) + (opts.query ? `?${opts.query}` : "");
  const raw = method === "GET" ? "" : JSON.stringify(opts.body ?? {});
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path: urlPath,
    body: method === "GET" ? undefined : raw,
    perms: opts.perms ?? ALL,
    adminId: "adm_bo53",
    email: "billing@vyraxity.example",
    ...(opts.reason === null ? {} : { reason: opts.reason ?? "customer says they paid" }),
  });
  const res = await handler(pattern, method)(
    new NextRequest(`http://localhost:3000${urlPath}`, {
      method,
      headers: {
        authorization: `Backoffice ${token}`,
        "content-type": "application/json",
        "idempotency-key": opts.idem ?? `idem-${Math.random()}`,
      },
      ...(raw ? { body: raw } : {}),
    }),
    { params: Promise.resolve(params) }
  );
  const json = (await res.json()) as { data?: unknown; error?: { code: string } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, data: json.data as Record<string, any>, code: json.error?.code };
}

const list = (query = "", perms?: string[]) => call("GET", "/api/v1/admin/billing-events", {}, { query, perms });
const detail = (id: string, perms?: string[]) => call("GET", "/api/v1/admin/billing-events/:id", { id }, { perms });
const rerun = (id: string, body: unknown = {}, opts: { perms?: string[]; reason?: string | null; idem?: string } = {}) =>
  call("POST", "/api/v1/admin/billing-events/:id/rerun", { id }, { body, ...opts });
const checkouts = (userId: string) => call("GET", "/api/v1/admin/users/:id/checkouts", { id: userId });

async function webhook(eventId: string, eventType: string, object: Record<string, unknown>, at = Date.now()) {
  const raw = JSON.stringify({ id: eventId, eventType, created_at: at, object });
  return handleBillingWebhook(raw, createHmac("sha256", SECRET).update(raw).digest("hex"), `req_${eventId}`);
}

async function person(label: string) {
  const userId = `bo53_${label}_${sfx}`;
  ids.push(userId);
  await db.user.create({ data: { id: userId, email: `${userId}@example.com`, name: "Ada Buyer", emailVerified: true } });
  return userId;
}

/** A `subscription.paid` whose ids match nobody here (no checkout, metadata or stored subscription). */
function paidObject(label: string, extra: Record<string, unknown> = {}) {
  const start = new Date(Date.now() - DAY);
  return {
    id: `sub53_${label}_${sfx}`,
    product: { id: "prod_std_m" },
    customer: { id: `cust53_${label}_${sfx}`, email: `bo53_${label}_${sfx}@example.com`, name: "Ada Buyer" },
    status: "active",
    current_period_start_date: start.toISOString(),
    current_period_end_date: new Date(start.getTime() + 30 * DAY).toISOString(),
    last_transaction: { id: `tx53_${label}_${sfx}`, amount_paid: 2000, tax_amount: 0 },
    ...extra,
  };
}

async function eventRow(providerEventId: string) {
  return db.billingEvent.findFirstOrThrow({ where: { providerEventId } });
}

async function credits(userId: string) {
  return db.creditAccount.findUnique({ where: { userId }, select: { planBalance: true } });
}

beforeAll(() => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  setBillingProviderForTests(creem);
});

beforeEach(() => {
  mockSendEmail.mockClear();
  resetInMemoryRateLimits();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  setBillingProviderForTests(undefined);
  await db.auditLog.deleteMany({ where: { adminId: "adm_bo53" } });
  await db.billingEvent.deleteMany({ where: { providerEventId: { startsWith: `evt53_${sfx}` } } });
  await db.notification.deleteMany({ where: { userId: { in: ids } } });
  const accounts = await db.creditAccount.findMany({ where: { userId: { in: ids } }, select: { id: true } });
  await db.creditLedger.deleteMany({ where: { accountId: { in: accounts.map((a) => a.id) } } });
  await db.subscription.deleteMany({ where: { userId: { in: ids } } });
  await db.creditAccount.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
});

describe("Backoffice Step 5.3 — inbox", () => {
  test("an unmatched event is in the inbox, filterable, and its payload masks the buyer without users.pii", async () => {
    await webhook(`evt53_${sfx}_inbox`, "subscription.paid", paidObject("inbox"));
    const row = await eventRow(`evt53_${sfx}_inbox`);
    expect(row).toMatchObject({ status: "IGNORED", error: "user_not_found", userId: null });

    const inbox = await list("attention=1&limit=100");
    expect(inbox.status).toBe(200);
    const item = inbox.data.items.find((i: { id: string }) => i.id === row.id);
    expect(item).toMatchObject({
      status: "IGNORED",
      reason: "user_not_found",
      needsAttention: true,
      providerSubscriptionId: `sub53_inbox_${sfx}`,
      transactionId: `tx53_inbox_${sfx}`,
      actions: { rerun: true, rerunForPerson: true },
    });
    expect(inbox.data.attentionCount).toBeGreaterThanOrEqual(1);
    expect(inbox.data.attentionReasons).toContain("user_not_found");
    expect(inbox.data.types).toContain("subscription.paid");

    // Filters: reason and type; a PROCESSED filter doesn't show it.
    expect((await list("reason=user_not_found&type=subscription.paid&limit=100")).data.items.map((i: { id: string }) => i.id)).toContain(row.id);
    expect((await list("status=PROCESSED&limit=100")).data.items.map((i: { id: string }) => i.id)).not.toContain(row.id);

    // Detail without users.pii: email masked, name hidden; with it, as stored.
    const masked = await detail(row.id, NO_PII);
    expect(masked.status).toBe(200);
    expect(masked.data.payloadMasked).toBe(true);
    const customer = masked.data.payload.object.customer;
    expect(customer.email).not.toContain(`bo53_inbox_${sfx}`);
    expect(customer.name).toBe("•••");
    expect(customer.id).toBe(`cust53_inbox_${sfx}`);
    const full = await detail(row.id);
    expect(full.data.payload.object.customer.email).toBe(`bo53_inbox_${sfx}@example.com`);
  });

  test("billing.read is needed to read; another permission is refused", async () => {
    expect((await list("", ["users.read"])).status).toBe(403);
    expect((await detail("nope")).status).toBe(404);
  });

  test("pagination: a cursor continues where the page ended", async () => {
    for (const n of [1, 2, 3]) await webhook(`evt53_${sfx}_page${n}`, "subscription.paid", paidObject(`page${n}`));
    const first = await list("reason=user_not_found&limit=2");
    expect(first.data.items).toHaveLength(2);
    expect(first.data.nextCursor).toBeTruthy();
    const second = await list(`reason=user_not_found&limit=2&cursor=${first.data.nextCursor}`);
    const seen = new Set(first.data.items.map((i: { id: string }) => i.id));
    expect(second.data.items.every((i: { id: string }) => !seen.has(i.id))).toBe(true);
    expect((await list("cursor=unknown")).code).toBe("invalid_cursor");
  });

  test("redaction hides addresses and keeps product names", () => {
    const out = redactBillingPayload(
      { object: { product: { name: "Standard" }, customer: { email: "a@b.co", name: "A", billing_address: { line1: "1 Road" } } } },
      false
    ) as { object: { product: { name: string }; customer: Record<string, unknown> } };
    expect(out.object.product.name).toBe("Standard");
    expect(out.object.customer).toMatchObject({ name: "•••", billing_address: "•••" });
  });
});

describe("Backoffice Step 5.3 — re-run", () => {
  test("after the checkout exists, a re-run applies the event; the same payment never grants twice", async () => {
    const userId = await person("link");
    const checkoutId = `co53_link_${sfx}`;
    // The event names a checkout we don't have (yet): nobody is found.
    await webhook(`evt53_${sfx}_link`, "subscription.paid", paidObject("link", { request_id: checkoutId }));
    const row = await eventRow(`evt53_${sfx}_link`);
    expect(row.error).toBe("user_not_found");
    mockSendEmail.mockClear(); // the webhook's own alert to the billing inbox

    // Still unmatched: the re-run records it, nothing changes.
    const again = await rerun(row.id);
    expect(again.status).toBe(200);
    expect(again.data).toMatchObject({ status: "IGNORED", outcomeReason: "user_not_found", changed: false });

    // "Link the checkout": the checkout row is there now.
    await db.billingCheckout.create({ data: { id: checkoutId, userId, plan: "STANDARD", interval: "month" } });
    const applied = await rerun(row.id, {}, { reason: "checkout row restored" });
    expect(applied.status).toBe(200);
    expect(applied.data).toMatchObject({ previousStatus: "IGNORED", previousReason: "user_not_found", status: "PROCESSED", changed: true });
    expect(applied.data.event.userId).toBe(userId);
    expect(await db.subscription.findUniqueOrThrow({ where: { userId } })).toMatchObject({ status: "ACTIVE", plan: "STANDARD" });
    expect((await credits(userId))?.planBalance).toBe(PLANS.STANDARD.credits);

    // A PROCESSED event is never re-run.
    expect((await rerun(row.id)).code).toBe("event_already_processed");
    // Creem resends the same payment as another event: no second grant.
    await webhook(`evt53_${sfx}_link_dup`, "subscription.paid", paidObject("link", { request_id: checkoutId }), Date.now() + 1000);
    expect((await credits(userId))?.planBalance).toBe(PLANS.STANDARD.credits);
    expect(await db.creditLedger.count({ where: { idempotencyKey: `creem:paid:tx53_link_${sfx}` } })).toBe(1);

    // Audited on the person (their History), with the reason; no billing-inbox alert email.
    const audit = await db.auditLog.findMany({ where: { action: "ADMIN_RERUN_BILLING_EVENT", targetId: userId } });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.metadata).toMatchObject({ eventId: row.id, previousStatus: "IGNORED", status: "PROCESSED", reason: "checkout row restored" });
    expect(mockSendEmail.mock.calls.filter((c) => (c as unknown[])[0] === "billing-alert")).toHaveLength(0);

    // The detail lists the re-runs and the checkout.
    const d = await detail(row.id);
    expect(d.data.checkout).toMatchObject({ id: checkoutId, userId, plan: "STANDARD" });
    expect(d.data.reruns.map((r: { status: string }) => r.status)).toEqual(["PROCESSED", "IGNORED"]);
  });

  test("an event that matched nobody can be re-run for a named person (suggested by the buyer's email)", async () => {
    const userId = await person("forperson");
    await webhook(`evt53_${sfx}_forperson`, "subscription.paid", paidObject("forperson"));
    const row = await eventRow(`evt53_${sfx}_forperson`);

    const d = await detail(row.id, NO_PII);
    expect(d.data.suggestedUsers).toEqual([expect.objectContaining({ userId, emailMasked: true })]);
    expect(d.data.suggestedUsers[0].email).not.toBe(`${userId}@example.com`);

    // The person's checkouts page lists it as an unmatched event naming their email.
    const co = await checkouts(userId);
    expect(co.data.unmatchedEvents.map((e: { id: string }) => e.id)).toContain(row.id);

    expect((await rerun(row.id, { userId: "nobody_here" })).status).toBe(404);
    const applied = await rerun(row.id, { userId });
    expect(applied.data).toMatchObject({ status: "PROCESSED" });
    expect(applied.data.event.userId).toBe(userId);
    expect(await db.subscription.findUniqueOrThrow({ where: { userId } })).toMatchObject({
      providerSubscriptionId: `sub53_forperson_${sfx}`,
      status: "ACTIVE",
    });
    expect((await credits(userId))?.planBalance).toBe(PLANS.STANDARD.credits);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "ADMIN_RERUN_BILLING_EVENT", targetId: userId } });
    expect(audit.metadata).toMatchObject({ forUserId: userId });

    // Later events of that subscription find the person by its stored id.
    await webhook(`evt53_${sfx}_forperson_upd`, "subscription.update", { ...paidObject("forperson"), last_transaction: undefined }, Date.now() + 2000);
    expect((await eventRow(`evt53_${sfx}_forperson_upd`)).userId).toBe(userId);
  });

  test("naming a person is refused for an event that matched someone or was ignored for another reason", async () => {
    const userId = await person("matched");
    await db.billingEvent.create({
      data: {
        provider: "creem",
        providerEventId: `evt53_${sfx}_matched`,
        type: "subscription.update",
        status: "IGNORED",
        error: "stale_event",
        userId,
        payload: { id: `evt53_${sfx}_matched`, eventType: "subscription.update", object: paidObject("matched") },
      },
    });
    const row = await eventRow(`evt53_${sfx}_matched`);
    expect((await rerun(row.id, { userId })).code).toBe("event_already_matched");
  });

  test("a FAILED event is re-run like a new delivery", async () => {
    const userId = await person("failed");
    const checkoutId = `co53_failed_${sfx}`;
    await db.billingCheckout.create({ data: { id: checkoutId, userId, plan: "LITE", interval: "month" } });
    const object = paidObject("failed", { request_id: checkoutId, product: { id: "prod_lite_m" } });
    await db.billingEvent.create({
      data: {
        provider: "creem",
        providerEventId: `evt53_${sfx}_failed`,
        type: "subscription.paid",
        status: "FAILED",
        error: "Error: simulated",
        receivedAt: new Date(Date.now() - DAY),
        payload: { id: `evt53_${sfx}_failed`, eventType: "subscription.paid", created_at: Date.now() - DAY, object },
      },
    });
    const row = await eventRow(`evt53_${sfx}_failed`);
    const inbox = await list("attention=1&status=FAILED&limit=100");
    expect(inbox.data.items.find((i: { id: string }) => i.id === row.id)).toMatchObject({ error: "Error: simulated", reason: null });

    const res = await rerun(row.id);
    expect(res.data).toMatchObject({ previousStatus: "FAILED", status: "PROCESSED" });
    expect((await credits(userId))?.planBalance).toBe(PLANS.LITE.credits);

    // The checkouts page shows it on its checkout, active, with the consent if any.
    const co = await checkouts(userId);
    const c = co.data.checkouts.find((x: { id: string }) => x.id === checkoutId);
    expect(c).toMatchObject({ state: "active", plan: "LITE" });
    expect(c.events.map((e: { id: string }) => e.id)).toEqual([row.id]);
  });

  test("a retry with the same Idempotency-Key answers the first result; reason and permission are required", async () => {
    await webhook(`evt53_${sfx}_idem`, "subscription.paid", paidObject("idem"));
    const row = await eventRow(`evt53_${sfx}_idem`);
    const first = await rerun(row.id, {}, { idem: `idem53_${sfx}` });
    expect(first.data.repeated).toBe(false);
    const second = await rerun(row.id, {}, { idem: `idem53_${sfx}` });
    expect(second.data).toMatchObject({ repeated: true, status: "IGNORED" });
    expect(await db.auditLog.count({ where: { action: "ADMIN_RERUN_BILLING_EVENT", targetId: row.id } })).toBe(1);

    expect((await rerun(row.id, {}, { reason: null })).code).toBe("reason_required");
    expect((await rerun(row.id, {}, { perms: ["billing.read"] })).status).toBe(403);
  });
});

describe("Backoffice Step 5.3 — checkouts", () => {
  test("states: no event yet (pending), none after a day (no payment); unknown person 404", async () => {
    const userId = await person("states");
    await db.billingCheckout.create({ data: { id: `co53_new_${sfx}`, userId, plan: "PRO", interval: "year" } });
    await db.billingCheckout.create({
      data: { id: `co53_old_${sfx}`, userId, plan: "LITE", interval: "month", createdAt: new Date(Date.now() - 2 * DAY) },
    });
    await db.billingConsent.create({ data: { userId, kind: "checkout", plan: "PRO", interval: "year", version: "v-test", checkoutId: `co53_new_${sfx}` } });
    const res = await checkouts(userId);
    expect(res.status).toBe(200);
    expect(res.data.checkouts.map((c: { id: string; state: string }) => [c.id, c.state])).toEqual([
      [`co53_new_${sfx}`, "pending"],
      [`co53_old_${sfx}`, "no_payment"],
    ]);
    expect(res.data.checkouts[0].consent).toMatchObject({ version: "v-test" });
    expect((await checkouts("nobody_53")).status).toBe(404);
    await db.billingConsent.deleteMany({ where: { userId } });
  });
});
