/**
 * @jest-environment node
 *
 * Backoffice Step 3.2 — daily cost rollups and the admin cost API:
 * - `rollup-costs` recomputes `cost_daily`, `cost_daily_accounts`,
 *   `cost_daily_user_breakdown`, `revenue_daily`, and `usage_snapshot_daily`
 *   matching raw `ai_cost_records` and `billing_events` sums (including BIGINT
 *   totals > 2^31-1).
 * - Idempotent recomputation (running twice produces identical totals; late
 *   rows are picked up; past snapshots keep point-in-time storage).
 * - Creem tax & fee extraction (`amount_paid` includes `tax_amount`; no fee
 *   field in Creem payloads; refunds proportionally strip tax; duplicate resend
 *   events deduplicated by transaction/refund/dispute id).
 * - Permissions (`costs.read` vs `costs.accounts`, `email` hidden without
 *   `users.pii`, token/audience/range checks).
 * - All 7 routes answer in < 300 ms over a full seeded year of rollups.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import type { Prisma } from "@/server/db/generated/client";
import { env } from "@/server/env";
import { readCreemEventFinancials } from "@/server/billing/creem";
import { recordDirectEmailSent } from "@/server/email/send";
import { rollupCosts, rollupDay } from "@/server/jobs/rollup-costs";
import { runJob } from "@/server/jobs/registry";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { GET as summaryGET } from "@/app/api/v1/admin/costs/summary/route";
import { GET as timeseriesGET } from "@/app/api/v1/admin/costs/timeseries/route";
import { GET as breakdownGET } from "@/app/api/v1/admin/costs/breakdown/route";
import { GET as unitEconGET } from "@/app/api/v1/admin/costs/unit-economics/route";
import { GET as topAccountsGET } from "@/app/api/v1/admin/costs/top-accounts/route";
import { GET as userCostsGET } from "@/app/api/v1/admin/users/[id]/costs/route";
import { GET as snapshotGET } from "@/app/api/v1/admin/usage/snapshot/route";
import { POST as cronPOST } from "@/app/api/cron/[job]/route";

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo32-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

const sfx = `${Date.now()}`.slice(-7);
const CRON_SECRET = `bo32-cron-secret-${sfx}-0123456789abcdef`;

// Isolated historical dates so parallel test suites (dated today or 2000/2001) never collide.
const DAY_1 = new Date("2020-06-14T00:00:00.000Z");
const DAY_2 = new Date("2020-06-15T00:00:00.000Z");
const NOW_DAY_2 = new Date("2020-06-15T14:30:00.000Z");
const BENCH_START = new Date("2019-01-01T00:00:00.000Z");
const BENCH_END = new Date("2019-12-31T00:00:00.000Z");
const DAY_MS = 86_400_000;

const USER_LITE = `bo32_lite_${sfx}`;
const USER_PRO = `bo32_pro_${sfx}`;
const USER_FREE = `bo32_free_${sfx}`;
const USERS = [USER_LITE, USER_PRO, USER_FREE];
const ACC_LITE = `bo32_acc_lite_${sfx}`;
const ACC_PRO = `bo32_acc_pro_${sfx}`;
const ACC_FREE = `bo32_acc_free_${sfx}`;
const ACCOUNTS = [ACC_LITE, ACC_PRO, ACC_FREE];

const createdCostRecordIds: string[] = [];
const createdBillingEventIds: string[] = [];

async function callAdmin(
  handler: RouteHandler<Record<string, string>>,
  urlPath: string,
  perms: string[],
  params: Record<string, string> = {},
  audience = AUDIENCE
) {
  const token = await signTestAdminToken({
    key,
    audience,
    method: "GET",
    path: urlPath,
    perms,
  });
  const req = new NextRequest(`http://localhost:3000${urlPath}`, {
    method: "GET",
    headers: { authorization: `Backoffice ${token}` },
  });
  return handler(req, { params: Promise.resolve(params) });
}

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  mutableEnv.CRON_SECRET = CRON_SECRET;

  await db.user.createMany({
    data: [
      { id: USER_LITE, email: `${USER_LITE}@example.com`, name: "Lite User", emailVerified: true },
      { id: USER_PRO, email: `${USER_PRO}@example.com`, name: "Pro User", emailVerified: true },
      { id: USER_FREE, email: `${USER_FREE}@example.com`, name: "Free User", emailVerified: true },
    ],
  });
  await db.creditAccount.createMany({
    data: [
      { id: ACC_LITE, userId: USER_LITE, allowancePlan: "LITE", planBalance: 500 },
      { id: ACC_PRO, userId: USER_PRO, allowancePlan: "PRO", planBalance: 2000 },
      { id: ACC_FREE, userId: USER_FREE, allowancePlan: "FREE", planBalance: 80 },
    ],
  });
  await db.subscription.createMany({
    data: [
      {
        userId: USER_LITE,
        plan: "LITE",
        interval: "month",
        status: "ACTIVE",
        providerSubscriptionId: `sub_lite_${sfx}`,
        currentPeriodEnd: new Date("2020-07-15T00:00:00.000Z"),
      },
      {
        userId: USER_PRO,
        plan: "PRO",
        interval: "year",
        status: "ACTIVE",
        providerSubscriptionId: `sub_pro_${sfx}`,
        currentPeriodEnd: new Date("2021-06-15T00:00:00.000Z"),
      },
    ],
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.costDaily.deleteMany({
    where: {
      OR: [
        { day: { gte: DAY_1, lte: DAY_2 } },
        { day: { gte: BENCH_START, lte: BENCH_END } },
      ],
    },
  });
  await db.costDailyAccount.deleteMany({
    where: {
      OR: [
        { day: { gte: DAY_1, lte: DAY_2 } },
        { day: { gte: BENCH_START, lte: BENCH_END } },
      ],
    },
  });
  await db.costDailyUserBreakdown.deleteMany({
    where: {
      OR: [
        { day: { gte: DAY_1, lte: DAY_2 } },
        { day: { gte: BENCH_START, lte: BENCH_END } },
      ],
    },
  });
  await db.revenueDaily.deleteMany({
    where: {
      OR: [
        { day: { gte: DAY_1, lte: DAY_2 } },
        { day: { gte: BENCH_START, lte: BENCH_END } },
      ],
    },
  });
  await db.usageSnapshotDaily.deleteMany({
    where: {
      OR: [
        { day: { gte: DAY_1, lte: DAY_2 } },
        { day: { gte: BENCH_START, lte: BENCH_END } },
      ],
    },
  });
  await db.emailSendDaily.deleteMany({
    where: { day: { gte: DAY_1, lte: DAY_2 } },
  });
  if (createdCostRecordIds.length > 0) {
    await db.aiCostRecord.deleteMany({ where: { id: { in: createdCostRecordIds } } });
  }
  if (createdBillingEventIds.length > 0) {
    await db.billingEvent.deleteMany({ where: { id: { in: createdBillingEventIds } } });
  }
  await db.notification.deleteMany({ where: { userId: { in: USERS } } });
  await db.attachment.deleteMany({ where: { ownerId: { in: USERS } } });
  await db.speechCache.deleteMany({ where: { key: { contains: `bo32_${sfx}` } } });
  await db.dataExport.deleteMany({ where: { userId: { in: USERS } } });
  await db.supportTicket.deleteMany({ where: { userId: { in: USERS } } });
  await db.subscription.deleteMany({ where: { userId: { in: USERS } } });
  await db.creditAccount.deleteMany({ where: { id: { in: ACCOUNTS } } });
  await db.user.deleteMany({ where: { id: { in: USERS } } });
  await db.jobRun.deleteMany({ where: { job: "rollup-costs" } });
});

beforeEach(() => {
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
});

describe("Backoffice Step 3.2 — Creem payload financial extraction", () => {
  test("strips tax_amount from amount_paid and reports null fee when Creem sends no fee field", () => {
    const paid = readCreemEventFinancials("subscription.paid", {
      id: "sub_1",
      last_transaction: {
        id: "tran_1",
        amount: 1000,
        amount_paid: 1210,
        tax_amount: 210,
        tax_country: "NL",
      },
    });
    expect(paid).toMatchObject({
      transactionId: "tran_1",
      grossPaymentCents: 1000,
      taxCents: 210,
      feeCents: null,
    });

    // Discounted payment without tax_amount
    const discounted = readCreemEventFinancials("subscription.paid", {
      id: "sub_2",
      last_transaction: {
        id: "tran_2",
        amount: 1000,
        discount_amount: 200,
        amount_paid: 968,
        tax_amount: 168,
      },
    });
    expect(discounted.grossPaymentCents).toBe(800);
    expect(discounted.taxCents).toBe(168);

    // Fallback when amount_paid is omitted
    const fallback = readCreemEventFinancials("subscription.paid", {
      id: "sub_3",
      last_transaction: { id: "tran_3", amount: 999, discount_amount: 100 },
    });
    expect(fallback.grossPaymentCents).toBe(899);

    // Proportional tax strip on partial refund
    const refund = readCreemEventFinancials("refund.created", {
      id: "ref_1",
      refund_amount: 605,
      transaction: { id: "tran_1", amount_paid: 1210, tax_amount: 210 },
    });
    expect(refund.refundId).toBe("ref_1");
    expect(refund.refundExTaxCents).toBe(500);
    expect(refund.refundTaxCents).toBe(105);

    // Dispute with tax stripped
    const dispute = readCreemEventFinancials("dispute.created", {
      id: "disp_1",
      amount: 1210,
      transaction: { id: "tran_1", amount_paid: 1210, tax_amount: 210 },
    });
    expect(dispute.disputeId).toBe("disp_1");
    expect(dispute.disputeExTaxCents).toBe(1000);
  });
});

describe("Backoffice Step 3.2 — rollup-costs job accuracy & idempotency", () => {
  const rec = (
    overrides: Partial<Parameters<typeof db.aiCostRecord.create>[0]["data"]> & {
      createdAt: Date;
      billedAccountId: string;
      actorId: string;
    }
  ) => {
    const id = `bo32_rec_${crypto.randomUUID()}`;
    createdCostRecordIds.push(id);
    return {
      id,
      kind: "TEXT" as const,
      status: "COMPLETED" as const,
      modelKey: "text-economy",
      providerModelId: "gemini-3.1-flash-lite",
      payerPlan: "LITE" as const,
      payerInterval: "month",
      inputTokens: 1000,
      audioInputTokens: 0,
      outputTokens: 500,
      thoughtTokens: 100,
      searches: 1,
      searchQueries: 2,
      searchInputTokens: 0,
      searchOutputTokens: 0,
      audioSeconds: 0,
      chars: 0,
      images: 0,
      providerCostMicroUsd: 25_000,
      creditsCharged: 20,
      listValueMicroUsd: 40_000,
      realizedValueMicroUsd: 124_750,
      usdPerCreditMicro: 6_238,
      priceBookVersion: "2026-11-24.1",
      ...overrides,
    };
  };

  beforeAll(async () => {
    // Day 1 (2020-06-14): 2 calls on LITE, 1 failed call on FREE
    await db.aiCostRecord.createMany({
      data: [
        rec({
          createdAt: new Date("2020-06-14T08:00:00.000Z"),
          billedAccountId: ACC_LITE,
          actorId: USER_LITE,
          payerPlan: "LITE",
          payerInterval: "month",
          kind: "TEXT",
          modelKey: "text-economy",
          providerCostMicroUsd: 1_500_000_000, // large to verify BIGINT > 2^31-1 when summed
          creditsCharged: 100,
          listValueMicroUsd: 200_000,
          realizedValueMicroUsd: 623_750,
          searches: 2,
          searchQueries: 3,
          outputTokens: 2000,
        }),
        rec({
          createdAt: new Date("2020-06-14T12:00:00.000Z"),
          billedAccountId: ACC_LITE,
          actorId: USER_LITE,
          payerPlan: "LITE",
          payerInterval: "month",
          kind: "TEXT",
          modelKey: "text-economy",
          providerCostMicroUsd: 1_500_000_000, // sum = 3,000,000,000 > INT32_MAX
          creditsCharged: 100,
          listValueMicroUsd: 200_000,
          realizedValueMicroUsd: 623_750,
          searches: 1,
          searchQueries: 1,
          outputTokens: 1000,
        }),
        rec({
          createdAt: new Date("2020-06-14T15:00:00.000Z"),
          billedAccountId: ACC_FREE,
          actorId: USER_FREE,
          payerPlan: "FREE",
          payerInterval: null,
          status: "FAILED",
          kind: "TEXT",
          modelKey: "text-economy",
          providerCostMicroUsd: 0,
          creditsCharged: 0,
          listValueMicroUsd: 0,
          realizedValueMicroUsd: 0,
          searches: 0,
          searchQueries: 0,
          outputTokens: 0,
        }),
      ],
    });

    // Day 2 (2020-06-15): PRO own call + FREE user acting inside PRO's workspace (OTHER_WORKSPACE) + SPEECH call
    await db.aiCostRecord.createMany({
      data: [
        rec({
          createdAt: new Date("2020-06-15T09:00:00.000Z"),
          billedAccountId: ACC_PRO,
          actorId: USER_PRO,
          payerPlan: "PRO",
          payerInterval: "year",
          kind: "TEXT",
          modelKey: "text-standard",
          providerCostMicroUsd: 300_000,
          creditsCharged: 50,
          listValueMicroUsd: 100_000,
          realizedValueMicroUsd: 201_190,
          searches: 3,
          searchQueries: 4,
          outputTokens: 4000,
        }),
        rec({
          createdAt: new Date("2020-06-15T10:00:00.000Z"),
          billedAccountId: ACC_PRO,
          actorId: USER_FREE, // collaborator in PRO's workspace!
          payerPlan: "PRO",
          payerInterval: "year",
          kind: "ANNOTATION_REPLY",
          modelKey: "text-standard",
          providerCostMicroUsd: 150_000,
          creditsCharged: 25,
          listValueMicroUsd: 50_000,
          realizedValueMicroUsd: 100_595,
          searches: 0,
          searchQueries: 0,
          outputTokens: 1000,
        }),
        rec({
          createdAt: new Date("2020-06-15T11:00:00.000Z"),
          billedAccountId: ACC_LITE,
          actorId: USER_LITE,
          payerPlan: "LITE",
          payerInterval: "month",
          kind: "SPEECH",
          modelKey: "speech-natural",
          providerCostMicroUsd: 20_000,
          creditsCharged: 10,
          listValueMicroUsd: 20_000,
          realizedValueMicroUsd: 62_375,
          searches: 0,
          searchQueries: 0,
          outputTokens: 0,
          audioSeconds: 60.5,
        }),
      ],
    });

    // Billing events on Day 2: 1 LITE payment (with VAT), 1 duplicate resend of same tx, 1 partial refund, 1 PRO yearly payment, 1 dispute
    const mkEvt = (
      type: string,
      providerEventId: string,
      userId: string,
      receivedAt: Date,
      object: Record<string, unknown>
    ) => {
      const id = `bo32_evt_${crypto.randomUUID()}`;
      createdBillingEventIds.push(id);
      return {
        id,
        provider: "creem",
        providerEventId,
        type,
        status: "PROCESSED",
        userId,
        receivedAt,
        payload: { id: providerEventId, eventType: type, object } as Prisma.InputJsonValue,
      };
    };

    await db.billingEvent.createMany({
      data: [
        mkEvt("subscription.paid", `evt_lite_1_${sfx}`, USER_LITE, new Date("2020-06-15T06:00:00.000Z"), {
          id: `sub_lite_${sfx}`,
          metadata: { userId: USER_LITE, plan: "LITE", interval: "month" },
          last_transaction: { id: `tran_lite_${sfx}`, amount: 499, amount_paid: 599, tax_amount: 100 },
        }),
        // Manual resend with different event id, same transaction id → must be deduplicated!
        mkEvt("subscription.paid", `evt_lite_dup_${sfx}`, USER_LITE, new Date("2020-06-15T06:05:00.000Z"), {
          id: `sub_lite_${sfx}`,
          metadata: { userId: USER_LITE, plan: "LITE", interval: "month" },
          last_transaction: { id: `tran_lite_${sfx}`, amount: 499, amount_paid: 599, tax_amount: 100 },
        }),
        mkEvt("subscription.paid", `evt_pro_1_${sfx}`, USER_PRO, new Date("2020-06-15T07:00:00.000Z"), {
          id: `sub_pro_${sfx}`,
          metadata: { userId: USER_PRO, plan: "PRO", interval: "year" },
          last_transaction: { id: `tran_pro_${sfx}`, amount: 16900, amount_paid: 16900, tax_amount: 0 },
        }),
        mkEvt("refund.created", `evt_ref_1_${sfx}`, USER_LITE, new Date("2020-06-15T08:00:00.000Z"), {
          id: `ref_lite_${sfx}`,
          refund_amount: 240,
          subscription: { id: `sub_lite_${sfx}`, metadata: { plan: "LITE", interval: "month" } },
          transaction: { id: `tran_lite_${sfx}`, amount_paid: 599, tax_amount: 100 },
        }),
        mkEvt("dispute.created", `evt_disp_1_${sfx}`, USER_LITE, new Date("2020-06-15T08:30:00.000Z"), {
          id: `disp_lite_${sfx}`,
          amount: 599,
          subscription: { id: `sub_lite_${sfx}`, metadata: { plan: "LITE", interval: "month" } },
          transaction: { id: `tran_lite_${sfx}`, amount_paid: 599, tax_amount: 100 },
        }),
      ],
    });

    // Usage snapshot inputs on Day 2: notification emails + direct auth email + storage rows
    await db.notification.create({
      data: {
        userId: USER_LITE,
        type: "MENTIONED",
        payload: {},
        emailStatus: "SENT",
        createdAt: new Date("2020-06-15T09:30:00.000Z"),
      },
    });
    await recordDirectEmailSent("verify-email", new Date("2020-06-15T09:45:00.000Z"));
    await recordDirectEmailSent("reset-password", new Date("2020-06-15T09:50:00.000Z"));

    await db.attachment.create({
      data: {
        ownerId: USER_LITE,
        kind: "DOCUMENT",
        status: "READY",
        providerId: `klecx/test/bo32_${sfx}/doc1`,
        resourceType: "raw",
        mime: "text/plain",
        bytes: 4096,
        originalName: "doc.txt",
      },
    });
    await db.speechCache.create({
      data: {
        key: `bo32_${sfx}_clip1`,
        provider: "gemini",
        modelId: "tts",
        voiceId: "v1",
        chars: 120,
        seconds: 12.5,
        storageId: `klecx/test/bo32_${sfx}/clip1`,
        mime: "audio/mpeg",
        bytes: 8192,
      },
    });
    await db.dataExport.create({
      data: {
        userId: USER_PRO,
        status: "READY",
        storageId: `klecx/test/bo32_${sfx}/export1`,
        bytes: 16384,
      },
    });
    const ticket = await db.supportTicket.create({
      data: { userId: USER_LITE, email: `${USER_LITE}@example.com`, topic: "billing", message: "help" },
    });
    await db.supportAttachment.create({
      data: {
        ticketId: ticket.id,
        providerId: `klecx/test/bo32_${sfx}/shot1`,
        mime: "image/png",
        bytes: 2048,
      },
    });
  });

  test("rollup matches raw records (including BIGINT sums), is idempotent, and handles late rows", async () => {
    const first = await rollupCosts(NOW_DAY_2);
    expect(first).toMatchObject({ days: 2, failed: 0, more: false });

    // Running twice yields identical rollup rows (recompute, never increment)
    const second = await rollupCosts(NOW_DAY_2);
    expect(second).toEqual(first);

    // Day 1 BIGINT sum check: 1.5e9 + 1.5e9 = 3.0e9 (> INT32_MAX = 2.147e9)
    const day1Lite = await db.costDaily.findUniqueOrThrow({
      where: {
        day_kind_modelKey_payerPlan: {
          day: DAY_1,
          kind: "TEXT",
          modelKey: "text-economy",
          payerPlan: "LITE",
        },
      },
    });
    expect(day1Lite.calls).toBe(2);
    expect(day1Lite.failedCalls).toBe(0);
    expect(day1Lite.providerCostMicroUsd).toBe(BigInt(3_000_000_000));
    expect(day1Lite.creditsCharged).toBe(BigInt(200));
    expect(day1Lite.distinctPayers).toBe(1);

    const day1Free = await db.costDaily.findUniqueOrThrow({
      where: {
        day_kind_modelKey_payerPlan: {
          day: DAY_1,
          kind: "TEXT",
          modelKey: "text-economy",
          payerPlan: "FREE",
        },
      },
    });
    expect(day1Free.calls).toBe(1);
    expect(day1Free.failedCalls).toBe(1);

    // Revenue deduplication + ex-tax check on Day 2
    const liteRev = await db.revenueDaily.findUniqueOrThrow({
      where: { day_plan_interval: { day: DAY_2, plan: "LITE", interval: "month" } },
    });
    expect(liteRev.paymentCount).toBe(1); // duplicate resend deduplicated!
    expect(liteRev.grossRevenueMicroUsd).toBe(BigInt(4_990_000)); // 599 - 100 = 499 cents
    expect(liteRev.taxMicroUsd).toBe(BigInt(1_000_000)); // 100 cents
    expect(liteRev.feeMicroUsd).toBeNull(); // Creem has no fee field
    expect(liteRev.refundCount).toBe(1);
    expect(liteRev.refundsMicroUsd).toBe(BigInt(2_000_000)); // round(240 * 499 / 599) = 200 cents
    expect(liteRev.disputeCount).toBe(1);
    expect(liteRev.disputesMicroUsd).toBe(BigInt(4_990_000));

    // Usage snapshot on Day 2
    const snap = await db.usageSnapshotDaily.findUniqueOrThrow({ where: { day: DAY_2 } });
    expect(snap.emailsNotification).toBeGreaterThanOrEqual(1);
    expect(snap.emailsAuth).toBe(2);
    expect(snap.emailsSent).toBe(snap.emailsNotification + snap.emailsAuth);
    expect(snap.attachmentBytes).toBeGreaterThanOrEqual(BigInt(4096));
    expect(snap.speechCacheBytes).toBeGreaterThanOrEqual(BigInt(8192));
    expect(snap.speechCacheEntries).toBeGreaterThanOrEqual(1);
    expect(snap.exportBytes).toBeGreaterThanOrEqual(BigInt(16384));
    expect(snap.supportScreenshotBytes).toBeGreaterThanOrEqual(BigInt(2048));
    expect(snap.payingLiteMonth).toBeGreaterThanOrEqual(1);
    expect(snap.payingProYear).toBeGreaterThanOrEqual(1);
    expect(snap.capturedAt).toEqual(NOW_DAY_2);

    // Day 1 was first rolled up after it ended: emails and active accounts are
    // counted, but storage and paying accounts can't be read for a past day, so
    // they are "not captured" rather than today's numbers.
    const pastSnap = await db.usageSnapshotDaily.findUniqueOrThrow({ where: { day: DAY_1 } });
    expect(pastSnap.capturedAt).toBeNull();
    expect(pastSnap.attachmentBytes).toBe(BigInt(0));
    expect(pastSnap.payingLiteMonth).toBe(0);

    // Late row inserted on Day 1 is picked up on re-run without doubling earlier rows
    const lateRow = rec({
      createdAt: new Date("2020-06-14T23:55:00.000Z"),
      billedAccountId: ACC_FREE,
      actorId: USER_FREE,
      payerPlan: "FREE",
      payerInterval: null,
      kind: "TEXT",
      modelKey: "text-economy",
      providerCostMicroUsd: 5_000,
      creditsCharged: 5,
      listValueMicroUsd: 10_000,
      realizedValueMicroUsd: 0,
    });
    await db.aiCostRecord.create({ data: lateRow });
    await rollupDay(DAY_1, NOW_DAY_2);
    const updatedDay1Free = await db.costDaily.findUniqueOrThrow({
      where: {
        day_kind_modelKey_payerPlan: {
          day: DAY_1,
          kind: "TEXT",
          modelKey: "text-economy",
          payerPlan: "FREE",
        },
      },
    });
    expect(updatedDay1Free.calls).toBe(2);
    expect(updatedDay1Free.failedCalls).toBe(1);
    expect(updatedDay1Free.providerCostMicroUsd).toBe(BigInt(5_000));
  });

  test("cron route runs rollup-costs with explicit backfill range and validates range", async () => {
    const req = new NextRequest(
      "http://localhost:3000/api/cron/rollup-costs?from=2020-06-14&to=2020-06-15",
      { method: "POST", headers: { authorization: `Bearer ${CRON_SECRET}` } }
    );
    const res = await cronPOST(req, { params: Promise.resolve({ job: "rollup-costs" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ job: "rollup-costs", status: "SUCCEEDED", result: { days: 2 } });

    const run = await runJob("rollup-costs", NOW_DAY_2, {
      rollup: { from: DAY_1, to: DAY_2 },
    });
    expect(run.status).toBe("SUCCEEDED");
  });
});

describe("Backoffice Step 3.2 — admin cost API routes, permissions, privacy & range limits", () => {
  test("summary, timeseries, breakdown, unit-economics, and usage snapshot return accurate aggregates", async () => {
    // Summary for Day 2 vs previous period (Day 1)
    const sumRes = await callAdmin(
      summaryGET,
      "/api/v1/admin/costs/summary?from=2020-06-15&to=2020-06-15",
      ["costs.read"]
    );
    expect(sumRes.status).toBe(200);
    const sum = (await sumRes.json()).data;
    expect(sum.range).toEqual({ from: "2020-06-15", to: "2020-06-15", days: 1 });
    expect(sum.current.calls).toBe(3);
    expect(sum.current.providerCostMicroUsd).toBe(470_000);
    expect(sum.current.grossRevenueMicroUsd).toBe(173_990_000); // $4.99 + $169.00
    expect(sum.current.refundsMicroUsd).toBe(2_000_000);
    expect(sum.current.netRevenueBeforeFeesMicroUsd).toBe(171_990_000);
    expect(sum.current.providerFeeMicroUsd).toBeNull();
    expect(sum.current.breakageMicroUsd).toBe(
      171_990_000 - sum.current.realizedValueMicroUsd
    );
    expect(sum.previous.from).toBe("2020-06-14");
    expect(sum.previous.providerCostMicroUsd).toBe(3_000_005_000);
    expect(sum.searches.month).toBe("2020-06");
    expect(sum.searches.freeRequestsPerMonth).toBe(5000);
    expect(sum.searches.dailyRequestCap).toBe(1500);

    // Timeseries grouped by kind
    const tsRes = await callAdmin(
      timeseriesGET,
      "/api/v1/admin/costs/timeseries?from=2020-06-14&to=2020-06-15&groupBy=kind",
      ["costs.read"]
    );
    expect(tsRes.status).toBe(200);
    const ts = (await tsRes.json()).data;
    expect(ts.days).toHaveLength(2);
    expect(ts.days[1].groups.SPEECH.audioSeconds).toBe(60.5);
    expect(ts.days[1].grossRevenueMicroUsd).toBe(173_990_000);

    // Breakdown by model
    const brRes = await callAdmin(
      breakdownGET,
      "/api/v1/admin/costs/breakdown?from=2020-06-15&to=2020-06-15&by=model",
      ["costs.read"]
    );
    expect(brRes.status).toBe(200);
    const br = (await brRes.json()).data;
    const std = br.rows.find((r: { key: string }) => r.key === "text-standard");
    expect(std).toMatchObject({
      calls: 2,
      providerCostMicroUsd: 450_000,
      avgCostPerCallMicroUsd: 225_000,
      costPer1kOutputTokensMicroUsd: 90_000, // 450_000 / 5000 * 1000
    });

    // Unit economics
    const ueRes = await callAdmin(
      unitEconGET,
      "/api/v1/admin/costs/unit-economics?from=2020-06-14&to=2020-06-15",
      ["costs.read"]
    );
    expect(ueRes.status).toBe(200);
    const ue = (await ueRes.json()).data;
    const liteMonth = ue.rows.find(
      (r: { plan: string; interval: string | null }) => r.plan === "LITE" && r.interval === "month"
    );
    expect(liteMonth.activeAccounts).toBe(1);
    expect(liteMonth.providerCostMeanMicroUsd).toBe(3_000_020_000);
    expect(liteMonth.providerCostMedianMicroUsd).toBe(3_000_020_000);
    expect(liteMonth.providerCostP95MicroUsd).toBe(3_000_020_000);
    expect(liteMonth.accountsOverPaymentCount).toBe(1); // $3,000 >> prorated $4.99

    // Usage snapshot
    const snapRes = await callAdmin(
      snapshotGET,
      "/api/v1/admin/usage/snapshot?from=2020-06-15&to=2020-06-15",
      ["costs.read"]
    );
    expect(snapRes.status).toBe(200);
    const snapData = (await snapRes.json()).data;
    expect(snapData.latest.day).toBe("2020-06-15");
    expect(snapData.latest.emails.authAndTransactional).toBe(2);
    expect(snapData.latest.storage.totalBytes).toBeGreaterThanOrEqual(4096 + 8192 + 16384 + 2048);
    expect(snapData.latest.captured).toBe(true);

    const pastRes = await callAdmin(
      snapshotGET,
      "/api/v1/admin/usage/snapshot?from=2020-06-14&to=2020-06-14",
      ["costs.read"]
    );
    const past = (await pastRes.json()).data.latest;
    expect(past).toMatchObject({
      day: "2020-06-14",
      captured: false,
      storage: null,
      accounts: { payingTotal: null, payingByPlan: null, payingByPlanInterval: null },
    });
  });

  test("top-accounts requires costs.accounts and hides email without users.pii", async () => {
    // costs.read alone → 403
    const denied = await callAdmin(
      topAccountsGET,
      "/api/v1/admin/costs/top-accounts?from=2020-06-14&to=2020-06-15",
      ["costs.read"]
    );
    expect(denied.status).toBe(403);

    // costs.accounts without users.pii → email is null
    const noPiiRes = await callAdmin(
      topAccountsGET,
      "/api/v1/admin/costs/top-accounts?from=2020-06-14&to=2020-06-15&limit=2",
      ["costs.accounts"]
    );
    expect(noPiiRes.status).toBe(200);
    const noPii = (await noPiiRes.json()).data;
    expect(noPii.hasPii).toBe(false);
    expect(noPii.accounts).toHaveLength(2);
    expect(noPii.accounts[0].billedAccountId).toBe(ACC_LITE);
    expect(noPii.accounts[0].email).toBeNull();
    expect(JSON.stringify(noPii)).not.toContain("@example.com");

    // costs.accounts + users.pii → email populated
    const withPiiRes = await callAdmin(
      topAccountsGET,
      "/api/v1/admin/costs/top-accounts?from=2020-06-14&to=2020-06-15&limit=2",
      ["costs.accounts", "users.pii"]
    );
    expect(withPiiRes.status).toBe(200);
    const withPii = (await withPiiRes.json()).data;
    expect(withPii.hasPii).toBe(true);
    expect(withPii.accounts[0].email).toBe(`${USER_LITE}@example.com`);
  });

  test("users/:id/costs splits paid-by-user vs other-workspaces without workspace ids", async () => {
    const res = await callAdmin(
      userCostsGET,
      `/api/v1/admin/users/${USER_FREE}/costs?from=2020-06-14&to=2020-06-15`,
      ["costs.accounts"],
      { id: USER_FREE }
    );
    expect(res.status).toBe(200);
    const data = (await res.json()).data;
    expect(data.userId).toBe(USER_FREE);
    // USER_FREE had 2 calls on Day 1 paid by themselves (1 failed, 1 completed)
    expect(data.paidByUser.calls).toBe(2);
    expect(data.paidByUser.failedCalls).toBe(1);
    expect(data.paidByUser.providerCostMicroUsd).toBe(5_000);
    // And 1 call on Day 2 in PRO's workspace!
    expect(data.inOtherWorkspaces.calls).toBe(1);
    expect(data.inOtherWorkspaces.providerCostMicroUsd).toBe(150_000);
    expect(data.byKind.find((k: { kind: string }) => k.kind === "ANNOTATION_REPLY")?.inOtherWorkspaces.calls).toBe(1);
    expect(data.byModel.find((m: { modelKey: string }) => m.modelKey === "text-standard")?.inOtherWorkspaces.calls).toBe(1);
    expect(JSON.stringify(data)).not.toContain("workspaceId");

    // Missing user → 404
    const missing = await callAdmin(
      userCostsGET,
      "/api/v1/admin/users/does-not-exist/costs?from=2020-06-14&to=2020-06-15",
      ["costs.accounts"],
      { id: "does-not-exist" }
    );
    expect(missing.status).toBe(404);
  });

  test("enforces date range limits (<= 366 days, from <= to, valid dates)", async () => {
    // 367 days → 400 range_too_long
    const tooLong = await callAdmin(
      summaryGET,
      "/api/v1/admin/costs/summary?from=2020-01-01&to=2021-01-01",
      ["costs.read"]
    );
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error.code).toBe("range_too_long");

    // from > to → 400 invalid_range
    const inverted = await callAdmin(
      summaryGET,
      "/api/v1/admin/costs/summary?from=2020-06-20&to=2020-06-15",
      ["costs.read"]
    );
    expect(inverted.status).toBe(400);
    expect((await inverted.json()).error.code).toBe("invalid_range");

    // Impossible calendar date → 422 validation error (Errors.validation)
    const badDate = await callAdmin(
      summaryGET,
      "/api/v1/admin/costs/summary?from=2020-02-31&to=2020-03-01",
      ["costs.read"]
    );
    expect(badDate.status).toBe(422);
    expect((await badDate.json()).error.code).toBe("validation_error");

    // Exercise remaining timeseries groupBy and breakdown by variants
    for (const groupBy of ["none", "model", "plan"] as const) {
      const r = await callAdmin(
        timeseriesGET,
        `/api/v1/admin/costs/timeseries?from=2020-06-14&to=2020-06-15&groupBy=${groupBy}`,
        ["costs.read"]
      );
      expect(r.status).toBe(200);
      const d = (await r.json()).data;
      expect(d.groupBy).toBe(groupBy);
      expect(d.days).toHaveLength(2);
    }
    for (const by of ["kind", "plan"] as const) {
      const r = await callAdmin(
        breakdownGET,
        `/api/v1/admin/costs/breakdown?from=2020-06-14&to=2020-06-15&by=${by}`,
        ["costs.read"]
      );
      expect(r.status).toBe(200);
      expect((await r.json()).data.by).toBe(by);
    }
  });
});

describe("Backoffice Step 3.2 — 1-year rollup latency benchmark (< 300 ms per route)", () => {
  const DAYS_IN_YEAR = 365;

  beforeAll(async () => {
    const costDailyRows = [];
    const accountRows = [];
    const userBreakdownRows = [];
    const revenueRows = [];
    const snapshotRows = [];

    const combos = [
      { kind: "TEXT" as const, modelKey: "text-economy", payerPlan: "FREE" as const },
      { kind: "TEXT" as const, modelKey: "text-standard", payerPlan: "LITE" as const },
      { kind: "ANNOTATION_REPLY" as const, modelKey: "text-standard", payerPlan: "STANDARD" as const },
      { kind: "SPEECH" as const, modelKey: "speech-natural", payerPlan: "PRO" as const },
    ];
    const plans = [
      { plan: "LITE" as const, interval: "month" },
      { plan: "STANDARD" as const, interval: "month" },
      { plan: "PRO" as const, interval: "year" },
    ];

    for (let i = 0; i < DAYS_IN_YEAR; i++) {
      const day = new Date(BENCH_START.getTime() + i * DAY_MS);
      for (const c of combos) {
        costDailyRows.push({
          day,
          kind: c.kind,
          modelKey: c.modelKey,
          payerPlan: c.payerPlan,
          calls: 25,
          failedCalls: 1,
          inputTokens: BigInt(20_000),
          outputTokens: BigInt(10_000),
          thoughtTokens: BigInt(2_000),
          audioInputTokens: BigInt(0),
          searches: 4,
          searchQueries: 5,
          audioSeconds: c.kind === "SPEECH" ? 120 : 0,
          images: 0,
          providerCostMicroUsd: BigInt(80_000),
          creditsCharged: BigInt(150),
          listValueMicroUsd: BigInt(300_000),
          realizedValueMicroUsd: c.payerPlan === "FREE" ? BigInt(0) : BigInt(450_000),
          distinctPayers: 10,
        });
      }
      for (let a = 0; a < 15; a++) {
        const slot = plans[a % plans.length]!;
        accountRows.push({
          day,
          billedAccountId: `bo32_bench_acc_${sfx}_${a}`,
          userId: a === 0 ? USER_LITE : `bo32_bench_u_${sfx}_${a}`,
          payerPlan: slot.plan,
          payerInterval: slot.interval,
          calls: 5,
          providerCostMicroUsd: BigInt(10_000 + a * 1_500),
          creditsCharged: BigInt(30),
          listValueMicroUsd: BigInt(60_000),
          realizedValueMicroUsd: BigInt(120_000),
        });
      }
      userBreakdownRows.push(
        {
          day,
          userId: USER_LITE,
          scope: "PAID_BY_USER",
          kind: "TEXT" as const,
          modelKey: "text-standard",
          calls: 5,
          failedCalls: 0,
          providerCostMicroUsd: BigInt(10_000),
          creditsCharged: BigInt(30),
          listValueMicroUsd: BigInt(60_000),
          realizedValueMicroUsd: BigInt(120_000),
        },
        {
          day,
          userId: USER_LITE,
          scope: "OTHER_WORKSPACE",
          kind: "ANNOTATION_REPLY" as const,
          modelKey: "text-economy",
          calls: 2,
          failedCalls: 0,
          providerCostMicroUsd: BigInt(2_000),
          creditsCharged: BigInt(6),
          listValueMicroUsd: BigInt(12_000),
          realizedValueMicroUsd: BigInt(24_000),
        }
      );
      for (const p of plans) {
        revenueRows.push({
          day,
          plan: p.plan,
          interval: p.interval,
          grossRevenueMicroUsd: BigInt(9_990_000),
          taxMicroUsd: BigInt(1_000_000),
          refundsMicroUsd: BigInt(0),
          refundTaxMicroUsd: BigInt(0),
          disputesMicroUsd: BigInt(0),
          feeMicroUsd: null,
          paymentCount: 1,
          refundCount: 0,
          disputeCount: 0,
        });
      }
      snapshotRows.push({
        day,
        capturedAt: new Date(day.getTime() + 23 * 3_600_000),
        attachmentBytes: BigInt(50_000_000),
        attachmentCount: 120,
        speechCacheBytes: BigInt(12_000_000),
        speechCacheEntries: 80,
        speechCacheSeconds: 2400,
        exportBytes: BigInt(5_000_000),
        supportScreenshotBytes: BigInt(1_000_000),
        emailsSent: 42,
        emailsNotification: 30,
        emailsAuth: 12,
        activeAccounts: 15,
        payingLiteMonth: 5,
        payingLiteYear: 0,
        payingStandardMonth: 5,
        payingStandardYear: 0,
        payingProMonth: 0,
        payingProYear: 5,
      });
    }

    await db.costDaily.createMany({ data: costDailyRows });
    await db.costDailyAccount.createMany({ data: accountRows });
    await db.costDailyUserBreakdown.createMany({ data: userBreakdownRows });
    await db.revenueDaily.createMany({ data: revenueRows });
    await db.usageSnapshotDaily.createMany({ data: snapshotRows });
  }, 30_000);

  test("each of the 7 routes answers over 365 days of rollups in < 300 ms", async () => {
    const q = "from=2019-01-01&to=2019-12-31";
    const cases: {
      name: string;
      handler: RouteHandler<Record<string, string>>;
      url: string;
      perms: string[];
      params?: Record<string, string>;
    }[] = [
      { name: "summary", handler: summaryGET, url: `/api/v1/admin/costs/summary?${q}`, perms: ["costs.read"] },
      { name: "timeseries (kind)", handler: timeseriesGET, url: `/api/v1/admin/costs/timeseries?${q}&groupBy=kind`, perms: ["costs.read"] },
      { name: "breakdown (model)", handler: breakdownGET, url: `/api/v1/admin/costs/breakdown?${q}&by=model`, perms: ["costs.read"] },
      { name: "unit-economics", handler: unitEconGET, url: `/api/v1/admin/costs/unit-economics?${q}`, perms: ["costs.read"] },
      { name: "top-accounts", handler: topAccountsGET, url: `/api/v1/admin/costs/top-accounts?${q}&limit=50`, perms: ["costs.accounts"] },
      { name: "users/:id/costs", handler: userCostsGET, url: `/api/v1/admin/users/${USER_LITE}/costs?${q}`, perms: ["costs.accounts"], params: { id: USER_LITE } },
      { name: "usage/snapshot", handler: snapshotGET, url: `/api/v1/admin/usage/snapshot?${q}`, perms: ["costs.read"] },
    ];

    // Warm up connection pool once before timing
    await callAdmin(summaryGET, `/api/v1/admin/costs/summary?${q}`, ["costs.read"]);

    for (const c of cases) {
      const t0 = performance.now();
      const res = await callAdmin(c.handler, c.url, c.perms, c.params ?? {});
      const ms = performance.now() - t0;
      expect(res.status).toBe(200);
      expect({ route: c.name, under300ms: ms < 300, ms: Math.round(ms) }).toMatchObject({
        route: c.name,
        under300ms: true,
      });
    }
  });
});
