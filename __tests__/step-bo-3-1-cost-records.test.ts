/**
 * @jest-environment node
 *
 * Backoffice Step 3.1 — provider price book and permanent per-call cost records:
 * - Price book values (deliberate-change guard) & catalog invariance
 * - Cost calculation per kind (TEXT, TRANSCRIPTION, SPEECH, IMAGE, TITLE, etc.)
 *   including audio tokens, thought tokens, searches, and the 2027-01-01 switch
 * - Realized value for Free, Lite monthly, Pro yearly, and admin-granted credits
 * - Idempotent upsert, skipping unfinished generations
 * - Cost rows surviving workspace purge (`purgeDeletedContent`) and account erasure (`purgeDeletedAccount`)
 * - `SUM(provider_cost_micro_usd)` matching `computeMetrics()` for a day
 * - `record-ai-costs` safety-net job filling missing rows
 * - Recording failure never failing a user's AI call
 * - Backfill script dry-run, `--apply`, historical plan inference & parity
 */
import crypto from "node:crypto";
import pg from "pg";
import { db } from "@/server/db/client";
import { MODEL_CATALOG, CREDIT_USD } from "@/lib/ai/model-catalog";
import {
  DAILY_SEARCH_REQUEST_CAP,
  FREE_SEARCH_REQUESTS_PER_MONTH,
  MICRO_USD_PER_USD,
  PRICE_BOOK_VERSION,
  PROVIDER_PRICE_BOOK,
  getProviderPrice,
  usdToMicroUsd,
} from "@/lib/ai/provider-prices";
import { PLANS } from "@/server/billing/plans";
import { generationCostUsd, searchCostUsd } from "@/server/monitoring/costs";
import {
  computeCallValues,
  payerUsdPerCredit,
  recordAiCost,
} from "@/server/monitoring/cost-records";
import { recordMissingAiCosts } from "@/server/jobs/cost-records";
import { runJob } from "@/server/jobs/registry";
import { purgeDeletedContent } from "@/server/jobs/cleanup";
import { reapStuckGenerations } from "@/server/jobs/reap";
import {
  purgeDeletedAccount,
  requestAccountDeletion,
} from "@/server/services/account-deletion";
import { computeMetrics } from "@/server/services/metrics";
import {
  createAndStreamGeneration,
  setCustomProvider,
} from "@/server/services/generation";
import { createAccountWithFreeGrant, reserve, settle } from "@/server/services/credits";
import { setStorageProvider } from "@/server/storage/provider";
import { MockStorageProvider } from "@/server/storage/mock";
import type { Actor } from "@/server/auth/session";
import type { AiProvider, StreamEvent } from "@/server/ai/types";

jest.mock("../server/email/send", () => ({
  sendEmail: jest.fn(async () => ({ success: true })),
}));

const PRE_2027 = new Date("2026-12-31T23:59:59Z");
const AT_2027 = new Date("2027-01-01T00:00:00Z");

