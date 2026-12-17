/**
 * @jest-environment node
 *
 * Backoffice Step 5.5 — subscriptions out of step with the billing provider.
 * - `reconcile-billing` writes `billing_drifts`: one open row per
 *   subscription, updated by later runs, closed as `cleared` once back in step;
 * - `GET /api/v1/admin/billing-drifts` (`billing.read`): open / resolved, both
 *   sides and our row as it is now;
 * - re-sync (`billing.manage`, reason): reads the provider and runs the
 *   matching state-machine transition, **never grants credits**, audited;
 * - dismiss (`billing.manage`, reason): closes the drift, nothing else changes.
 */
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { setBillingProviderForTests } from "@/server/billing/get-provider";
import type { BillingProvider, ProviderSubscriptionStatus } from "@/server/billing/provider";
import { reconcileBilling } from "@/server/jobs/billing";

const mockSendEmail = jest.fn(async () => ({ success: true, id: "mock" }));
jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: (...args: unknown[]) => (mockSendEmail as (...a: unknown[]) => unknown)(...args) };
});

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo55-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = Date.now().toString().slice(-7);
const ALL = [...ADMIN_PERMISSIONS];
const DAY = 24 * 60 * 60 * 1000;
const ids: string[] = [];

type Remote = Awaited<ReturnType<BillingProvider["getSubscription"]>>;
const remote = new Map<string, Remote>();
let providerDown = false;
const PRODUCTS: Record<string, { plan: "LITE" | "STANDARD" | "PRO"; interval: "month" | "year" }> = {
  prod_lite_m: { plan: "LITE", interval: "month" },
  prod_std_m: { plan: "STANDARD", interval: "month" },
  prod_pro_m: { plan: "PRO", interval: "month" },
};
const fakeProvider = {
  name: "creem",
  getSubscription: jest.fn(async (id: string) => {
    if (providerDown) {
      const { BillingProviderError } = jest.requireActual("../server/billing/provider");
      throw new BillingProviderError("get_subscription", "down", { status: 500 });
    }
    return remote.get(id) ?? null;
  }),
  planForProduct: (productId: string) => PRODUCTS[productId] ?? null,
  cancelSubscription: jest.fn(async () => {}),
} as unknown as BillingProvider;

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
    adminId: "adm_bo55",
    email: "billing@vyraxity.example",
    ...(opts.reason === null ? {} : { reason: opts.reason ?? "missed webhook" }),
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

const list = (query = "", perms?: string[]) => call("GET", "/api/v1/admin/billing-drifts", {}, { query, perms });
const resync = (id: string, opts: { perms?: string[]; reason?: string | null } = {}) =>
  call("POST", "/api/v1/admin/billing-drifts/:id/resync", { id }, opts);
const dismiss = (id: string, reason = "fixed by hand in Creem", perms?: string[]) =>
  call("POST", "/api/v1/admin/billing-drifts/:id/dismiss", { id }, { body: { reason }, perms });

const periodEnd = new Date(Date.now() + 25 * DAY);

async function subscriber(label: string, plan: "LITE" | "STANDARD" | "PRO" = "STANDARD", extra: Record<string, unknown> = {}) {
  const userId = `bo55_${label}_${sfx}`;
  ids.push(userId);
  await db.user.create({ data: { id: userId, email: `${userId}@example.com`, name: userId, emailVerified: true } });
  const providerId = `sub55_${label}_${sfx}`;
  const periodStart = new Date(Date.now() - 5 * DAY);
  const sub = await db.subscription.create({
    data: {
      userId,
      plan,
      interval: "month",
      status: "ACTIVE",
      providerCustomerId: `cust55_${label}_${sfx}`,
      providerSubscriptionId: providerId,
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      lastGrantPeriod: periodStart.toISOString().slice(0, 10),
      lastEventAt: new Date(Date.now() - 5 * DAY),
      ...extra,
    },
  });
  const account = await db.creditAccount.create({
    data: { userId, planBalance: 300, topupBalance: 7, allowancePlan: plan, allowanceKey: `creem:paid:t55_${label}_${sfx}` },
  });
  // In step until a test says otherwise.
  setRemote(providerId, "active", { productId: plan === "PRO" ? "prod_pro_m" : plan === "LITE" ? "prod_lite_m" : "prod_std_m" });
  return { userId, id: sub.id, providerId, accountId: account.id };
}

