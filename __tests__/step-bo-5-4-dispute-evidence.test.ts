/**
 * @jest-environment node
 *
 * Backoffice Step 5.4 — Dispute evidence pack (`ADMIN_CONSOLE.md` §2).
 *
 * Verifies:
 * - `GET /api/v1/admin/subscriptions/:id/dispute-evidence?paymentId=` requires `billing.read`
 * - returns billing events, consents to immediate start, credit ledger and
 *   aggregated usage/activity counts for the payment's period, refund
 *   eligibility, Terms version, and sign-in dates
 * - never returns user content (prompts, workspace titles, activity meta)
 * - masks email without `users.pii`, reveals email with `users.pii`
 * - sign-in IP addresses are ALWAYS null unless the token carries `users.ip.request`
 *   AND an approved reveal for that exact user (`ipSubject === userId` + `approvalId`)
 * - optional `paymentId` selects a specific payment period and returns 404 when unknown
 * - writes `ADMIN_EXPORTED_DISPUTE_EVIDENCE` audit row in `audit_logs`
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import { GET as getDisputeEvidenceRoute } from "@/app/api/v1/admin/subscriptions/[id]/dispute-evidence/route";
import { ADMIN_EXPORTED_DISPUTE_EVIDENCE } from "@/server/services/admin-dispute-evidence";
import { CHECKOUT_CONSENT_VERSION } from "@/lib/billing/consent";
import { TERMS_VERSION } from "@/lib/legal/terms";

const key = newTestSigningKey("bo54-key");
const AUDIENCE = "klecx-local";
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

const sfx = Date.now().toString().slice(-7);
const userId = `bo54_user_${sfx}`;
const otherUserId = `bo54_other_${sfx}`;
const accountId = `bo54_acc_${sfx}`;
const subId = `bo54_sub_${sfx}`;
const wsId = `bo54_ws_${sfx}`;
const tx1 = `tx_first_${sfx}`;
const tx2 = `tx_second_${sfx}`;
const disputeId = `disp_${sfx}`;
const providerSubId = `sub_creem_${sfx}`;
const providerCusId = `cus_creem_${sfx}`;

const t1 = new Date("2026-10-01T10:00:00.000Z");
const t1Use = new Date("2026-10-05T12:00:00.000Z");
const t2 = new Date("2026-11-01T10:00:00.000Z");
const t2Use = new Date("2026-11-03T15:00:00.000Z");
const tDispute = new Date("2026-11-05T09:00:00.000Z");

async function callEvidence(
  id: string,
  opts: {
    perms: string[];
    query?: string;
    ipSubject?: string;
    approvalId?: string;
  }
) {
  const path = `/api/v1/admin/subscriptions/${id}/dispute-evidence${opts.query ? `?${opts.query}` : ""}`;
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method: "GET",
    path,
    perms: opts.perms,
    ipSubject: opts.ipSubject,
    approvalId: opts.approvalId,
  });
  return getDisputeEvidenceRoute(
    new NextRequest(`http://localhost:3000${path}`, {
      headers: { authorization: `Backoffice ${token}` },
    }),
    { params: Promise.resolve({ id }) }
  );
}

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;

  await db.user.create({
    data: { id: userId, email: `dispute.${sfx}@example.com`, name: "Dispute User", emailVerified: true },
  });
  await db.user.create({
    data: { id: otherUserId, email: `other.${sfx}@example.com`, name: "Other User", emailVerified: true },
  });
  await db.creditAccount.create({
    data: { id: accountId, userId, planBalance: 1600, topupBalance: 0, allowancePlan: "STANDARD" },
  });
  await db.subscription.create({
    data: {
      id: subId,
      userId,
      plan: "STANDARD",
      interval: "month",
      status: "DISPUTED",
      providerCustomerId: providerCusId,
      providerSubscriptionId: providerSubId,
      currentPeriodStart: t2,
      currentPeriodEnd: new Date("2026-12-01T10:00:00.000Z"),
    },
  });
  await db.workspace.create({
    data: { id: wsId, ownerId: userId, title: "CONFIDENTIAL_WORKSPACE_TITLE" },
  });
  await db.billingConsent.create({
    data: {
      userId,
      kind: "checkout",
      plan: "STANDARD",
      interval: "month",
      version: CHECKOUT_CONSENT_VERSION,
      checkoutId: `chk_${sfx}`,
      createdAt: t1,
    },
  });
  await db.billingEvent.createMany({
    data: [
      {
        provider: "creem",
        providerEventId: `evt_paid_1_${sfx}`,
        type: "subscription.paid",
        status: "PROCESSED",
        userId,
        receivedAt: t1,
        processedAt: t1,
        payload: { id: `evt_paid_1_${sfx}`, eventType: "subscription.paid", object: {
          id: providerSubId,
          customer: providerCusId,
          last_transaction: { id: tx1, amount: 1500, tax_amount: 0, amount_paid: 1500 },
        } },
      },
      {
        provider: "creem",
        providerEventId: `evt_paid_2_${sfx}`,
        type: "subscription.paid",
        status: "PROCESSED",
        userId,
        receivedAt: t2,
        processedAt: t2,
        payload: { id: `evt_paid_2_${sfx}`, eventType: "subscription.paid", object: {
          id: providerSubId,
          customer: providerCusId,
          last_transaction: { id: tx2, amount: 1500, tax_amount: 150, amount_paid: 1650 },
        } },
      },
      {
        provider: "creem",
        providerEventId: `evt_disp_${sfx}`,
        type: "dispute.created",
        status: "PROCESSED",
        userId,
        receivedAt: tDispute,
        processedAt: tDispute,
        payload: { id: `evt_disp_${sfx}`, eventType: "dispute.created", object: {
          id: disputeId,
          amount: 1650,
          subscription: { id: providerSubId, customer: providerCusId },
          transaction: { id: tx2, amount_paid: 1650, tax_amount: 150 },
        } },
      },
    ],
  });
  await db.creditLedger.createMany({
    data: [
      {
        accountId,
        type: "GRANT",
        planDelta: 2000,
        topupDelta: 0,
        planAfter: 2000,
        topupAfter: 0,
        reason: "subscription.paid",
        idempotencyKey: `creem:paid:${tx1}`,
        createdAt: t1,
      },
      {
        accountId,
        type: "SETTLE",
        planDelta: -100,
        topupDelta: 0,
        planAfter: 1900,
        topupAfter: 0,
        reason: "generation",
        idempotencyKey: `bo54:settle1:${sfx}`,
        createdAt: t1Use,
      },
      {
        accountId,
        type: "GRANT",
        planDelta: 2000,
        topupDelta: 0,
        planAfter: 2000,
        topupAfter: 0,
        reason: "subscription.paid",
        idempotencyKey: `creem:paid:${tx2}`,
        createdAt: t2,
      },
      {
        accountId,
        type: "SETTLE",
        planDelta: -400,
        topupDelta: 0,
        planAfter: 1600,
        topupAfter: 0,
        reason: "generation",
        idempotencyKey: `bo54:settle2:${sfx}`,
        createdAt: t2Use,
      },
    ],
  });
  await db.generation.createMany({
    data: [
      {
        id: `bo54_gen1_${sfx}`,
        workspaceId: wsId,
        actorId: userId,
        billedAccountId: accountId,
        kind: "TEXT",
        modelKey: "text-standard",
        providerModelId: "gemini-2.5-flash",
        promptVersion: "v1",
        idempotencyKey: `bo54_g1_${sfx}`,
        status: "COMPLETED",
        chargedCredits: 100,
        createdAt: t1Use,
      },
      {
        id: `bo54_gen2_${sfx}`,
        workspaceId: wsId,
        actorId: userId,
        billedAccountId: accountId,
        kind: "TEXT",
        modelKey: "text-standard",
        providerModelId: "gemini-2.5-flash",
        promptVersion: "v1",
        idempotencyKey: `bo54_g2_${sfx}`,
        status: "COMPLETED",
        chargedCredits: 400,
        createdAt: t2Use,
      },
    ],
  });
  await db.activityLog.create({
    data: {
      workspaceId: wsId,
      actorId: userId,
      action: "workspace.created",
      targetType: "workspace",
      targetId: wsId,
      meta: { title: "CONFIDENTIAL_WORKSPACE_TITLE" },
      createdAt: t2Use,
    },
  });
  await db.session.create({
    data: {
      id: `bo54_sess_${sfx}`,
      userId,
      token: `bo54_tok_${sfx}`,
      expiresAt: new Date(Date.now() + 86_400_000),
      ipAddress: "198.51.100.42",
      deviceLabel: "Chrome on Linux",
      country: "NG",
      client: "web",
      createdAt: t2Use,
    },
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.auditLog.deleteMany({ where: { targetId: userId } });
  await db.activityLog.deleteMany({ where: { actorId: userId } });
  await db.generation.deleteMany({ where: { billedAccountId: userId } });
  await db.billingEvent.deleteMany({ where: { userId } });
  await db.billingConsent.deleteMany({ where: { userId } });
  await db.session.deleteMany({ where: { userId } });
  await db.workspace.deleteMany({ where: { ownerId: userId } });
  await db.subscription.deleteMany({ where: { id: subId } });
  await db.creditAccount.deleteMany({ where: { id: accountId } });
  await db.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
});

beforeEach(() => resetInMemoryRateLimits());

describe("Backoffice Step 5.4 — GET /api/v1/admin/subscriptions/:id/dispute-evidence", () => {
  test("returns full allow-listed pack for disputed payment without IPs or content, and audits the export", async () => {
    const res = await callEvidence(subId, { perms: ["billing.read"] });
    expect(res.status).toBe(200);
    const { data } = await res.json();

    expect(data.subscription.id).toBe(subId);
    expect(data.subscription.status).toBe("DISPUTED");
    expect(data.account.emailMasked).toBe(true);
    expect(data.account.email).not.toContain(`dispute.${sfx}`);
    expect(data.terms.version).toBe(TERMS_VERSION);
    expect(data.terms.consentVersionCurrent).toBe(CHECKOUT_CONSENT_VERSION);

    // Defaults to the disputed payment (tx2).
    expect(data.payment.transactionId).toBe(tx2);
    // The stored webhook body is read like the webhook reads it (`object`).
    const dispute = data.billingEvents.find((e: { type: string }) => e.type === "dispute.created");
    expect(dispute).toMatchObject({ disputeId, transactionId: tx2, disputeExTaxCents: 1500 });
    const paid2 = data.billingEvents.find((e: { providerEventId: string }) => e.providerEventId === `evt_paid_2_${sfx}`);
    expect(paid2).toMatchObject({ transactionId: tx2, grossPaymentCents: 1500, taxCents: 150 });
    expect(data.payment.creditsGranted).toBe(2000);

    // Consents, billing events, credit ledger (period 2 only), usage, activity counts.
    expect(data.consents).toHaveLength(1);
    expect(data.consents[0].version).toBe(CHECKOUT_CONSENT_VERSION);
    expect(data.billingEvents.length).toBeGreaterThanOrEqual(3);
    expect(data.creditLedger.map((r: { planDelta: number }) => r.planDelta)).toEqual([2000, -400]);
    expect(data.usage.totalCalls).toBe(1);
    expect(data.usage.totalCreditsCharged).toBe(400);
    expect(data.usage.byKind).toEqual([{ kind: "TEXT", calls: 1, creditsCharged: 400 }]);
    expect(data.usage.activityCounts).toHaveLength(1);
    expect(data.usage.activityCounts[0].action).toBe("workspace.created");

    // Sign-in dates present, IP address withheld without approved reveal.
    expect(data.ipsIncluded).toBe(false);
    expect(data.ipRevealApprovalId).toBeNull();
    expect(data.signIns).toHaveLength(1);
    expect(data.signIns[0].ipAddress).toBeNull();
    expect(data.signIns[0].country).toBe("NG");

    // Zero content or secrets anywhere in the response.
    const raw = JSON.stringify(data);
    expect(raw).not.toContain("CONFIDENTIAL_WORKSPACE_TITLE");
    expect(raw).not.toContain("198.51.100.42");

    // Audited in Klecx audit_logs.
    const auditRow = await db.auditLog.findFirst({
      where: { targetId: userId, action: ADMIN_EXPORTED_DISPUTE_EVIDENCE },
      orderBy: { createdAt: "desc" },
    });
    expect(auditRow).not.toBeNull();
    expect((auditRow!.metadata as Record<string, unknown>).ipsIncluded).toBe(false);
    expect((auditRow!.metadata as Record<string, unknown>).transactionId).toBe(tx2);
  });

  test("includes unmasked email with users.pii and sign-in IPs only with matching ipSubject + approvalId + users.ip.request", async () => {
    // Wrong ipSubject → IPs stay null.
    const wrongSubject = await callEvidence(subId, {
      perms: ["billing.read", "users.pii", "users.ip.request"],
      ipSubject: otherUserId,
      approvalId: "apr_wrong",
    });
    expect(wrongSubject.status).toBe(200);
    const d1 = (await wrongSubject.json()).data;
    expect(d1.account.emailMasked).toBe(false);
    expect(d1.account.email).toBe(`dispute.${sfx}@example.com`);
    expect(d1.ipsIncluded).toBe(false);
    expect(d1.signIns[0].ipAddress).toBeNull();

    // Missing users.ip.request permission → IPs stay null even with matching ipSubject.
    const noPerm = await callEvidence(subId, {
      perms: ["billing.read"],
      ipSubject: userId,
      approvalId: "apr_noperm",
    });
    expect(noPerm.status).toBe(200);
    const d2 = (await noPerm.json()).data;
    expect(d2.ipsIncluded).toBe(false);
    expect(d2.signIns[0].ipAddress).toBeNull();

    // Matching ipSubject + approvalId + users.ip.request → IPs included and approvalId audited.
    const approved = await callEvidence(subId, {
      perms: ["billing.read", "users.ip.request"],
      ipSubject: userId,
      approvalId: "apr_valid_54",
    });
    expect(approved.status).toBe(200);
    const d3 = (await approved.json()).data;
    expect(d3.ipsIncluded).toBe(true);
    expect(d3.ipRevealApprovalId).toBe("apr_valid_54");
    expect(d3.signIns[0].ipAddress).toBe("198.51.100.42");

    const auditRow = await db.auditLog.findFirst({
      where: { targetId: userId, action: ADMIN_EXPORTED_DISPUTE_EVIDENCE },
      orderBy: { createdAt: "desc" },
    });
    expect((auditRow!.metadata as Record<string, unknown>).ipsIncluded).toBe(true);
    expect((auditRow!.metadata as Record<string, unknown>).approvalId).toBe("apr_valid_54");
  });

  test("filters by paymentId and returns 404 for unknown subscription or unknown paymentId", async () => {
    const res1 = await callEvidence(subId, { perms: ["billing.read"], query: `paymentId=${tx1}` });
    expect(res1.status).toBe(200);
    const d1 = (await res1.json()).data;
    expect(d1.payment.transactionId).toBe(tx1);
    expect(d1.usage.totalCreditsCharged).toBe(100);

    const badPayment = await callEvidence(subId, { perms: ["billing.read"], query: "paymentId=tx_does_not_exist" });
    expect(badPayment.status).toBe(404);

    const badSub = await callEvidence("sub_does_not_exist", { perms: ["billing.read"] });
    expect(badSub.status).toBe(404);
  });

  test("refuses calls without billing.read", async () => {
    const res = await callEvidence(subId, { perms: ["users.read"] });
    expect(res.status).toBe(403);
  });
});