describe("provider price book (lib/ai/provider-prices.ts)", () => {
  test("matches the confirmed 2026-11-24 provider prices and 2027 switch", () => {
    expect(PRICE_BOOK_VERSION).toBeTruthy();

    // text-economy (gemini-3.1-flash-lite)
    expect(getProviderPrice("text-economy", PRE_2027)).toMatchObject({
      in: 0.25,
      audioIn: 0.5,
      out: 1.5,
    });
    expect(getProviderPrice("text-economy", AT_2027)).toMatchObject({
      in: 0.25,
      audioIn: 0.5,
      out: 1.5,
    });

    // text-standard (gemini-3.8-flash): halves before 2027, doubles on 2027-01-01
    expect(getProviderPrice("text-standard", PRE_2027)).toMatchObject({
      in: 0.75,
      out: 3.75,
    });
    expect(getProviderPrice("text-standard", AT_2027)).toMatchObject({
      in: 1.5,
      out: 7.5,
    });

    // audio-transcribe (same as economy)
    expect(getProviderPrice("audio-transcribe", PRE_2027)).toMatchObject({
      in: 0.25,
      audioIn: 0.5,
      out: 1.5,
    });

    // search (grounding)
    expect(getProviderPrice("search", PRE_2027)).toMatchObject({
      perSearchQuery: 0.014,
    });
    expect(FREE_SEARCH_REQUESTS_PER_MONTH).toBe(5000);
    expect(DAILY_SEARCH_REQUEST_CAP).toBe(1500);

    // read-aloud TTS
    expect(getProviderPrice("speech-natural", PRE_2027)).toMatchObject({
      perAudioSecond: 0.00015,
      ttsTextIn: 0.5,
    });
    expect(getProviderPrice("speech-natural", AT_2027)).toMatchObject({
      perAudioSecond: 0.0003,
      ttsTextIn: 1.0,
    });

    // image-standard
    expect(getProviderPrice("image-standard", PRE_2027)).toMatchObject({
      perImage: 0.067,
    });

    // Unknown key returns null
    expect(getProviderPrice("does-not-exist", PRE_2027)).toBeNull();
  });

  test("customer credit catalog stays unchanged (Standard Reasoning still charged at $1.50 / $7.50)", () => {
    expect(MODEL_CATALOG["text-standard"].priceUsdPerM).toEqual({ in: 1.5, out: 7.5 });
    expect(MODEL_CATALOG["text-economy"].priceUsdPerM).toEqual({ in: 0.25, out: 1.5 });
    expect(MODEL_CATALOG["text-economy"].priceUsdPerMAudioIn).toBe(0.5);
    expect(MODEL_CATALOG["image-standard"].priceUsdPerImage).toBe(0.067);
    expect(CREDIT_USD).toBe(0.002);
  });

  test("backfill script price book and plan prices stay in parity with TypeScript modules", async () => {
    const backfill = await import("../scripts/backfill-ai-costs.mjs");
    expect(backfill.BACKFILL_PRICE_BOOK).toEqual(PROVIDER_PRICE_BOOK);
    for (const key of ["FREE", "LITE", "STANDARD", "PRO"] as const) {
      expect(backfill.BACKFILL_PLAN_PRICES[key]).toEqual({
        priceMonthly: PLANS[key].priceMonthly,
        priceYearly: PLANS[key].priceYearly,
        credits: PLANS[key].credits,
      });
    }
  });
});