function setRemote(
  providerId: string,
  status: ProviderSubscriptionStatus,
  extra: { productId?: string | null; currentPeriodEnd?: Date | null; currentPeriodStart?: Date | null } = {}
) {
  const prev = remote.get(providerId);
  remote.set(providerId, {
    id: providerId,
    status,
    productId: extra.productId !== undefined ? extra.productId : (prev?.productId ?? null),
    currentPeriodStart: extra.currentPeriodStart !== undefined ? extra.currentPeriodStart : (prev?.currentPeriodStart ?? null),
    currentPeriodEnd: extra.currentPeriodEnd !== undefined ? extra.currentPeriodEnd : (prev?.currentPeriodEnd ?? periodEnd),
    canceledAt: null,
  });
}

const openDrift = (subscriptionId: string) => db.billingDrift.findFirst({ where: { subscriptionId, resolvedAt: null } });
const ledgerCount = (accountId: string) => db.creditLedger.count({ where: { accountId } });

beforeAll(() => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  setBillingProviderForTests(fakeProvider);
});

beforeEach(() => {
  providerDown = false;
  resetInMemoryRateLimits();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  setBillingProviderForTests(undefined);
  await db.auditLog.deleteMany({ where: { adminId: "adm_bo55" } });
  await db.billingDrift.deleteMany({ where: { userId: { in: ids } } });
  await db.notification.deleteMany({ where: { userId: { in: ids } } });
  const accounts = await db.creditAccount.findMany({ where: { userId: { in: ids } }, select: { id: true } });
  await db.creditLedger.deleteMany({ where: { accountId: { in: accounts.map((a) => a.id) } } });
  await db.subscription.deleteMany({ where: { userId: { in: ids } } });
  await db.creditAccount.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
});

describe("Backoffice Step 5.5 — reconcile-billing writes billing_drifts", () => {
  test("one open row per subscription, updated by later runs, cleared once back in step", async () => {
    const s = await subscriber("job");
    const t = await subscriber("job_ok");
    setRemote(s.providerId, "canceled");

    const first = await reconcileBilling({ userIds: [s.userId, t.userId] });
    expect(first).toMatchObject({ configured: true, checked: 2, drift: 1, cleared: 0, failed: 0 });
    const d1 = await openDrift(s.id);
    expect(d1).toMatchObject({
      userId: s.userId,
      providerSubscriptionId: s.providerId,
      reasons: ["status"],
      localStatus: "ACTIVE",
      localPlan: "STANDARD",
      providerStatus: "canceled",
      providerPlan: "STANDARD",
      resolvedAt: null,
    });
    expect(await openDrift(t.id)).toBeNull();

    // A later run: the same row, with the new picture.
    setRemote(s.providerId, "canceled", { productId: "prod_pro_m" });
    await reconcileBilling({ userIds: [s.userId] });
    expect(await db.billingDrift.count({ where: { subscriptionId: s.id } })).toBe(1);
    const d2 = await openDrift(s.id);
    expect(d2).toMatchObject({ id: d1!.id, reasons: ["status", "plan"], providerPlan: "PRO" });
    expect(d2!.lastSeenAt.getTime()).toBeGreaterThanOrEqual(d1!.lastSeenAt.getTime());

    // Back in step (e.g. a late webhook): the job closes it.
    setRemote(s.providerId, "active", { productId: "prod_std_m" });
    expect(await reconcileBilling({ userIds: [s.userId] })).toMatchObject({ drift: 0, cleared: 1 });
    expect(await db.billingDrift.findUnique({ where: { id: d1!.id } })).toMatchObject({ resolution: "cleared", resolvedByAdminId: null });
    expect(await openDrift(s.id)).toBeNull();
  });

  test("missing at the provider, period end and the cancel flag are drifts too", async () => {
    const gone = await subscriber("gone");
    remote.delete(gone.providerId);
    const late = await subscriber("late");
    setRemote(late.providerId, "scheduled_cancel", { currentPeriodEnd: new Date(periodEnd.getTime() + 30 * DAY) });
    await reconcileBilling({ userIds: [gone.userId, late.userId] });
    expect(await openDrift(gone.id)).toMatchObject({ reasons: ["missing_at_provider"], providerStatus: null });
    expect(await openDrift(late.id)).toMatchObject({ reasons: ["scheduled_cancel", "period_end"], providerStatus: "scheduled_cancel" });
  });
});

