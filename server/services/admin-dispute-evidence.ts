import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { readCreemEventData, readCreemEventFinancials } from "@/server/billing/creem";
import { getRefundEligibility } from "@/server/billing/refunds";
import { maskEmailForAdmin } from "@/server/services/admin-users";
import { CHECKOUT_CONSENT_VERSION } from "@/lib/billing/consent";
import { REFUND_POLICY_HREF } from "@/lib/billing/links";
import { TERMS_VERSION } from "@/lib/legal/terms";

/**
 * Backoffice Step 5.4 — Dispute evidence pack (`ADMIN_CONSOLE.md` §2).
 *
 * Returns an allow-listed JSON evidence bundle for a subscription (and optional
 * `paymentId`) that the backoffice zips for Creem dispute submissions:
 * - payment's billing events (allow-listed fields only; no raw unvalidated payload)
 * - consent to immediate start (wording version and timestamp)
 * - credit ledger and aggregated usage of that payment's period (dates, credits,
 *   kinds and counts only; zero user content, zero workspace/project titles)
 * - sign-in dates (IP addresses ONLY while an approved, unexpired IP reveal for
 *   this exact person is signed into the token: `ipSubject === sub.userId` +
 *   `approvalId` + `users.ip.request`; otherwise always `null`)
 * - Terms of Service version and current refund eligibility
 *
 * Every export is audited in `audit_logs` as `ADMIN_EXPORTED_DISPUTE_EVIDENCE`.
 */

const BILLING_EVENTS_LIMIT = 200;
const CONSENTS_LIMIT = 50;
const LEDGER_LIMIT = 2000;
const GENERATIONS_LIMIT = 10_000;
const SIGN_INS_LIMIT = 50;

export const ADMIN_EXPORTED_DISPUTE_EVIDENCE = "ADMIN_EXPORTED_DISPUTE_EVIDENCE";

/** Extract the provider transaction id from a `subscription.paid` ledger key (`<provider>:paid:<txId>`). */
function transactionIdFromGrantKey(key: string): string | null {
  const idx = key.indexOf(":paid:");
  if (idx === -1) return null;
  const txId = key.slice(idx + ":paid:".length).trim();
  return txId.length > 0 ? txId : null;
}