describe("provider cost formulas across all kinds and dates", () => {
  test("text-standard uses $0.75/$3.75 before 2027-01-01 and $1.50/$7.50 from 2027-01-01", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      thoughtTokens: 50_000,
    };
    // Pre-2027: 1M * 0.75 + 150k * 3.75 = 0.75 + 0.5625 = 1.3125
    expect(
      generationCostUsd({
        kind: "TEXT",
        modelKey: "text-standard",
        status: "COMPLETED",
        usage,
        createdAt: PRE_2027,
      })
    ).toBeCloseTo(1.3125, 10);

    // From 2027: 1M * 1.50 + 150k * 7.50 = 1.50 + 1.125 = 2.625
    expect(
      generationCostUsd({
        kind: "TEXT",
        modelKey: "text-standard",
        status: "COMPLETED",
        usage,
        createdAt: AT_2027,
      })
    ).toBeCloseTo(2.625, 10);
  });

  test("text with searches, queries, search tokens and thought tokens", () => {
    const usage = {
      inputTokens: 200_000,
      outputTokens: 50_000,
      thoughtTokens: 10_000,
      searches: 1,
      searchQueries: 3,
      searchInputTokens: 4_000,
      searchOutputTokens: 1_000,
    };
    // economy: (200k*0.25 + 60k*1.5)/1e6 = 0.05 + 0.09 = 0.14
    // search: 3 * 0.014 + (4k*0.25 + 1k*1.5)/1e6 = 0.042 + 0.0025 = 0.0445
    expect(searchCostUsd(usage, PRE_2027)).toBeCloseTo(0.0445, 10);
    expect(
      generationCostUsd({
        kind: "ANNOTATION_REPLY",
        modelKey: "text-economy",
        status: "COMPLETED",
        usage,
        createdAt: PRE_2027,
      })
    ).toBeCloseTo(0.1845, 10);
  });

  test("transcription splits audio tokens ($0.50/M) from text tokens ($0.25/M)", () => {
    const cost = generationCostUsd({
      kind: "TRANSCRIPTION",
      modelKey: "audio-transcribe",
      status: "COMPLETED",
      usage: {
        inputTokens: 1_500_000,
        audioInputTokens: 1_000_000,
        outputTokens: 100_000,
        thoughtTokens: 20_000,
        seconds: 60,
      },
      createdAt: PRE_2027,
    });
    // 500k * 0.25 + 1M * 0.50 + 120k * 1.50 = 0.125 + 0.5 + 0.18 = 0.805
    expect(cost).toBeCloseTo(0.805, 10);
  });

  test("speech switches on 2027-01-01 and failed speech costs 0", () => {
    // 100s + 1500 chars (375 tokens)
    // Pre-2027: 100 * 0.00015 + 375 * 0.5 / 1e6 = 0.0151875
    expect(
      generationCostUsd({
        kind: "SPEECH",
        modelKey: "speech-natural",
        status: "COMPLETED",
        usage: { seconds: 100, chars: 1500 },
        createdAt: PRE_2027,
      })
    ).toBeCloseTo(0.0151875, 10);

    // 2027+: 100 * 0.0003 + 375 * 1.0 / 1e6 = 0.030375
    expect(
      generationCostUsd({
        kind: "SPEECH",
        modelKey: "speech-natural",
        status: "COMPLETED",
        usage: { seconds: 100, chars: 1500 },
        createdAt: AT_2027,
      })
    ).toBeCloseTo(0.030375, 10);

    // Failed speech keeps pre-call estimate in usage, must cost 0
    expect(
      generationCostUsd({
        kind: "SPEECH",
        modelKey: "speech-natural",
        status: "FAILED",
        usage: { seconds: 100, chars: 1500 },
        createdAt: PRE_2027,
      })
    ).toBe(0);
  });

  test("image bills only when COMPLETED", () => {
    expect(
      generationCostUsd({
        kind: "IMAGE",
        modelKey: "image-standard",
        status: "COMPLETED",
        usage: { images: 1 },
        createdAt: PRE_2027,
      })
    ).toBeCloseTo(0.067, 10);

    expect(
      generationCostUsd({
        kind: "IMAGE",
        modelKey: "image-standard",
        status: "FAILED",
        usage: {},
        createdAt: PRE_2027,
      })
    ).toBe(0);
  });

  test("realized value for Free, Lite monthly, Pro yearly and admin top-up credits", () => {
    // Free: $0 realized
    expect(payerUsdPerCredit("FREE", null)).toBe(0);
    expect(
      computeCallValues({ plan: "FREE", interval: null, creditsCharged: 15 })
    ).toEqual({
      creditsCharged: 15,
      listValueMicroUsd: 30_000,
      realizedValueMicroUsd: 0,
      usdPerCreditMicro: 0,
    });

    // Lite monthly: $4.99 / 800 = $0.0062375 -> 6238 micro-USD/credit
    expect(payerUsdPerCredit("LITE", "month")).toBeCloseTo(4.99 / 800, 10);
    expect(
      computeCallValues({ plan: "LITE", interval: "month", creditsCharged: 10 })
    ).toEqual({
      creditsCharged: 10,
      listValueMicroUsd: 20_000,
      realizedValueMicroUsd: Math.round(10 * (4.99 / 800) * MICRO_USD_PER_USD), // 62375
      usdPerCreditMicro: 6238,
    });

    // Pro yearly: $169 / 12 / 3500 = $0.0040238095... -> 4024 micro-USD/credit
    expect(payerUsdPerCredit("PRO", "year")).toBeCloseTo(169 / 12 / 3500, 10);
    expect(
      computeCallValues({ plan: "PRO", interval: "year", creditsCharged: 100 })
    ).toEqual({
      creditsCharged: 100,
      listValueMicroUsd: 200_000,
      realizedValueMicroUsd: Math.round(100 * (169 / 12 / 3500) * MICRO_USD_PER_USD), // 402381
      usdPerCreditMicro: 4024,
    });

    // Admin-granted topup credits: worth $0 realized even on a paid plan
    expect(
      computeCallValues({
        plan: "LITE",
        interval: "month",
        creditsCharged: 10,
        planCreditsCharged: 4,
      })
    ).toEqual({
      creditsCharged: 10,
      listValueMicroUsd: 20_000,
      realizedValueMicroUsd: Math.round(4 * (4.99 / 800) * MICRO_USD_PER_USD), // 24950
      usdPerCreditMicro: 6238,
    });
  });
});