describe("Backoffice Step 5.5 — list", () => {
  test("open drifts with both sides and our row now; billing.read is needed", async () => {
    const s = await subscriber("list");
    setRemote(s.providerId, "past_due");
    await reconcileBilling({ userIds: [s.userId] });
    const res = await list("state=open&limit=100");
    expect(res.status).toBe(200);
    const item = res.data.items.find((i: { subscriptionId: string }) => i.subscriptionId === s.id);
    expect(item).toMatchObject({
      userId: s.userId,
      providerSubscriptionId: s.providerId,
      reasons: ["status"],
      local: { status: "ACTIVE", plan: "STANDARD", interval: "month", cancelAtPeriodEnd: false },
      provider: { status: "past_due", plan: "STANDARD", interval: "month" },
      current: { status: "ACTIVE", plan: "STANDARD" },
      resolvedAt: null,
      resolution: null,
      actions: { resync: true, dismiss: true },
    });
    expect(res.data.counts.open).toBeGreaterThanOrEqual(1);
    expect((await list("", ALL.filter((p) => p !== "billing.read"))).status).toBe(403);
    expect((await list("cursor=nope")).code).toBe("invalid_cursor");
  });
});

describe("Backoffice Step 5.5 — re-sync", () => {
  test("cancelled at the provider: our row follows, the plan ends, no credits granted, audited, drift resynced", async () => {
    const s = await subscriber("cancel");
    setRemote(s.providerId, "canceled");
    await reconcileBilling({ userIds: [s.userId] });
    const drift = (await openDrift(s.id))!;
    const ledgerBefore = await ledgerCount(s.accountId);
    const accountBefore = await db.creditAccount.findUnique({ where: { id: s.accountId } });

    const res = await resync(drift.id);
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({
      driftId: drift.id,
      resolved: true,
      remainingReasons: [],
      event: "subscription.canceled",
      applied: true,
      before: { status: "ACTIVE" },
      after: { status: "CANCELED" },
    });
    expect(await db.subscription.findUnique({ where: { id: s.id } })).toMatchObject({ status: "CANCELED", cancelAtPeriodEnd: false });
    // Never grants credits.
    expect(await ledgerCount(s.accountId)).toBe(ledgerBefore);
    const accountAfter = await db.creditAccount.findUnique({ where: { id: s.accountId } });
    expect(accountAfter).toMatchObject({ planBalance: accountBefore!.planBalance, topupBalance: accountBefore!.topupBalance });
    expect(await db.billingDrift.findUnique({ where: { id: drift.id } })).toMatchObject({
      resolution: "resynced",
      resolvedByAdminId: "adm_bo55",
      resolveReason: "missed webhook",
    });
    const audit = await db.auditLog.findFirst({ where: { action: "ADMIN_RESYNC_BILLING_DRIFT", targetId: s.userId } });
    expect(audit).toMatchObject({ actorType: "ADMIN", adminId: "adm_bo55" });
    expect(audit!.metadata).toMatchObject({ driftId: drift.id, subscriptionId: s.id, previousStatus: "ACTIVE", status: "CANCELED", resolved: true });
    // The person is told, as after the webhook.
    expect(await db.notification.count({ where: { userId: s.userId, type: "SUBSCRIPTION_CHANGED" } })).toBe(1);

    // Twice → already resolved; no webhook row was written.
    expect((await resync(drift.id)).code).toBe("drift_resolved");
    expect(await db.billingEvent.count({ where: { providerEventId: `resync:${drift.id}` } })).toBe(0);
  });

  test("past due, scheduled cancel with a new period, and a plan changed at the provider", async () => {
    const pd = await subscriber("pastdue");
    setRemote(pd.providerId, "past_due");
    const sc = await subscriber("sched");
    const newEnd = new Date(periodEnd.getTime() + 30 * DAY);
    const newStart = new Date(periodEnd.getTime());
    setRemote(sc.providerId, "scheduled_cancel", { currentPeriodEnd: newEnd, currentPeriodStart: newStart });
    const pl = await subscriber("plan", "LITE");
    setRemote(pl.providerId, "active", { productId: "prod_pro_m" });
    await reconcileBilling({ userIds: [pd.userId, sc.userId, pl.userId] });
    const counts = await Promise.all([pd, sc, pl].map((x) => ledgerCount(x.accountId)));

    expect((await resync((await openDrift(pd.id))!.id)).data).toMatchObject({ event: "subscription.past_due", resolved: true });
    expect(await db.subscription.findUnique({ where: { id: pd.id } })).toMatchObject({ status: "PAST_DUE" });
    expect(await db.notification.count({ where: { userId: pd.userId, type: "PAYMENT_FAILED" } })).toBe(1);

    expect((await resync((await openDrift(sc.id))!.id)).data).toMatchObject({ event: "subscription.update", resolved: true });
    const scAfter = await db.subscription.findUnique({ where: { id: sc.id } });
    expect(scAfter).toMatchObject({ status: "ACTIVE", cancelAtPeriodEnd: true, currentPeriodEnd: newEnd });
    // The missed renewal's credits aren't granted, and its late webhook still can (lastGrantPeriod untouched).
    expect(scAfter!.lastGrantPeriod).toBe(new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10));

    expect((await resync((await openDrift(pl.id))!.id)).data).toMatchObject({ resolved: true, after: { plan: "PRO" } });
    expect(await db.subscription.findUnique({ where: { id: pl.id } })).toMatchObject({ plan: "PRO", status: "ACTIVE" });

    expect(await Promise.all([pd, sc, pl].map((x) => ledgerCount(x.accountId)))).toEqual(counts);
  });

  test("a disputed subscription stays disputed", async () => {
    const s = await subscriber("disp");
    setRemote(s.providerId, "canceled", { currentPeriodEnd: new Date(periodEnd.getTime() + 40 * DAY) });
    await reconcileBilling({ userIds: [s.userId] });
    const drift = (await openDrift(s.id))!;
    await db.subscription.update({ where: { id: s.id }, data: { status: "DISPUTED" } });
    const res = await resync(drift.id);
    expect(res.status).toBe(200);
    expect(await db.subscription.findUnique({ where: { id: s.id } })).toMatchObject({ status: "DISPUTED" });
  });

  test("refusals: permission, reason, missing at the provider, provider down, replaced subscription", async () => {
    const s = await subscriber("refuse");
    setRemote(s.providerId, "paused");
    await reconcileBilling({ userIds: [s.userId] });
    const drift = (await openDrift(s.id))!;
    expect((await resync(drift.id, { perms: ALL.filter((p) => p !== "billing.manage") })).status).toBe(403);
    expect((await resync(drift.id, { reason: null })).code).toBe("reason_required");

    providerDown = true;
    const down = await resync(drift.id);
    expect(down).toMatchObject({ status: 503, code: "billing_unavailable" });
    providerDown = false;

    remote.delete(s.providerId);
    expect(await resync(drift.id)).toMatchObject({ status: 409, code: "missing_at_provider" });

    await db.subscription.update({ where: { id: s.id }, data: { providerSubscriptionId: `sub55_new_${sfx}` } });
    expect(await resync(drift.id)).toMatchObject({ status: 409, code: "subscription_replaced" });
    expect((await list("limit=100")).data.items.find((i: { id: string }) => i.id === drift.id).actions).toEqual({ resync: false, dismiss: true });

    expect(await db.subscription.findUnique({ where: { id: s.id } })).toMatchObject({ status: "ACTIVE" });
    expect((await resync(`nope_${sfx}`)).status).toBe(404);
  });
});