export async function getAdminDisputeEvidence(
  caller: AdminCaller,
  subscriptionId: string,
  query: { paymentId?: string } = {}
) {
  const admin = requireAdminPermission(caller, "billing.read");
  const sub = await db.subscription.findUnique({
    where: { id: subscriptionId },
    select: {
      id: true,
      userId: true,
      plan: true,
      interval: true,
      status: true,
      currentPeriodStart: true,
      currentPeriodEnd: true,
      cancelAtPeriodEnd: true,
      providerCustomerId: true,
      providerSubscriptionId: true,
      createdAt: true,
      updatedAt: true,
      user: {
        select: {
          id: true,
          email: true,
          emailVerified: true,
          createdAt: true,
          deletedAt: true,
          suspendedAt: true,
        },
      },
    },
  });
  if (!sub) throw Errors.notFound("Subscription");

  const now = new Date();
  const hasPii = admin.perms.has("users.pii");
  const includeIps =
    admin.ipReveal !== undefined &&
    admin.ipReveal.subject === sub.userId &&
    admin.perms.has("users.ip.request");

  const [account, rawEvents, consents, refund, sessions] = await Promise.all([
    db.creditAccount.findUnique({ where: { userId: sub.userId }, select: { id: true } }),
    db.billingEvent.findMany({
      where: { userId: sub.userId },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      take: BILLING_EVENTS_LIMIT,
      select: {
        id: true,
        provider: true,
        providerEventId: true,
        type: true,
        status: true,
        error: true,
        payload: true,
        receivedAt: true,
        processedAt: true,
      },
    }),
    db.billingConsent.findMany({
      where: { userId: sub.userId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: CONSENTS_LIMIT,
      select: {
        id: true,
        kind: true,
        plan: true,
        interval: true,
        version: true,
        checkoutId: true,
        createdAt: true,
      },
    }),
    getRefundEligibility(sub.id, now),
    db.session.findMany({
      where: { userId: sub.userId },
      orderBy: { createdAt: "desc" },
      take: SIGN_INS_LIMIT,
      select: {
        ipAddress: true,
        deviceLabel: true,
        country: true,
        client: true,
        createdAt: true,
        updatedAt: true,
        expiresAt: true,
      },
    }),
  ]);

  const parsedEvents = rawEvents.map((e) => {
    const data = readCreemEventData(e.type, e.payload);
    const fin = readCreemEventFinancials(e.type, e.payload);
    return {
      id: e.id,
      provider: e.provider,
      providerEventId: e.providerEventId,
      type: e.type,
      status: e.status,
      error: e.error,
      receivedAt: e.receivedAt,
      processedAt: e.processedAt,
      transactionId: fin.transactionId ?? data.transaction?.id ?? null,
      subscriptionId: data.subscription?.id ?? null,
      customerId: data.customerId ?? null,
      refundId: fin.refundId ?? data.refund?.id ?? null,
      disputeId: fin.disputeId ?? data.dispute?.id ?? null,
      grossPaymentCents: fin.grossPaymentCents,
      taxCents: fin.taxCents,
      refundExTaxCents: fin.refundExTaxCents,
      disputeExTaxCents: fin.disputeExTaxCents,
    };
  });

  // Load paid grants to identify payments and their exact credit periods.
  const paidGrants = account
    ? await db.creditLedger.findMany({
        where: {
          accountId: account.id,
          type: "GRANT",
          reason: "subscription.paid",
          idempotencyKey: { contains: ":paid:" },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, createdAt: true, planDelta: true, idempotencyKey: true },
      })
    : [];

  const requestedPaymentId = query.paymentId?.trim() || null;
  let matchedGrant: (typeof paidGrants)[number] | undefined;
  let matchedEvent: (typeof parsedEvents)[number] | undefined;

  if (requestedPaymentId) {
    matchedGrant = paidGrants.find(
      (g) => g.id === requestedPaymentId || transactionIdFromGrantKey(g.idempotencyKey) === requestedPaymentId
    );
    matchedEvent = parsedEvents.find(
      (e) =>
        e.transactionId === requestedPaymentId ||
        e.providerEventId === requestedPaymentId ||
        e.id === requestedPaymentId
    );
    if (!matchedGrant && !matchedEvent) {
      throw Errors.notFound("Payment");
    }
    // If the caller passed a billing event id, try to link its transaction to a grant.
    if (!matchedGrant && matchedEvent?.transactionId) {
      matchedGrant = paidGrants.find(
        (g) => transactionIdFromGrantKey(g.idempotencyKey) === matchedEvent!.transactionId
      );
    }
  } else {
    // Prefer the payment referenced by the latest dispute.created event, else the latest paid grant.
    const latestDispute = [...parsedEvents].reverse().find((e) => e.type === "dispute.created");
    if (latestDispute?.transactionId) {
      matchedGrant = paidGrants.find(
        (g) => transactionIdFromGrantKey(g.idempotencyKey) === latestDispute.transactionId
      );
    }
    if (!matchedGrant) {
      matchedGrant = paidGrants.at(-1);
    }
  }

  const transactionId =
    (matchedGrant ? transactionIdFromGrantKey(matchedGrant.idempotencyKey) : null) ??
    matchedEvent?.transactionId ??
    null;

  // Determine the payment's period [periodStart, periodEnd].
  let periodStart: Date;
  let periodEnd: Date;
  if (matchedGrant && account) {
    const nextGrant = await db.creditLedger.findFirst({
      where: {
        accountId: account.id,
        type: "GRANT",
        planDelta: { gt: 0 },
        createdAt: { gt: matchedGrant.createdAt },
      },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    periodStart = matchedGrant.createdAt;
    periodEnd = nextGrant?.createdAt ?? sub.currentPeriodEnd ?? now;
  } else if (matchedEvent) {
    periodStart = sub.currentPeriodStart ?? matchedEvent.receivedAt;
    periodEnd = sub.currentPeriodEnd ?? now;
  } else {
    periodStart = sub.currentPeriodStart ?? sub.createdAt;
    periodEnd = sub.currentPeriodEnd ?? now;
  }
  if (periodEnd < periodStart) {
    periodEnd = now >= periodStart ? now : periodStart;
  }

  // Filter billing events to those relevant to this subscription / payment.
  const relevantEvents = parsedEvents.filter((e) => {
    if (requestedPaymentId) {
      const samePayment =
        e.transactionId === requestedPaymentId ||
        (transactionId !== null && e.transactionId === transactionId) ||
        e.providerEventId === requestedPaymentId ||
        e.id === requestedPaymentId;
      const relatedLifecycle =
        (e.type === "checkout.completed" || e.type === "dispute.created" || e.type === "refund.created") &&
        (sub.providerSubscriptionId === null ||
          e.subscriptionId === null ||
          e.subscriptionId === sub.providerSubscriptionId);
      return samePayment || relatedLifecycle;
    }
    if (sub.providerSubscriptionId && e.subscriptionId && e.subscriptionId !== sub.providerSubscriptionId) {
      return false;
    }
    return true;
  });

  // Load credit ledger, generation aggregates, and activity counts for [periodStart, periodEnd].
  const [ledgerRows, generations, activityGroups] = await Promise.all([
    account
      ? db.creditLedger.findMany({
          where: { accountId: account.id, createdAt: { gte: periodStart, lte: periodEnd } },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: LEDGER_LIMIT + 1,
          select: {
            id: true,
            type: true,
            planDelta: true,
            topupDelta: true,
            planAfter: true,
            topupAfter: true,
            generationId: true,
            reason: true,
            estimated: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),
    account
      ? db.generation.findMany({
          where: {
            billedAccountId: account.id,
            createdAt: { gte: periodStart, lte: periodEnd },
          },
          orderBy: { createdAt: "asc" },
          take: GENERATIONS_LIMIT,
          select: {
            kind: true,
            chargedCredits: true,
            createdAt: true,
          },
        })
      : Promise.resolve([]),
    db.activityLog.groupBy({
      by: ["action"],
      where: {
        actorId: sub.userId,
        createdAt: { gte: periodStart, lte: periodEnd },
      },
      _count: { _all: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
    }),
  ]);

  const creditLedgerTruncated = ledgerRows.length > LEDGER_LIMIT;
  const creditLedger = (creditLedgerTruncated ? ledgerRows.slice(0, LEDGER_LIMIT) : ledgerRows).map((r) => ({
    id: r.id,
    type: r.type,
    planDelta: r.planDelta,
    topupDelta: r.topupDelta,
    planAfter: r.planAfter,
    topupAfter: r.topupAfter,
    generationId: r.generationId,
    reason: r.reason,
    estimated: r.estimated,
    createdAt: r.createdAt.toISOString(),
  }));

  const byKindMap = new Map<string, { calls: number; creditsCharged: number }>();
  const byDayMap = new Map<string, { calls: number; creditsCharged: number }>();
  let totalCalls = 0;
  let totalCreditsCharged = 0;

  for (const g of generations) {
    const credits = g.chargedCredits ?? 0;
    totalCalls += 1;
    totalCreditsCharged += credits;

    const k = byKindMap.get(g.kind) ?? { calls: 0, creditsCharged: 0 };
    k.calls += 1;
    k.creditsCharged += credits;
    byKindMap.set(g.kind, k);

    const day = g.createdAt.toISOString().slice(0, 10);
    const d = byDayMap.get(day) ?? { calls: 0, creditsCharged: 0 };
    d.calls += 1;
    d.creditsCharged += credits;
    byDayMap.set(day, d);
  }

  const byKind = [...byKindMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, v]) => ({ kind, calls: v.calls, creditsCharged: v.creditsCharged }));

  const byDay = [...byDayMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, v]) => ({ day, calls: v.calls, creditsCharged: v.creditsCharged }));

  const activityCounts = activityGroups
    .filter((g) => g._min.createdAt !== null && g._max.createdAt !== null)
    .sort((a, b) => a.action.localeCompare(b.action))
    .map((g) => ({
      action: g.action,
      count: g._count._all,
      firstAt: g._min.createdAt!.toISOString(),
      lastAt: g._max.createdAt!.toISOString(),
    }));

  const signIns = sessions.map((s) => ({
    createdAt: s.createdAt.toISOString(),
    lastActiveAt: s.updatedAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    active: s.expiresAt > now,
    deviceLabel: s.deviceLabel,
    country: s.country,
    client: s.client,
    ipAddress: includeIps ? s.ipAddress : null,
  }));

  const billingEvents = relevantEvents.map((e) => ({
    id: e.id,
    provider: e.provider,
    providerEventId: e.providerEventId,
    type: e.type,
    status: e.status,
    error: e.error,
    receivedAt: e.receivedAt.toISOString(),
    processedAt: e.processedAt?.toISOString() ?? null,
    transactionId: e.transactionId,
    subscriptionId: e.subscriptionId,
    customerId: e.customerId,
    refundId: e.refundId,
    disputeId: e.disputeId,
    grossPaymentCents: e.grossPaymentCents,
    taxCents: e.taxCents,
    refundExTaxCents: e.refundExTaxCents,
    disputeExTaxCents: e.disputeExTaxCents,
  }));

  await db.auditLog.create({
    data: adminAuditData(admin, ADMIN_EXPORTED_DISPUTE_EVIDENCE, sub.userId, {
      subscriptionId: sub.id,
      paymentId: requestedPaymentId,
      transactionId,
      ipsIncluded: includeIps,
      approvalId: includeIps ? admin.ipReveal!.approvalId : null,
      billingEvents: billingEvents.length,
      creditLedgerRows: creditLedger.length,
      signIns: signIns.length,
    }),
  });

  return {
    generatedAt: now.toISOString(),
    subscription: {
      id: sub.id,
      userId: sub.userId,
      plan: sub.plan,
      interval: sub.interval === "year" ? ("year" as const) : ("month" as const),
      status: sub.status,
      currentPeriodStart: sub.currentPeriodStart?.toISOString() ?? null,
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      providerCustomerId: sub.providerCustomerId,
      providerSubscriptionId: sub.providerSubscriptionId,
      createdAt: sub.createdAt.toISOString(),
      updatedAt: sub.updatedAt.toISOString(),
    },
    account: {
      userId: sub.user.id,
      email: hasPii ? sub.user.email : maskEmailForAdmin(sub.user.email),
      emailMasked: !hasPii,
      emailVerified: sub.user.emailVerified,
      createdAt: sub.user.createdAt.toISOString(),
      deletedAt: sub.user.deletedAt?.toISOString() ?? null,
      suspendedAt: sub.user.suspendedAt?.toISOString() ?? null,
    },
    terms: {
      version: TERMS_VERSION,
      consentVersionCurrent: CHECKOUT_CONSENT_VERSION,
      refundPolicyPath: REFUND_POLICY_HREF,
    },
    payment: {
      paymentId: requestedPaymentId ?? matchedGrant?.id ?? null,
      transactionId,
      paidAt: matchedGrant?.createdAt.toISOString() ?? null,
      creditsGranted: matchedGrant?.planDelta ?? null,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
    },
    refundEligibility: {
      eligible: refund.eligible,
      rule: refund.rule,
      creditsUsedPct: refund.creditsUsedPct,
      daysSincePayment: refund.daysSincePayment,
      paymentNumber: refund.paymentNumber,
      previousRefunds: refund.previousRefunds,
      paidAt: refund.paidAt?.toISOString() ?? null,
    },
    billingEvents,
    consents: consents.map((c) => ({
      id: c.id,
      kind: c.kind,
      plan: c.plan,
      interval: c.interval === "year" ? ("year" as const) : ("month" as const),
      version: c.version,
      checkoutId: c.checkoutId,
      createdAt: c.createdAt.toISOString(),
    })),
    creditLedger,
    creditLedgerTruncated,
    usage: {
      totalCalls,
      totalCreditsCharged,
      byKind,
      byDay,
      activityCounts,
    },
    ipsIncluded: includeIps,
    ipRevealApprovalId: includeIps ? admin.ipReveal!.approvalId : null,
    signIns,
  };
}