describe("ai_cost_records persistence, jobs, purges and fault isolation", () => {
  const sfx = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const U_FREE = `cr_free_${sfx}`;
  const U_LITE = `cr_lite_${sfx}`;
  const U_PRO = `cr_pro_${sfx}`;
  const U_DEL = `cr_del_${sfx}`;
  const users = [U_FREE, U_LITE, U_PRO, U_DEL];
  const createdCostIds: string[] = [];
  const createdGenIds: string[] = [];

  let accFree = "";
  let accLite = "";
  let accPro = "";
  let accDel = "";

  const DAY = new Date("2003-04-10T12:00:00Z");

  beforeAll(async () => {
    setStorageProvider(new MockStorageProvider());
    for (const id of users) {
      await db.user.create({
        data: {
          id,
          name: id,
          email: `${id}@example.com`,
          emailVerified: true,
        },
      });
    }
    accFree = (
      await db.creditAccount.create({
        data: { userId: U_FREE, planBalance: 100, allowancePlan: "FREE" },
      })
    ).id;
    accLite = (
      await db.creditAccount.create({
        data: {
          userId: U_LITE,
          planBalance: 800,
          allowancePlan: "LITE",
          allowanceKey: `creem:paid:tx_${sfx}`,
        },
      })
    ).id;
    await db.subscription.create({
      data: {
        userId: U_LITE,
        plan: "LITE",
        interval: "month",
        status: "ACTIVE",
        createdAt: new Date("2003-01-01T00:00:00Z"),
      },
    });
    accPro = (
      await db.creditAccount.create({
        data: {
          userId: U_PRO,
          planBalance: 3500,
          allowancePlan: "PRO",
          allowanceKey: `yearly:sub_${sfx}:2003-01-01:3`,
        },
      })
    ).id;
    await db.subscription.create({
      data: {
        userId: U_PRO,
        plan: "PRO",
        interval: "year",
        status: "ACTIVE",
        createdAt: new Date("2003-01-01T00:00:00Z"),
      },
    });
    accDel = (
      await db.creditAccount.create({
        data: { userId: U_DEL, planBalance: 100, allowancePlan: "FREE" },
      })
    ).id;
  }, 30_000);

  afterAll(async () => {
    setCustomProvider(null);
    setStorageProvider(null);
    await db.jobRun.deleteMany({ where: { job: "record-ai-costs" } });
    await db.jobLock.deleteMany({ where: { job: "record-ai-costs" } });
    await db.aiCostRecord.deleteMany({
      where: {
        OR: [
          { id: { in: createdCostIds } },
          { actorId: { in: users } },
        ],
      },
    });
    await db.generation.deleteMany({
      where: {
        OR: [
          { id: { in: createdGenIds } },
          { actorId: { in: users } },
        ],
      },
    });
    await db.accountDeletion.deleteMany({ where: { userId: { in: users } } });
    await db.auditLog.deleteMany({ where: { userId: { in: users } } });
    await db.workspace.deleteMany({ where: { ownerId: { in: users } } });
    await db.subscription.deleteMany({ where: { userId: { in: users } } });
    await db.creditAccount.deleteMany({ where: { userId: { in: users } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
  }, 30_000);

  test("idempotent upsert records exact ledger net, values and skips RUNNING rows", async () => {
    const runningId = crypto.randomUUID();
    createdGenIds.push(runningId);
    await db.generation.create({
      data: {
        id: runningId,
        actorId: U_LITE,
        billedAccountId: accLite,
        kind: "TEXT",
        status: "RUNNING",
        modelKey: "text-standard",
        providerModelId: "gemini-3.8-flash",
        promptVersion: "v1",
        idempotencyKey: `run_${runningId}`,
        reservedCredits: 16,
        createdAt: DAY,
      },
    });
    expect(await recordAiCost(runningId)).toBeNull();
    expect(await db.aiCostRecord.findUnique({ where: { id: runningId } })).toBeNull();

    // Completed generation with real reserve + settle ledger rows
    const genId = crypto.randomUUID();
    createdGenIds.push(genId);
    createdCostIds.push(genId);
    await reserve(accLite, 20, `res_${genId}`, { generationId: genId, actorId: U_LITE });
    await settle(accLite, genId, 10, `stl_${genId}`);
    await db.generation.create({
      data: {
        id: genId,
        actorId: U_LITE,
        billedAccountId: accLite,
        kind: "TEXT",
        status: "COMPLETED",
        modelKey: "text-standard",
        providerModelId: "gemini-3.8-flash",
        promptVersion: "v1",
        idempotencyKey: `done_${genId}`,
        reservedCredits: 20,
        chargedCredits: 10,
        usage: {
          inputTokens: 100_000,
          outputTokens: 20_000,
          thoughtTokens: 5_000,
          searches: 1,
          searchQueries: 2,
          searchInputTokens: 2_000,
          searchOutputTokens: 500,
        },
        createdAt: DAY,
        finishedAt: new Date(DAY.getTime() + 3_000),
      },
    });

    const first = await recordAiCost(genId);
    const second = await recordAiCost(genId);
    expect(first).not.toBeNull();
    expect(second).toEqual(first);

    // Pre-2027 text-standard: (100k*0.75 + 25k*3.75)/1e6 = 0.075 + 0.09375 = 0.16875
    // Search: 2*0.014 + (2k*0.25 + 500*1.5)/1e6 = 0.028 + 0.00125 = 0.02925
    // Total = 0.198 USD = 198,000 micro-USD
    expect(first).toMatchObject({
      id: genId,
      kind: "TEXT",
      status: "COMPLETED",
      modelKey: "text-standard",
      billedAccountId: accLite,
      actorId: U_LITE,
      payerPlan: "LITE",
      payerInterval: "month",
      inputTokens: 100_000,
      outputTokens: 20_000,
      thoughtTokens: 5_000,
      searches: 1,
      searchQueries: 2,
      searchInputTokens: 2_000,
      searchOutputTokens: 500,
      providerCostMicroUsd: 198_000,
      creditsCharged: 10,
      listValueMicroUsd: 20_000,
      realizedValueMicroUsd: Math.round(10 * (4.99 / 800) * MICRO_USD_PER_USD),
      usdPerCreditMicro: 6238,
      priceBookVersion: PRICE_BOOK_VERSION,
    });
  });

  test("SUM(provider_cost_micro_usd) for a day matches computeMetrics() for that day", async () => {
    const dayStart = new Date("2003-04-11T00:00:00Z");
    const dayEnd = new Date("2003-04-12T00:00:00Z");

    const g1 = crypto.randomUUID();
    const g2 = crypto.randomUUID();
    const g3 = crypto.randomUUID();
    createdGenIds.push(g1, g2, g3);
    createdCostIds.push(g1, g2, g3);

    await db.generation.createMany({
      data: [
        {
          id: g1,
          actorId: U_PRO,
          billedAccountId: accPro,
          kind: "TEXT",
          status: "COMPLETED",
          modelKey: "text-standard",
          providerModelId: "gemini-3.8-flash",
          promptVersion: "v1",
          idempotencyKey: `m1_${g1}`,
          chargedCredits: 50,
          usage: { inputTokens: 200_000, outputTokens: 20_000, thoughtTokens: 10_000 },
          createdAt: new Date("2003-04-11T08:00:00Z"),
          finishedAt: new Date("2003-04-11T08:00:05Z"),
        },
        {
          id: g2,
          actorId: U_PRO,
          billedAccountId: accPro,
          kind: "SPEECH",
          status: "COMPLETED",
          modelKey: "speech-natural",
          providerModelId: "gemini-3.8-flash-lite-tts",
          promptVersion: "speech-1",
          idempotencyKey: `m2_${g2}`,
          chargedCredits: 8,
          usage: { seconds: 100, chars: 1500 },
          createdAt: new Date("2003-04-11T09:00:00Z"),
          finishedAt: new Date("2003-04-11T09:00:02Z"),
        },
        {
          id: g3,
          actorId: U_FREE,
          billedAccountId: accFree,
          kind: "IMAGE",
          status: "COMPLETED",
          modelKey: "image-standard",
          providerModelId: "gemini-image",
          promptVersion: "v1",
          idempotencyKey: `m3_${g3}`,
          chargedCredits: 34,
          usage: { images: 1 },
          createdAt: new Date("2003-04-11T10:00:00Z"),
          finishedAt: new Date("2003-04-11T10:00:04Z"),
        },
      ],
    });

    await Promise.all([recordAiCost(g1), recordAiCost(g2), recordAiCost(g3)]);

    const agg = await db.aiCostRecord.aggregate({
      where: { createdAt: { gte: dayStart, lt: dayEnd } },
      _sum: { providerCostMicroUsd: true },
    });
    const metrics = await computeMetrics(dayStart, dayEnd);
    const sumUsd = (agg._sum.providerCostMicroUsd ?? 0) / MICRO_USD_PER_USD;
    expect(metrics.cost.providerUsd).toBeCloseTo(sumUsd, 4);
    expect(metrics.daily[0]!.providerUsd).toBeCloseTo(sumUsd, 4);

    // Check Pro yearly realized value on g1
    const r1 = await db.aiCostRecord.findUniqueOrThrow({ where: { id: g1 } });
    expect(r1.payerPlan).toBe("PRO");
    expect(r1.payerInterval).toBe("year");
    expect(r1.realizedValueMicroUsd).toBe(
      Math.round(50 * (169 / 12 / 3500) * MICRO_USD_PER_USD)
    );
  });

  test("cost record survives workspace purge and account erasure", async () => {
    const oldDeletedAt = new Date("2000-01-01T00:00:00Z");
    const ws = await db.workspace.create({
      data: {
        ownerId: U_DEL,
        title: "Secret workspace title",
        deletedAt: oldDeletedAt,
      },
    });
    const genId = crypto.randomUUID();
    createdCostIds.push(genId);
    await db.generation.create({
      data: {
        id: genId,
        workspaceId: ws.id,
        actorId: U_DEL,
        billedAccountId: accDel,
        kind: "TEXT",
        status: "COMPLETED",
        modelKey: "text-economy",
        providerModelId: "gemini-3.1-flash-lite",
        promptVersion: "v1",
        idempotencyKey: `purge_${genId}`,
        chargedCredits: 3,
        usage: { inputTokens: 10_000, outputTokens: 2_000 },
        createdAt: oldDeletedAt,
        finishedAt: oldDeletedAt,
      },
    });

    await recordAiCost(genId);
    expect(await db.aiCostRecord.findUnique({ where: { id: genId } })).not.toBeNull();

    // 1. Purge deleted workspace -> Generation cascades away, AiCostRecord survives
    await purgeDeletedContent(new Date("2000-06-01T00:00:00Z"));
    expect(await db.workspace.findUnique({ where: { id: ws.id } })).toBeNull();
    expect(await db.generation.findUnique({ where: { id: genId } })).toBeNull();
    const afterWsPurge = await db.aiCostRecord.findUnique({ where: { id: genId } });
    expect(afterWsPurge).not.toBeNull();
    expect(afterWsPurge?.providerCostMicroUsd).toBe(
      usdToMicroUsd((10_000 * 0.25 + 2_000 * 1.5) / 1_000_000)
    );

    // 2. Erase the deleted account -> User anonymized, AiCostRecord still survives
    const delSessionId = `sess_del_${sfx}`;
    await db.session.create({
      data: {
        id: delSessionId,
        userId: U_DEL,
        token: `tok_${delSessionId}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const delActor: Actor = {
      userId: U_DEL,
      email: `${U_DEL}@example.com`,
      role: "USER",
      sessionId: delSessionId,
    };
    await requestAccountDeletion(
      delActor,
      { confirmEmail: `${U_DEL}@example.com` },
      "req_del"
    );
    await purgeDeletedAccount(U_DEL, { force: true });

    const afterAccountPurge = await db.aiCostRecord.findUnique({ where: { id: genId } });
    expect(afterAccountPurge).not.toBeNull();
    expect(afterAccountPurge?.billedAccountId).toBe(accDel);
    expect(afterAccountPurge?.actorId).toBe(U_DEL);
  });

  test("record-ai-costs job fills missing rows and is idempotent", async () => {
    const missingId = crypto.randomUUID();
    createdGenIds.push(missingId);
    createdCostIds.push(missingId);
    await db.generation.create({
      data: {
        id: missingId,
        actorId: U_FREE,
        billedAccountId: accFree,
        kind: "DOCUMENT_REVIEW",
        status: "COMPLETED",
        modelKey: "text-economy",
        providerModelId: "gemini-3.1-flash-lite",
        promptVersion: "review-1",
        idempotencyKey: `job_${missingId}`,
        chargedCredits: 4,
        usage: { inputTokens: 8_000, outputTokens: 2_000, thoughtTokens: 500 },
        createdAt: DAY,
        finishedAt: DAY,
      },
    });

    expect(await db.aiCostRecord.findUnique({ where: { id: missingId } })).toBeNull();

    const firstRun = await recordMissingAiCosts();
    expect(firstRun.recorded).toBeGreaterThanOrEqual(1);
    expect(firstRun.failed).toBe(0);

    const saved = await db.aiCostRecord.findUnique({ where: { id: missingId } });
    expect(saved).not.toBeNull();
    expect(saved?.kind).toBe("DOCUMENT_REVIEW");
    expect(saved?.thoughtTokens).toBe(500);

    // Second run via job registry finds nothing new for this row
    const secondRun = await runJob("record-ai-costs");
    expect(secondRun.status).toBe("SUCCEEDED");
    expect(secondRun.result).toMatchObject({ failed: 0 });
  });

  test("recording failure does not fail the user's AI call and job recovers it", async () => {
    const ws = await db.workspace.create({
      data: { ownerId: U_FREE, title: "Fault tolerance", titleSource: "USER" },
    });
    // Ensure a fresh Free account with plenty of credits
    await db.creditAccount.update({
      where: { id: accFree },
      data: { planBalance: 100, topupBalance: 0 },
    });
    const fakeProvider: AiProvider = {
      id: "gemini",
      async *stream(): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "Hello from fake AI!" };
        yield {
          type: "usage",
          inputTokens: 1_000,
          outputTokens: 200,
          thoughtTokens: 0,
          estimated: false,
        };
        yield { type: "done", finishReason: "stop" };
      },
      async generateImage() {
        throw new Error("not used");
      },
    };
    setCustomProvider(fakeProvider);

    const upsertSpy = jest
      .spyOn(db.aiCostRecord, "upsert")
      .mockRejectedValueOnce(new Error("simulated cost DB failure"));

    const actor: Actor = {
      userId: U_FREE,
      email: `${U_FREE}@example.com`,
      role: "USER",
      sessionId: "sess_free",
    };

    try {
      const { stream, generationId } = await createAndStreamGeneration(actor, ws.id, {
        idempotencyKey: `fault_${sfx}`,
        prompt: "Test prompt",
        modelKey: "text-economy",
        kind: "TEXT",
      });
      createdGenIds.push(generationId);
      createdCostIds.push(generationId);

      const reader = stream.getReader();
      let output = "";
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        output += dec.decode(value, { stream: true });
      }

      // User's call still completed cleanly despite cost-record DB failure
      expect(output).toContain("event: completed");
      const gen = await db.generation.findUniqueOrThrow({ where: { id: generationId } });
      expect(gen.status).toBe("COMPLETED");
      expect(gen.chargedCredits).toBeGreaterThan(0);

      // Cost row was missed on the inline write...
      expect(await db.aiCostRecord.findUnique({ where: { id: generationId } })).toBeNull();

      // ...and the safety-net job fills it right back in!
      upsertSpy.mockRestore();
      await recordMissingAiCosts();
      const recovered = await db.aiCostRecord.findUnique({ where: { id: generationId } });
      expect(recovered).not.toBeNull();
      expect(recovered?.creditsCharged).toBe(gen.chargedCredits);
    } finally {
      upsertSpy.mockRestore();
      setCustomProvider(null);
    }
  });

  test("reap-generations writes a cost row when reaping a stuck generation", async () => {
    const stuckId = crypto.randomUUID();
    createdGenIds.push(stuckId);
    createdCostIds.push(stuckId);
    const oldStart = new Date("2000-02-01T00:00:00Z");
    await db.generation.create({
      data: {
        id: stuckId,
        actorId: U_FREE,
        billedAccountId: accFree,
        kind: "TEXT",
        status: "RUNNING",
        modelKey: "text-economy",
        providerModelId: "gemini-3.1-flash-lite",
        promptVersion: "v1",
        idempotencyKey: `stuck_${stuckId}`,
        startedAt: oldStart,
        createdAt: oldStart,
      },
    });

    await reapStuckGenerations(new Date("2000-02-01T01:00:00Z"));
    const rec = await db.aiCostRecord.findUnique({ where: { id: stuckId } });
    expect(rec).not.toBeNull();
    expect(rec?.status).toBe("FAILED");
    expect(rec?.creditsCharged).toBe(0);
    expect(rec?.providerCostMicroUsd).toBe(0);
  });

  test("backfill script dry-run writes nothing; --apply inserts missing rows with version 'backfill' and historical plan", async () => {
    const backfill = await import("../scripts/backfill-ai-costs.mjs");
    // Create a user whose account is now FREE, but had a LITE grant at the time of the call
    const histUser = `cr_hist_${sfx}`;
    users.push(histUser);
    await db.user.create({
      data: {
        id: histUser,
        name: histUser,
        email: `${histUser}@example.com`,
        emailVerified: true,
      },
    });
    const histAcc = await createAccountWithFreeGrant(histUser);
    const grantTime = new Date("2003-05-01T00:00:00Z");
    const callTime = new Date("2003-05-05T12:00:00Z");
    await db.creditLedger.create({
      data: {
        accountId: histAcc.id,
        type: "GRANT",
        planDelta: 800,
        topupDelta: 0,
        planAfter: 800,
        topupAfter: 0,
        reason: "subscription.paid",
        idempotencyKey: `creem:paid:hist_${sfx}`,
        createdAt: grantTime,
      },
    });

    const bfGenId = crypto.randomUUID();
    createdGenIds.push(bfGenId);
    createdCostIds.push(bfGenId);
    await db.generation.create({
      data: {
        id: bfGenId,
        actorId: histUser,
        billedAccountId: histAcc.id,
        kind: "TEXT",
        status: "COMPLETED",
        modelKey: "text-economy",
        providerModelId: "gemini-3.1-flash-lite",
        promptVersion: "v1",
        idempotencyKey: `bf_${bfGenId}`,
        chargedCredits: 5,
        usage: { inputTokens: 10_000, outputTokens: 1_000 },
        createdAt: callTime,
        finishedAt: callTime,
      },
    });

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      // Dry run: counts the row, inserts nothing
      const dry = await backfill.runBackfill(client, { apply: false });
      expect(dry.scanned).toBeGreaterThanOrEqual(1);
      expect(dry.inserted).toBe(0);
      expect(await db.aiCostRecord.findUnique({ where: { id: bfGenId } })).toBeNull();

      // Apply: inserts with version "backfill" and historical LITE monthly plan
      const applied = await backfill.runBackfill(client, { apply: true });
      expect(applied.inserted).toBeGreaterThanOrEqual(1);

      const saved = await db.aiCostRecord.findUniqueOrThrow({ where: { id: bfGenId } });
      expect(saved.priceBookVersion).toBe("backfill");
      expect(saved.payerPlan).toBe("LITE");
      expect(saved.payerInterval).toBe("month");
      expect(saved.realizedValueMicroUsd).toBe(
        Math.round(5 * (4.99 / 800) * MICRO_USD_PER_USD)
      );

      // Idempotent second apply: inserts 0
      const again = await backfill.runBackfill(client, { apply: true });
      expect(again.inserted).toBe(0);
    } finally {
      await client.end();
    }
  });
});