describe("Backoffice Step 5.5 — dismiss", () => {
  test("closes the drift with the reason, changes nothing else, audited; twice → 409", async () => {
    const s = await subscriber("dismiss");
    setRemote(s.providerId, "expired");
    await reconcileBilling({ userIds: [s.userId] });
    const drift = (await openDrift(s.id))!;
    expect((await dismiss(drift.id, "x")).status).toBe(422);
    expect((await dismiss(drift.id, "fixed by hand", ALL.filter((p) => p !== "billing.manage"))).status).toBe(403);
    const res = await dismiss(drift.id);
    expect(res).toMatchObject({ status: 200, data: { driftId: drift.id, resolution: "dismissed" } });
    expect(await db.billingDrift.findUnique({ where: { id: drift.id } })).toMatchObject({
      resolution: "dismissed",
      resolveReason: "fixed by hand in Creem",
      resolvedByAdminId: "adm_bo55",
    });
    expect(await db.subscription.findUnique({ where: { id: s.id } })).toMatchObject({ status: "ACTIVE" });
    expect(await db.auditLog.count({ where: { action: "ADMIN_DISMISS_BILLING_DRIFT", targetId: s.userId } })).toBe(1);
    expect((await dismiss(drift.id)).code).toBe("drift_resolved");

    const resolved = await list("state=resolved&limit=100");
    expect(resolved.data.items.map((i: { id: string }) => i.id)).toContain(drift.id);
  });
});
