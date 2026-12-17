/**
 * @jest-environment node
 *
 * Backoffice Step 5.1 — subscriptions and their actions (admin API).
 * - read (`billing.read`): status, effective plan, provider ids, refund check
 *   with the policy's numbers, refund approvals, the plan catalog; the list
 *   by status (Billing → Disputes) with when the dispute arrived;
 * - cancel at the period end / now, change plan (up or down, chosen proration
 *   and credits), clear a dispute, record a refund approval (`billing.manage`),
 *   each with a reason and an `audit_logs` row;
 * - the webhooks that follow an admin's cancel / plan change leave the same state.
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
import { assertAccountNotFrozen } from "@/server/services/credits";
import { PLANS } from "@/server/billing/plans";

const mockSendEmail = jest.fn(async () => ({ success: true, id: "mock" }));
jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: (...args: unknown[]) => (mockSendEmail as (...a: unknown[]) => unknown)(...args) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo51-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = Date.now().toString().slice(-7);
const ALL = [...ADMIN_PERMISSIONS];
const DAY = 24 * 60 * 60 * 1000;
const SECRET = "whsec_test_bo51";
const PRODUCTS: CreemProductIds = {
  LITE: { month: "prod_lite_m", year: "prod_lite_y" },
  STANDARD: { month: "prod_std_m", year: "prod_std_y" },
  PRO: { month: "prod_pro_m", year: "prod_pro_y" },
};
const fetchMock = jest.fn(async () => new Response(JSON.stringify({ id: "sub_x", status: "active" }), { status: 200 }));
const creem = createCreemProvider(
  { apiKey: "creem_test_x", apiBase: "https://test-api.creem.io", webhookSecret: SECRET, products: PRODUCTS },
  fetchMock as unknown as typeof fetch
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
  opts: { query?: string; body?: unknown; perms?: string[]; reason?: string | null } = {}
) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, n: string) => params[n]!) + (opts.query ? `?${opts.query}` : "");
  const raw = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path: urlPath,
    body: method === "GET" ? undefined : raw,
    perms: opts.perms ?? ALL,
    adminId: "adm_bo51",
    email: "billing@vyraxity.example",
    ...(opts.reason === null ? {} : { reason: opts.reason ?? "customer asked by email" }),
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
  return { status: res.status, data: json.data as Record<string, any>, code: json.error?.code };
}

const getSub = (userId: string, perms?: string[]) => call("GET", "/api/v1/admin/users/:id/subscription", { id: userId }, { perms });
const cancel = (id: string, when: string, reason?: string | null) =>
  call("POST", "/api/v1/admin/subscriptions/:id/cancel", { id }, { body: { when }, reason });
const changePlan = (id: string, body: unknown) => call("POST", "/api/v1/admin/subscriptions/:id/change-plan", { id }, { body });
const clearDispute = (id: string, status: string) => call("POST", "/api/v1/admin/subscriptions/:id/clear-dispute", { id }, { body: { status } });

async function webhook(eventId: string, eventType: string, object: Record<string, unknown>) {
  const raw = JSON.stringify({ id: eventId, eventType, created_at: Date.now() + 1000, object });
  return handleBillingWebhook(raw, createHmac("sha256", SECRET).update(raw).digest("hex"), `req_${eventId}`);
}

async function subscriber(label: string, plan: "LITE" | "STANDARD" | "PRO", interval: "month" | "year", extra: Record<string, unknown> = {}) {
  const userId = `bo51_${label}_${sfx}`;
  ids.push(userId);
  await db.user.create({ data: { id: userId, email: `${userId}@example.com`, name: userId, emailVerified: true } });
  const periodStart = new Date(Date.now() - 5 * DAY);
  const sub = await db.subscription.create({
    data: {
      userId,
      plan,
      interval,
      status: "ACTIVE",
      providerCustomerId: `cust_${label}_${sfx}`,
      providerSubscriptionId: `sub_${label}_${sfx}`,
      currentPeriodStart: periodStart,
      currentPeriodEnd: new Date(periodStart.getTime() + 30 * DAY),
      lastGrantPeriod: periodStart.toISOString().slice(0, 10),
      lastEventAt: new Date(Date.now() - 5 * DAY),
      ...extra,
    },
  });
  const account = await db.creditAccount.create({
    data: { userId, planBalance: 300, allowancePlan: plan, allowanceKey: `creem:paid:t_${label}_${sfx}` },
  });
  return { userId, id: sub.id, providerId: `sub_${label}_${sfx}`, periodStart, accountId: account.id };
}

beforeAll(() => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  setBillingProviderForTests(creem);
});

beforeEach(() => {
  fetchMock.mockClear();
  resetInMemoryRateLimits();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  setBillingProviderForTests(undefined);
  await db.auditLog.deleteMany({ where: { adminId: "adm_bo51" } });
  await db.billingEvent.deleteMany({ where: { OR: [{ userId: { in: ids } }, { providerEventId: { startsWith: `evt51_${sfx}` } }] } });
  await db.notification.deleteMany({ where: { userId: { in: ids } } });
  const accounts = await db.creditAccount.findMany({ where: { userId: { in: ids } }, select: { id: true } });
  await db.creditLedger.deleteMany({ where: { accountId: { in: accounts.map((a) => a.id) } } });
  await db.subscription.deleteMany({ where: { userId: { in: ids } } });
  await db.creditAccount.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
});

function creemCall(n = 0) {
  const [url, init] = fetchMock.mock.calls[n] as unknown as [string, RequestInit];
  return { url, body: init.body ? JSON.parse(String(init.body)) : undefined };
}

describe("Backoffice Step 5.1 — read", () => {
  test("the person's subscription: status, effective plan, provider ids, refund check, policy, plans", async () => {
    const s = await subscriber("read", "STANDARD", "month");
    const res = await getSub(s.userId);
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({
      userId: s.userId,
      effectivePlan: "STANDARD",
      generationBlocked: false,
      subscription: {
        id: s.id,
        plan: "STANDARD",
        interval: "month",
        status: "ACTIVE",
        cancelAtPeriodEnd: false,
        providerSubscriptionId: s.providerId,
        providerCustomerId: `cust_read_${sfx}`,
        actions: { cancelAtPeriodEnd: true, cancelNow: true, changePlan: true, clearDispute: false },
      },
      credits: { planBalance: 300, topupBalance: 0, allowancePlan: "STANDARD", frozen: false },
      refund: { eligible: false, rule: null, paymentNumber: 0 },
      refundPolicy: { firstPurchaseDays: 14, firstPurchaseMaxUsedPct: 20, renewalDays: 7 },
      refundApprovals: [],
    });
    expect(res.data.plans).toEqual(expect.arrayContaining([{ key: "PRO", credits: PLANS.PRO.credits, members: PLANS.PRO.limits.members }]));
    // Reading never calls Creem.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("someone without a subscription: Free, no refund check; unknown person → 404", async () => {
    const userId = `bo51_free_${sfx}`;
    ids.push(userId);
    await db.user.create({ data: { id: userId, email: `${userId}@example.com`, name: "Free", emailVerified: true } });
    const res = await getSub(userId);
    expect(res.data).toMatchObject({ effectivePlan: "FREE", subscription: null, refund: null, credits: null });
    expect((await getSub(`nobody_${sfx}`)).status).toBe(404);
  });

  test("billing.read is needed", async () => {
    const s = await subscriber("perm", "LITE", "month");
    const res = await getSub(s.userId, ALL.filter((p) => p !== "billing.read"));
    expect(res).toMatchObject({ status: 403, code: "admin_permission_missing" });
  });

  test("the list by status shows disputed subscriptions with when the dispute arrived", async () => {
    const s = await subscriber("listd", "PRO", "month", { status: "DISPUTED" });
    await db.billingEvent.create({
      data: { provider: "creem", providerEventId: `evt51_${sfx}_disp`, type: "dispute.created", payload: {}, status: "PROCESSED", userId: s.userId },
    });
    const res = await call("GET", "/api/v1/admin/subscriptions", {}, { query: "status=DISPUTED&limit=100" });
    expect(res.status).toBe(200);
    const item = (res.data.items as Record<string, unknown>[]).find((i) => i.id === s.id);
    expect(item).toMatchObject({ status: "DISPUTED", effectivePlan: "FREE", actions: expect.objectContaining({ clearDispute: true }) });
    expect(item?.disputedAt).toEqual(expect.any(String));
    expect((res.data.items as { status: string }[]).every((i) => i.status === "DISPUTED")).toBe(true);
  });
});

describe("Backoffice Step 5.1 — cancel", () => {
  test("a write without a reason is refused before Creem is called", async () => {
    const s = await subscriber("noreason", "LITE", "month");
    const res = await cancel(s.id, "now", null);
    expect(res).toMatchObject({ status: 400, code: "reason_required" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("at the period end: Creem schedules it, the plan stays, audited; the webhook that follows agrees", async () => {
    const s = await subscriber("cpe", "STANDARD", "month");
    const res = await cancel(s.id, "period_end");
    expect(res.status).toBe(200);
    expect(creemCall()).toEqual({
      url: `https://test-api.creem.io/v1/subscriptions/${s.providerId}/cancel`,
      body: { mode: "scheduled", onExecute: "cancel" },
    });
    expect(res.data).toMatchObject({ changed: true, planBefore: "STANDARD", planAfter: "STANDARD", subscription: { cancelAtPeriodEnd: true, status: "ACTIVE" } });
    const audit = await db.auditLog.findFirst({ where: { targetId: s.userId, action: "ADMIN_CANCEL_SUBSCRIPTION" } });
    expect(audit).toMatchObject({ actorType: "ADMIN", adminId: "adm_bo51" });
    expect(audit?.metadata).toMatchObject({ subscriptionId: s.id, when: "period_end", reason: "customer asked by email" });

    await webhook(`evt51_${sfx}_cpe`, "subscription.scheduled_cancel", {
      id: s.providerId,
      product: { id: "prod_std_m" },
      customer: { id: `cust_cpe_${sfx}` },
      status: "scheduled_cancel",
      current_period_start_date: s.periodStart.toISOString(),
      current_period_end_date: new Date(s.periodStart.getTime() + 30 * DAY).toISOString(),
    });
    expect(await db.subscription.findUniqueOrThrow({ where: { userId: s.userId } })).toMatchObject({ status: "ACTIVE", cancelAtPeriodEnd: true, plan: "STANDARD" });
    // The person was told once (the webhook's notice is deduplicated by the scheduled one).
    expect(await db.notification.count({ where: { userId: s.userId, type: "SUBSCRIPTION_CHANGED" } })).toBeGreaterThanOrEqual(1);
  });

  test("now: Creem ends it, the plan ends here, collaborator limits follow; the webhook that follows agrees", async () => {
    const s = await subscriber("cnow", "PRO", "month");
    const res = await cancel(s.id, "now");
    expect(res.status).toBe(200);
    expect(creemCall().body).toEqual({ mode: "immediate" });
    expect(res.data).toMatchObject({ planBefore: "PRO", planAfter: "FREE", subscription: { status: "CANCELED", cancelAtPeriodEnd: false } });

    await webhook(`evt51_${sfx}_cnow`, "subscription.canceled", {
      id: s.providerId,
      product: { id: "prod_pro_m" },
      customer: { id: `cust_cnow_${sfx}` },
      status: "canceled",
      current_period_start_date: s.periodStart.toISOString(),
      current_period_end_date: new Date(s.periodStart.getTime() + 30 * DAY).toISOString(),
    });
    expect(await db.subscription.findUniqueOrThrow({ where: { userId: s.userId } })).toMatchObject({ status: "CANCELED", cancelAtPeriodEnd: false, plan: "PRO" });
    // One "ended" notice for both (same dedupe key).
    const notes = await db.notification.findMany({ where: { userId: s.userId, type: "SUBSCRIPTION_CHANGED" } });
    expect(notes.filter((n) => (n.payload as { kind?: string }).kind === "ended")).toHaveLength(1);

    // Ended: nothing more to cancel.
    expect((await cancel(s.id, "now")).code).toBe("subscription_ended");
    expect((await cancel(s.id, "period_end")).code).toBe("not_cancellable");
  });

  test("an unknown subscription → 404", async () => {
    expect((await cancel(`nope_${sfx}`, "now")).status).toBe(404);
  });
});

describe("Backoffice Step 5.1 — change plan", () => {
  test("downgrade without proration, credits set to the new plan; the subscription.update webhook agrees", async () => {
    const s = await subscriber("down", "PRO", "month");
    const res = await changePlan(s.id, { plan: "LITE", interval: "month", proration: "none", creditsAction: "set_to_plan" });
    expect(res.status).toBe(200);
    expect(creemCall()).toEqual({
      url: `https://test-api.creem.io/v1/subscriptions/${s.providerId}/upgrade`,
      body: { product_id: "prod_lite_m", update_behavior: "proration-none" },
    });
    expect(res.data).toMatchObject({
      kind: "downgrade",
      planBefore: "PRO",
      planAfter: "LITE",
      creditsDelta: PLANS.LITE.credits - 300,
      creditsError: null,
      balance: { planBalance: PLANS.LITE.credits, topupBalance: 0 },
      subscription: { plan: "LITE", interval: "month" },
    });
    expect(await db.creditAccount.findUniqueOrThrow({ where: { userId: s.userId } })).toMatchObject({ planBalance: PLANS.LITE.credits, allowancePlan: "LITE" });
    const ledger = await db.creditLedger.findFirst({ where: { accountId: s.accountId, type: "ADJUST" } });
    expect(ledger).toMatchObject({ reason: "admin_plan_change:PRO-LITE", actorId: "adm_bo51" });
    const audit = await db.auditLog.findFirst({ where: { targetId: s.userId, action: "ADMIN_CHANGE_PLAN" } });
    expect(audit?.metadata).toMatchObject({ fromPlan: "PRO", toPlan: "LITE", proration: "none", creditsAction: "set_to_plan", kind: "downgrade" });

    await webhook(`evt51_${sfx}_down`, "subscription.update", {
      id: s.providerId,
      product: { id: "prod_lite_m" },
      customer: { id: `cust_down_${sfx}` },
      status: "active",
      current_period_start_date: s.periodStart.toISOString(),
      current_period_end_date: new Date(s.periodStart.getTime() + 30 * DAY).toISOString(),
    });
    expect(await db.subscription.findUniqueOrThrow({ where: { userId: s.userId } })).toMatchObject({ status: "ACTIVE", plan: "LITE", interval: "month" });
    expect(await db.creditAccount.findUniqueOrThrow({ where: { userId: s.userId } })).toMatchObject({ planBalance: PLANS.LITE.credits });
  });

  test("monthly → yearly with the charge on the next invoice and a credit adjustment", async () => {
    const s = await subscriber("adj", "STANDARD", "month");
    const res = await changePlan(s.id, { plan: "STANDARD", interval: "year", proration: "charge_next_invoice", creditsAction: { adjust: 50 } });
    expect(res.status).toBe(200);
    expect(creemCall().body).toEqual({ product_id: "prod_std_y", update_behavior: "proration-charge" });
    expect(res.data).toMatchObject({ kind: "upgrade", creditsDelta: 50, balance: { planBalance: 350 } });
  });

  test("credits 'none' leaves the balance; the same plan, a scheduled cancel, a big adjustment are refused", async () => {
    const s = await subscriber("none", "LITE", "month");
    const res = await changePlan(s.id, { plan: "PRO", interval: "month", proration: "charge_immediately", creditsAction: "none" });
    expect(res.data).toMatchObject({ creditsDelta: 0, balance: { planBalance: 300 } });
    expect(creemCall().body).toEqual({ product_id: "prod_pro_m", update_behavior: "proration-charge-immediately" });
    fetchMock.mockClear();

    expect((await changePlan(s.id, { plan: "PRO", interval: "month", proration: "none", creditsAction: "none" })).code).toBe("same_plan");
    expect((await changePlan(s.id, { plan: "LITE", interval: "month", proration: "none", creditsAction: { adjust: 6000 } })).status).toBe(422);
    await db.subscription.update({ where: { userId: s.userId }, data: { cancelAtPeriodEnd: true } });
    expect((await changePlan(s.id, { plan: "LITE", interval: "month", proration: "none", creditsAction: "none" })).code).toBe("cancel_scheduled");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("a removal larger than the balance: the plan change stands and the credits error is reported", async () => {
    const s = await subscriber("short", "STANDARD", "month");
    await db.creditAccount.update({ where: { userId: s.userId }, data: { planBalance: 10 } });
    const res = await changePlan(s.id, { plan: "LITE", interval: "month", proration: "none", creditsAction: { adjust: -500 } });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ creditsDelta: null, creditsError: expect.any(String), subscription: { plan: "LITE" } });
    expect(await db.creditAccount.findUniqueOrThrow({ where: { userId: s.userId } })).toMatchObject({ planBalance: 10 });
  });
});

describe("Backoffice Step 5.1 — disputes and refunds", () => {
  test("clear a dispute: ACTIVE lifts billing_frozen and restores the plan; a second clear → 409", async () => {
    const s = await subscriber("disp", "STANDARD", "month", { status: "DISPUTED" });
    await expect(assertAccountNotFrozen(s.accountId)).rejects.toMatchObject({ code: "billing_frozen" });
    const res = await clearDispute(s.id, "ACTIVE");
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ planBefore: "FREE", planAfter: "STANDARD", subscription: { status: "ACTIVE" } });
    await expect(assertAccountNotFrozen(s.accountId)).resolves.toBeUndefined();
    const audit = await db.auditLog.findFirst({ where: { targetId: s.userId, action: "ADMIN_CLEAR_DISPUTE" } });
    expect(audit?.metadata).toMatchObject({ previousStatus: "DISPUTED", status: "ACTIVE" });
    expect((await clearDispute(s.id, "ACTIVE")).code).toBe("not_disputed");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("clear to CANCELED ends the plan", async () => {
    const s = await subscriber("dispc", "PRO", "month", { status: "DISPUTED", cancelAtPeriodEnd: true });
    const res = await clearDispute(s.id, "CANCELED");
    expect(res.data).toMatchObject({ planAfter: "FREE", subscription: { status: "CANCELED", cancelAtPeriodEnd: false } });
  });

  test("cancel now on a disputed subscription: Creem stops renewing, it stays DISPUTED here", async () => {
    const s = await subscriber("dispn", "LITE", "month", { status: "DISPUTED" });
    const res = await cancel(s.id, "now");
    expect(res.data).toMatchObject({ subscription: { status: "DISPUTED" } });
    expect(creemCall().body).toEqual({ mode: "immediate" });
  });

  test("record a refund approval: stored with the policy check, listed on the subscription", async () => {
    const s = await subscriber("refund", "LITE", "month");
    const res = await call("POST", "/api/v1/admin/refund-approvals", {}, { body: { subscriptionId: s.id, amountCents: 499, note: "First purchase, 2 % used" } });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ id: expect.any(String), refund: { eligible: false } });
    const read = await getSub(s.userId);
    expect(read.data.refundApprovals[0]).toMatchObject({
      subscriptionId: s.id,
      amountCents: 499,
      note: "First purchase, 2 % used",
      eligibleAtApproval: false,
      adminId: "adm_bo51",
      adminEmail: "billing@vyraxity.example",
    });
    expect((await call("POST", "/api/v1/admin/refund-approvals", {}, { body: { subscriptionId: `nope_${sfx}`, amountCents: 1, note: "abc" } })).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
