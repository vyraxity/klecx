/**
 * @jest-environment node
 *
 * Backoffice Step 3.5 — cost alerts (`cost_daily_spike`, `account_cost_spike`,
 * `plan_margin_negative`, `budget_exceeded`), `monitoring_settings` thresholds,
 * and `GET/PUT /api/v1/admin/monitoring/thresholds` + `/api/v1/admin/costs/budget`.
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { evaluateAlerts, runAlertChecks, ALERT_THRESHOLDS } from "@/server/monitoring/alerts";
import { getMonitoringThresholds } from "@/server/monitoring/thresholds";
import { renderEmail } from "@/server/email/send";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import { GET as getThresholds, PUT as putThresholds } from "@/app/api/v1/admin/monitoring/thresholds/route";
import { GET as getBudget, PUT as putBudget } from "@/app/api/v1/admin/costs/budget/route";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock-alert" })) };
});

const key = newTestSigningKey("step-3-5-key");
const AUDIENCE = "klecx-local";
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

// Fixed UTC date far from real data so rollup rows never collide with other suites.
const NOW = new Date("2031-06-15T14:00:00.000Z");
const TODAY = new Date("2031-06-15T00:00:00.000Z");
const DAY_MS = 86_400_000;
const dayOffset = (days: number) => new Date(TODAY.getTime() + days * DAY_MS);

async function cleanStep35() {
  await db.monitoringSetting.deleteMany({});
  await db.costDaily.deleteMany({ where: { day: { gte: dayOffset(-20), lte: dayOffset(2) } } });
  await db.costDailyAccount.deleteMany({ where: { day: { gte: dayOffset(-20), lte: dayOffset(2) } } });
  await db.monitoringAlert.deleteMany({
    where: {
      OR: [
        { key: "cost_daily_spike" },
        { key: { startsWith: "budget_exceeded" } },
        { key: { startsWith: "account_cost_spike:usr_35_" } },
        { key: { startsWith: "plan_margin_negative:" } },
      ],
    },
  });
  await db.auditLog.deleteMany({
    where: { action: { in: ["ADMIN_UPDATE_MONITORING_THRESHOLDS", "ADMIN_SET_AI_BUDGET"] } },
  });
}

beforeAll(() => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
});

afterAll(async () => {
  await cleanStep35();
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
});

beforeEach(async () => {
  resetInMemoryRateLimits();
  await cleanStep35();
});

async function signedReq(
  method: "GET" | "PUT",
  urlPath: string,
  perms: string[],
  body?: unknown,
  opts?: { audience?: string; reason?: string; idempotencyKey?: string }
) {
  const rawBody = body === undefined ? undefined : JSON.stringify(body);
  const token = await signTestAdminToken({
    key,
    audience: opts?.audience ?? AUDIENCE,
    method,
    path: urlPath,
    body: rawBody,
    perms,
    reason: opts?.reason,
  });
  const headers: Record<string, string> = { authorization: `Backoffice ${token}` };
  if (rawBody !== undefined) headers["content-type"] = "application/json";
  if (opts?.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
  return new NextRequest(`http://localhost:3000${urlPath}`, { method, headers, body: rawBody });
}

describe("Backoffice Step 3.5 — cost alerts in evaluateAlerts()", () => {
  test("cost_daily_spike fires when today > N × 14-day average and >= min USD", async () => {
    // Seed 14 previous days at $2/day ($28 total → $2/day avg).
    for (let d = -14; d <= -1; d++) {
      await db.costDaily.create({
        data: {
          day: dayOffset(d),
          kind: "TEXT",
          modelKey: "text-economy",
          payerPlan: "LITE",
          calls: 10,
          providerCostMicroUsd: BigInt(2_000_000),
          realizedValueMicroUsd: BigInt(5_000_000),
        },
      });
    }
    // Today = $7 (> 3 × $2 = $6, and >= $5 min USD).
    await db.costDaily.create({
      data: {
        day: TODAY,
        kind: "TEXT",
        modelKey: "text-economy",
        payerPlan: "LITE",
        calls: 35,
        providerCostMicroUsd: BigInt(7_000_000),
        realizedValueMicroUsd: BigInt(15_000_000),
      },
    });

    const alerts = await evaluateAlerts(NOW);
    const spike = alerts.find((a) => a.key === "cost_daily_spike");
    expect(spike).toBeDefined();
    expect(spike?.kind).toBe("costDailySpike");
    expect(spike?.severity).toBe("warning");
    expect(spike?.values.todayUsd).toBe(7);
    expect(spike?.values.avgUsd).toBe(2);
    expect(spike?.values.ratio).toBe(3.5);
  });

  test("cost_daily_spike respects costDailySpikeMinUsd", async () => {
    for (let d = -14; d <= -1; d++) {
      await db.costDaily.create({
        data: {
          day: dayOffset(d),
          kind: "TEXT",
          modelKey: "text-economy",
          payerPlan: "FREE",
          calls: 2,
          providerCostMicroUsd: BigInt(100_000), // $0.10/day
        },
      });
    }
    // Today = $1 (10× avg, but below default $5 min).
    await db.costDaily.create({
      data: {
        day: TODAY,
        kind: "TEXT",
        modelKey: "text-economy",
        payerPlan: "FREE",
        calls: 10,
        providerCostMicroUsd: BigInt(1_000_000),
      },
    });

    const alerts = await evaluateAlerts(NOW);
    expect(alerts.find((a) => a.key === "cost_daily_spike")).toBeUndefined();
  });

  test("account_cost_spike fires above plan monthly price or X USD, and names the account id", async () => {
    await db.costDailyAccount.createMany({
      data: [
        // LITE monthly price is $4.99 → $5.50 fires.
        {
          day: TODAY,
          billedAccountId: "acct_35_lite",
          userId: "usr_35_lite",
          payerPlan: "LITE",
          calls: 40,
          providerCostMicroUsd: BigInt(5_500_000),
        },
        // PRO monthly price is $29.99, default accountCostSpikeUsd is $15 → $16 fires.
        {
          day: TODAY,
          billedAccountId: "acct_35_pro",
          userId: "usr_35_pro",
          payerPlan: "PRO",
          calls: 100,
          providerCostMicroUsd: BigInt(16_000_000),
        },
        // FREE at $1 → below $15 spike threshold (must not treat FREE $0 monthly price as limit).
        {
          day: TODAY,
          billedAccountId: "acct_35_free",
          userId: "usr_35_free",
          payerPlan: "FREE",
          calls: 10,
          providerCostMicroUsd: BigInt(1_000_000),
        },
      ],
    });

    const alerts = await evaluateAlerts(NOW);
    const lite = alerts.find((a) => a.key === "account_cost_spike:usr_35_lite");
    const pro = alerts.find((a) => a.key === "account_cost_spike:usr_35_pro");
    const free = alerts.find((a) => a.key === "account_cost_spike:usr_35_free");

    expect(lite).toBeDefined();
    expect(lite?.kind).toBe("accountCostSpike");
    expect(lite?.values.userId).toBe("usr_35_lite");
    expect(lite?.values.limitUsd).toBe(4.99);

    expect(pro).toBeDefined();
    expect(pro?.values.userId).toBe("usr_35_pro");
    expect(pro?.values.limitUsd).toBe(15);

    expect(free).toBeUndefined();
  });

  test("plan_margin_negative fires for paid plans with 7-day realized < cost, never for FREE", async () => {
    await db.costDaily.createMany({
      data: [
        {
          day: TODAY,
          kind: "TEXT",
          modelKey: "text-standard",
          payerPlan: "STANDARD",
          calls: 25,
          providerCostMicroUsd: BigInt(12_000_000),
          realizedValueMicroUsd: BigInt(8_000_000),
        },
        // FREE always has realized = 0 → must never fire plan_margin_negative.
        {
          day: TODAY,
          kind: "TEXT",
          modelKey: "text-economy",
          payerPlan: "FREE",
          calls: 100,
          providerCostMicroUsd: BigInt(2_000_000),
          realizedValueMicroUsd: BigInt(0),
        },
      ],
    });

    const alerts = await evaluateAlerts(NOW);
    const std = alerts.find((a) => a.key === "plan_margin_negative:STANDARD");
    expect(std).toBeDefined();
    expect(std?.kind).toBe("planMarginNegative");
    expect(std?.values.plan).toBe("STANDARD");
    expect(std?.values.costUsd).toBe(12);
    expect(std?.values.realizedUsd).toBe(8);
    expect(alerts.find((a) => a.key === "plan_margin_negative:FREE")).toBeUndefined();
  });

  test("budget_exceeded fires when MTD AI cost exceeds monthlyAiBudgetMicroUsd and emails render in en/es/fr", async () => {
    await db.costDaily.create({
      data: {
        day: TODAY,
        kind: "TEXT",
        modelKey: "text-standard",
        payerPlan: "PRO",
        calls: 50,
        providerCostMicroUsd: BigInt(120_000_000), // $120 MTD
        realizedValueMicroUsd: BigInt(200_000_000),
      },
    });

    // No budget set yet → does not fire.
    const alerts = await evaluateAlerts(NOW);
    expect(alerts.find((a) => a.kind === "budgetExceeded")).toBeUndefined();

    // Set $100 budget in monitoring_settings.
    await db.monitoringSetting.create({
      data: { key: "monthlyAiBudgetMicroUsd", value: 100_000_000 },
    });

    const run = await runAlertChecks(NOW);
    const budget = run.firing.find((a) => a.key === "budget_exceeded:2031-06");
    expect(budget).toBeDefined();
    expect(budget?.kind).toBe("budgetExceeded");
    expect(budget?.severity).toBe("warning");
    expect(budget?.values.mtdUsd).toBe(120);
    expect(budget?.values.budgetUsd).toBe(100);
    expect(budget?.values.pct).toBe(120);

    // Every new alert kind renders cleanly in all 3 locales.
    for (const locale of ["en", "es", "fr"] as const) {
      const rendered = await renderEmail(
        "monitoring-alert",
        "ops@example.com",
        {
          alerts: [
            { kind: "costDailySpike", severity: "warning", values: { todayUsd: 7, avgUsd: 2, ratio: 3.5, multiplier: 3 } },
            { kind: "accountCostSpike", severity: "warning", values: { userId: "usr_1", plan: "LITE", usd: 5.5, limitUsd: 4.99 } },
            { kind: "planMarginNegative", severity: "warning", values: { plan: "STANDARD", costUsd: 12, realizedUsd: 8, calls: 25 } },
            { kind: "budgetExceeded", severity: "critical", values: { month: "2031-06", mtdUsd: 120, budgetUsd: 100, pct: 120 } },
          ],
          time: NOW.toUTCString(),
        },
        { locale }
      );
      expect(rendered.text).not.toContain("monitoringAlert.kinds.");
      expect(rendered.text).toContain("usr_1");
      expect(rendered.text).toContain("120");
    }
  });
});

describe("Backoffice Step 3.5 — thresholds and AI budget admin routes", () => {
  test("GET and PUT /api/v1/admin/monitoring/thresholds persist overrides, audit, and enforce permissions", async () => {
    // Missing token → 401.
    const unauth = await getThresholds(new NextRequest("http://localhost:3000/api/v1/admin/monitoring/thresholds"), {
      params: Promise.resolve({}),
    });
    expect(unauth.status).toBe(401);

    // Wrong audience → 401.
    const wrongAud = await getThresholds(
      await signedReq("GET", "/api/v1/admin/monitoring/thresholds", ["alerts.read"], undefined, { audience: "klecx-production" }),
      { params: Promise.resolve({}) }
    );
    expect(wrongAud.status).toBe(401);

    // Wrong permission → 403.
    const noRead = await getThresholds(await signedReq("GET", "/api/v1/admin/monitoring/thresholds", ["costs.read"]), {
      params: Promise.resolve({}),
    });
    expect(noRead.status).toBe(403);

    const noManage = await putThresholds(
      await signedReq("PUT", "/api/v1/admin/monitoring/thresholds", ["alerts.read"], { costDailySpikeMultiplier: 4 }),
      { params: Promise.resolve({}) }
    );
    expect(noManage.status).toBe(403);

    // Empty patch → 400.
    const emptyRes = await putThresholds(
      await signedReq("PUT", "/api/v1/admin/monitoring/thresholds", ["alerts.manage"], {}),
      { params: Promise.resolve({}) }
    );
    expect(emptyRes.status).toBe(400);

    // Valid PUT → updates monitoring_settings and writes audit log.
    const putRes = await putThresholds(
      await signedReq(
        "PUT",
        "/api/v1/admin/monitoring/thresholds",
        ["alerts.manage"],
        { costDailySpikeMultiplier: 4.5, accountCostSpikeUsd: 25 },
        { reason: "Raise spike limits after launch", idempotencyKey: "idem-thresh-1" }
      ),
      { params: Promise.resolve({}) }
    );
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.data.thresholds.costDailySpikeMultiplier).toBe(4.5);
    expect(putBody.data.thresholds.accountCostSpikeUsd).toBe(25);
    expect(putBody.data.defaults.costDailySpikeMultiplier).toBe(ALERT_THRESHOLDS.costDailySpikeMultiplier);
    expect(putBody.data.updatedAt).not.toBeNull();

    // GET returns the updated values alongside defaults.
    const getRes = await getThresholds(await signedReq("GET", "/api/v1/admin/monitoring/thresholds", ["alerts.read"]), {
      params: Promise.resolve({}),
    });
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.data.thresholds.costDailySpikeMultiplier).toBe(4.5);

    const audit = await db.auditLog.findFirst({ where: { action: "ADMIN_UPDATE_MONITORING_THRESHOLDS" } });
    expect(audit).not.toBeNull();
    expect(audit?.actorType).toBe("ADMIN");

    const loaded = await getMonitoringThresholds();
    expect(loaded.thresholds.accountCostSpikeUsd).toBe(25);
  });

  test("GET and PUT /api/v1/admin/costs/budget sync and clear AI budget with costs.read / costs.manage", async () => {
    // Missing permission → 403.
    const noRead = await getBudget(await signedReq("GET", "/api/v1/admin/costs/budget", ["alerts.read"]), {
      params: Promise.resolve({}),
    });
    expect(noRead.status).toBe(403);

    const noManage = await putBudget(
      await signedReq("PUT", "/api/v1/admin/costs/budget", ["costs.read"], { monthlyAiBudgetMicroUsd: 500_000_000 }),
      { params: Promise.resolve({}) }
    );
    expect(noManage.status).toBe(403);

    // Set $500 budget with costs.manage.
    const setRes = await putBudget(
      await signedReq(
        "PUT",
        "/api/v1/admin/costs/budget",
        ["costs.manage"],
        { monthlyAiBudgetMicroUsd: 500_000_000 },
        { reason: "Q4 AI budget", idempotencyKey: "idem-budget-1" }
      ),
      { params: Promise.resolve({}) }
    );
    expect(setRes.status).toBe(200);
    expect((await setRes.json()).data.monthlyAiBudgetMicroUsd).toBe(500_000_000);

    // Read back with costs.read.
    const readRes = await getBudget(await signedReq("GET", "/api/v1/admin/costs/budget", ["costs.read"]), {
      params: Promise.resolve({}),
    });
    expect(readRes.status).toBe(200);
    expect((await readRes.json()).data.monthlyAiBudgetMicroUsd).toBe(500_000_000);

    // Clear budget with null.
    const clearRes = await putBudget(
      await signedReq(
        "PUT",
        "/api/v1/admin/costs/budget",
        ["costs.manage"],
        { monthlyAiBudgetMicroUsd: null },
        { reason: "Remove budget cap", idempotencyKey: "idem-budget-2" }
      ),
      { params: Promise.resolve({}) }
    );
    expect(clearRes.status).toBe(200);
    expect((await clearRes.json()).data.monthlyAiBudgetMicroUsd).toBeNull();

    const audits = await db.auditLog.findMany({ where: { action: "ADMIN_SET_AI_BUDGET" } });
    expect(audits).toHaveLength(2);
  });
});
