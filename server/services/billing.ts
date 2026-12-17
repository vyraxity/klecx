import "server-only";
import { assertFeature } from "@/server/flags";
import { log, errInfo } from "@/server/log";
import { randomUUID } from "node:crypto";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ApiError, Errors } from "@/server/http/errors";
import { getEntitlements, resolveSubscriptionPlan } from "@/server/billing/entitlements";
import { getBillingProvider } from "@/server/billing/get-provider";
import {
  BillingProviderError,
  type BillingInterval,
  type BillingProvider,
  type PaidPlanKey,
  type PlanChangeProration,
} from "@/server/billing/provider";
import { CHECKOUT_SUCCESS_PATH } from "@/lib/billing/links";
import type { CheckoutInput, MySubscription } from "@/lib/schemas/billing";
import { PLANS, type PlanKey } from "@/server/billing/plans";
import { planChangeKind } from "@/lib/billing/plan-changes";
import { CHECKOUT_CONSENT_VERSION } from "@/lib/billing/consent";
import { ensureCurrentGrantForUser } from "@/server/billing/grants";
import { addPlanCreditsInTx, adjust, ensureCreditAccountInTx } from "@/server/services/credits";
import { applyMemberLimitForPlanChange } from "@/server/services/member-limits";
import { notify } from "@/server/services/notify";

/**
 * Billing actions for the signed-in person (Step 8.2, 8.5): checkout, customer
 * portal, cancel / resume, plan upgrades, and their subscription. Subscription
 * state changes through provider webhooks (Step 8.3), and here only after the
 * provider confirmed the call (cancel, resume, change plan), so the page shows
 * the result at once; the webhook that follows writes the same state.
 */

const billingUnavailable = () =>
  new ApiError(503, "billing_unavailable", "Billing is unavailable right now");

/** Statuses whose provider subscription can still be cancelled. */
const CANCELLABLE = new Set(["ACTIVE", "TRIALING", "PAST_DUE", "PAUSED"]);

function requireProvider(requestId: string, operation: string): BillingProvider {
  const provider = getBillingProvider();
  if (!provider) {
    log.error({ requestId, billing: operation, err: "billing provider not configured" });
    throw billingUnavailable();
  }
  return provider;
}

/** Runs a provider call; a failure is logged with the request id and shown as "billing unavailable". */
async function providerCall<T>(requestId: string, operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof BillingProviderError) {
      log.error({
        requestId,
        billing: operation,
        err: errInfo(e),
        status: e.details.status,
        traceId: e.details.traceId,
        cause: e.details.cause,
      });
      throw billingUnavailable();
    }
    throw e;
  }
}

async function loadSubscription(userId: string) {
  return db.subscription.findUnique({
    where: { userId },
    select: {
      id: true,
      currentPeriodStart: true,
      plan: true,
      interval: true,
      status: true,
      providerCustomerId: true,
      providerSubscriptionId: true,
      currentPeriodEnd: true,
      cancelAtPeriodEnd: true,
      lastEventAt: true,
    },
  });
}

/**
 * Creates a hosted checkout for `plan`/`interval` and returns its URL.
 * Someone who still has a paid plan (or a disputed subscription) can't start
 * a second subscription: 409 `subscription_exists`, the UI sends them to the
 * portal / plan change instead. In production checkouts need `BILLING_ENABLED`.
 */
export async function startCheckout(
  userId: string,
  input: CheckoutInput,
  requestId: string
): Promise<{ url: string }> {
  if (env.NODE_ENV === "production" && !env.BILLING_ENABLED) throw billingUnavailable();
  // Step 10.6: new purchases and upgrades can be paused (webhooks, cancel and the portal still work).
  await assertFeature("checkout");

  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true, deletedAt: true },
  });
  if (!user || user.deletedAt) throw Errors.unauthorized();

  const sub = await loadSubscription(userId);
  if (sub) {
    const { plan } = resolveSubscriptionPlan(sub);
    if (plan !== "FREE" || sub.status === "DISPUTED") {
      throw Errors.conflict("You already have a subscription", "subscription_exists");
    }
  }

  const provider = requireProvider(requestId, "checkout");
  // Recorded before the provider call: its id comes back on the webhooks as
  // `request_id` and ties the payment to this person (Step 8.3).
  const checkoutRequestId = randomUUID();
  await db.$transaction([
    db.billingCheckout.create({
      data: { id: checkoutRequestId, userId, plan: input.plan, interval: input.interval },
    }),
    db.billingConsent.create({
      data: {
        userId,
        kind: "checkout",
        plan: input.plan,
        interval: input.interval,
        version: CHECKOUT_CONSENT_VERSION,
        checkoutId: checkoutRequestId,
      },
    }),
  ]);
  const { url, checkoutId } = await providerCall(requestId, "checkout", () =>
    provider.createCheckout({
      userId,
      email: user.email,
      customerId: sub?.providerCustomerId ?? null,
      plan: input.plan,
      interval: input.interval,
      requestId: checkoutRequestId,
      successUrl: new URL(CHECKOUT_SUCCESS_PATH, env.APP_URL).toString(),
    })
  );
  await db.billingCheckout.update({
    where: { id: checkoutRequestId },
    data: { providerCheckoutId: checkoutId },
  });
  return { url };
}

/** A link to the provider's customer portal (payment method, invoices, cancel). */
export async function createPortalLink(userId: string, requestId: string): Promise<{ url: string }> {
  const sub = await loadSubscription(userId);
  if (!sub?.providerCustomerId) throw Errors.notFound("Subscription");
  const provider = requireProvider(requestId, "portal");
  return providerCall(requestId, "portal", () => provider.createPortalLink(sub.providerCustomerId!));
}

/**
 * Schedules the cancellation at the end of the paid period. The plan stays
 * until then. Recorded at once (and confirmed by the `subscription.scheduled_cancel`
 * webhook); the person gets the cancellation confirmation (notification + email).
 */
export async function cancelSubscription(userId: string, requestId: string): Promise<{ ok: true }> {
  const sub = await loadSubscription(userId);
  if (!sub?.providerSubscriptionId || !CANCELLABLE.has(sub.status)) {
    throw Errors.notFound("Subscription");
  }
  if (sub.cancelAtPeriodEnd) return { ok: true };
  const provider = requireProvider(requestId, "cancel");
  await providerCall(requestId, "cancel", () =>
    provider.cancelSubscription(sub.providerSubscriptionId!, { atPeriodEnd: true })
  );
  await db.subscription.update({ where: { userId }, data: { cancelAtPeriodEnd: true } });
  await notifySafely(userId, {
    kind: "cancel_scheduled",
    periodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
  }, `billing:cancel_scheduled:${sub.providerSubscriptionId}:${sub.currentPeriodEnd?.toISOString() ?? ""}`);
  return { ok: true };
}

/**
 * Step 9.5: account deletion stops future charges — a renewing subscription is
 * cancelled at the end of the paid period (owner, 2026-11-23). Does nothing
 * when there's no renewing subscription. Provider errors propagate, so the
 * deletion stops before anything else changes.
 */
export async function cancelSubscriptionForAccountDeletion(
  userId: string,
  requestId: string
): Promise<{ cancelled: boolean; periodEnd: Date | null }> {
  const sub = await loadSubscription(userId);
  if (!sub?.providerSubscriptionId || !CANCELLABLE.has(sub.status) || sub.cancelAtPeriodEnd) {
    return { cancelled: false, periodEnd: sub?.currentPeriodEnd ?? null };
  }
  await cancelSubscription(userId, requestId);
  return { cancelled: true, periodEnd: sub.currentPeriodEnd ?? null };
}

/**
 * Undoes a scheduled cancellation while the paid period still runs (Step 8.5).
 * 409 `nothing_to_resume` when no cancellation is scheduled.
 */
export async function resumeSubscription(userId: string, requestId: string): Promise<{ ok: true }> {
  const sub = await loadSubscription(userId);
  if (!sub?.providerSubscriptionId) throw Errors.notFound("Subscription");
  const periodOver = sub.currentPeriodEnd !== null && sub.currentPeriodEnd <= new Date();
  if (!sub.cancelAtPeriodEnd || periodOver || !["ACTIVE", "TRIALING"].includes(sub.status)) {
    throw Errors.conflict("No cancellation to undo", "nothing_to_resume");
  }
  const provider = requireProvider(requestId, "resume");
  await providerCall(requestId, "resume", () => provider.resumeSubscription(sub.providerSubscriptionId!));
  await db.subscription.update({ where: { userId }, data: { cancelAtPeriodEnd: false } });
  return { ok: true };
}

/**
 * Upgrades the subscription now (Step 8.5): a higher plan, or monthly → yearly.
 * The provider charges the prorated difference; the person gets the
 * difference between the two plans' monthly allowances on top of their
 * balance at once (once per change and period). Downgrades are refused with
 * 422 `plan_change_not_supported` (cancel at period end, then subscribe).
 */
export async function changePlan(
  userId: string,
  input: CheckoutInput,
  requestId: string
): Promise<{ ok: true }> {
  if (env.NODE_ENV === "production" && !env.BILLING_ENABLED) throw billingUnavailable();
  // Step 10.6: new purchases and upgrades can be paused (webhooks, cancel and the portal still work).
  await assertFeature("checkout");
  const sub = await loadSubscription(userId);
  if (!sub?.providerSubscriptionId || !["ACTIVE", "TRIALING"].includes(sub.status)) {
    throw Errors.notFound("Subscription");
  }
  if (resolveSubscriptionPlan(sub).plan === "FREE") throw Errors.notFound("Subscription");
  if (sub.cancelAtPeriodEnd) {
    throw Errors.conflict("Resume the subscription before changing plan", "cancel_scheduled");
  }
  const current = { plan: sub.plan, interval: sub.interval === "year" ? ("year" as const) : ("month" as const) };
  const target = { plan: input.plan, interval: input.interval };
  const kind = planChangeKind(current, target);
  if (kind === "same") throw Errors.conflict("This is already your plan", "same_plan");
  if (kind !== "upgrade") {
    throw Errors.unprocessable("Only upgrades can be made here", "plan_change_not_supported");
  }

  const provider = requireProvider(requestId, "change_plan");
  await db.billingConsent.create({
    data: { userId, kind: "plan_change", plan: input.plan, interval: input.interval, version: CHECKOUT_CONSENT_VERSION },
  });
  await providerCall(requestId, "change_plan", () =>
    provider.changeSubscriptionPlan(sub.providerSubscriptionId!, target)
  );

  const extra = Math.max(0, PLANS[input.plan].credits - PLANS[current.plan].credits);
  await db.$transaction(async (tx) => {
    await tx.subscription.update({ where: { userId }, data: { plan: input.plan, interval: input.interval } });
    const account = await ensureCreditAccountInTx(tx, userId);
    if (extra > 0) {
      await addPlanCreditsInTx(
        tx,
        account.id,
        extra,
        "plan_upgrade",
        `upgrade:${sub.providerSubscriptionId}:${current.plan}-${input.plan}:${sub.currentPeriodStart?.toISOString() ?? "now"}`
      );
    }
    await tx.creditAccount.update({ where: { id: account.id }, data: { allowancePlan: input.plan } });
  });

  try {
    await applyMemberLimitForPlanChange(userId, current.plan, input.plan);
  } catch (e) {
    log.error({ requestId, billing: "change_plan_member_limit", err: errInfo(e) });
  }
  await notifySafely(userId, { kind: "plan_changed", plan: input.plan }, `billing:plan_changed:${sub.providerSubscriptionId}:${input.plan}:${input.interval}`);
  return { ok: true };
}

// ── Support's actions (Backoffice Step 5.1) ────────────────────────────────
// Called by `server/services/admin-subscriptions.ts`, which checks the admin's
// permission and reason and writes the audit row. Each one changes our row as
// the provider's webhook would, so the webhook that follows finds the same state.

/** Statuses that can be cancelled now: the cancellable ones, and a disputed subscription still renewing at the provider. */
const CANCELLABLE_NOW = new Set([...CANCELLABLE, "DISPUTED"]);

/** Collaborator limits follow the effective plan; a failure is logged, never fails the action. */
async function applyMemberLimitSafely(userId: string, before: PlanKey, after: PlanKey, requestId: string) {
  if (before === after) return;
  try {
    await applyMemberLimitForPlanChange(userId, before, after);
  } catch (e) {
    log.error({ requestId, billing: "member_limit", err: errInfo(e) });
  }
}

/**
 * Ends the subscription now at the provider and here (Backoffice Step 5.1),
 * like a cancellation from Creem's portal: status CANCELED without
 * `cancelAtPeriodEnd`, so the paid plan ends at once (credits follow lazily,
 * Step 8.4). A DISPUTED subscription is cancelled at the provider but stays
 * DISPUTED here until the dispute is cleared (the webhook keeps it too).
 */
export async function cancelSubscriptionNow(
  userId: string,
  requestId: string
): Promise<{ status: string; planBefore: PlanKey; planAfter: PlanKey }> {
  const sub = await loadSubscription(userId);
  if (!sub?.providerSubscriptionId) throw Errors.notFound("Subscription");
  if (!CANCELLABLE_NOW.has(sub.status)) {
    throw Errors.conflict("This subscription has already ended", "subscription_ended");
  }
  const provider = requireProvider(requestId, "cancel_now");
  await providerCall(requestId, "cancel_now", () =>
    provider.cancelSubscription(sub.providerSubscriptionId!, { atPeriodEnd: false })
  );
  const planBefore = resolveSubscriptionPlan(sub).plan;
  const updated = await db.subscription.update({
    where: { userId },
    data: { cancelAtPeriodEnd: false, ...(sub.status === "DISPUTED" ? {} : { status: "CANCELED" }) },
    select: { plan: true, status: true, currentPeriodEnd: true, cancelAtPeriodEnd: true, lastEventAt: true },
  });
  const planAfter = resolveSubscriptionPlan(updated).plan;
  await applyMemberLimitSafely(userId, planBefore, planAfter, requestId);
  if (updated.status === "CANCELED") {
    // Same key as the `subscription.canceled` webhook's: the person is told once.
    await notifySafely(userId, { kind: "ended" }, `billing:ended:${sub.providerSubscriptionId}`);
  }
  return { status: updated.status, planBefore, planAfter };
}

/** What support does with the credits when changing a plan (Backoffice Step 5.1). */
export type SupportPlanChangeCredits = "none" | "set_to_plan" | { adjust: number };

/** The most `{ adjust: n }` may move: larger changes are credit adjustments, which need four eyes (Backoffice Step 5.2). */
export const PLAN_CHANGE_MAX_ADJUST = 5_000;

export type SupportPlanChangeResult = {
  from: { plan: PlanKey; interval: BillingInterval };
  to: { plan: PaidPlanKey; interval: BillingInterval };
  kind: "upgrade" | "downgrade";
  planBefore: PlanKey;
  planAfter: PlanKey;
  /** The credits change made (0 for `none`); null when it couldn't be made (`creditsError`). */
  creditsDelta: number | null;
  creditsError: string | null;
  balance: { planBalance: number; topupBalance: number } | null;
};

/**
 * Moves the subscription to another plan or interval, up **or down**
 * (Backoffice Step 5.1, `ADMIN_CONSOLE.md` §12), with the proration support
 * chose. Our row gets the new plan at once (the `subscription.update` webhook
 * writes the same); the account's allowance becomes the new plan's; the
 * credits change only as chosen:
 * - `none`: the balance stays;
 * - `set_to_plan`: the plan balance becomes the new plan's monthly allowance;
 * - `{ adjust: n }`: n plan credits added (or removed, plan first then top-up),
 *   at most ±5,000.
 * The credits are written after the provider confirmed; if that fails (e.g. the
 * balance can't go below 0) the plan change stands and `creditsError` says so.
 */
export async function changeSubscriptionPlanBySupport(
  userId: string,
  input: { plan: PaidPlanKey; interval: BillingInterval; proration: PlanChangeProration; credits: SupportPlanChangeCredits },
  ctx: { requestId: string; key: string; actorId: string | null }
): Promise<SupportPlanChangeResult> {
  const sub = await loadSubscription(userId);
  if (!sub?.providerSubscriptionId || !["ACTIVE", "TRIALING"].includes(sub.status)) {
    throw Errors.conflict("Only an active subscription can change plan", "subscription_not_active");
  }
  const planBefore = resolveSubscriptionPlan(sub).plan;
  if (planBefore === "FREE") throw Errors.conflict("Only an active subscription can change plan", "subscription_not_active");
  if (sub.cancelAtPeriodEnd) {
    throw Errors.conflict("A cancellation is scheduled; it must be undone first", "cancel_scheduled");
  }
  if (typeof input.credits === "object") {
    const n = input.credits.adjust;
    if (!Number.isInteger(n) || n === 0 || Math.abs(n) > PLAN_CHANGE_MAX_ADJUST) {
      throw Errors.badRequest(`The credit change must be a whole number from 1 to ${PLAN_CHANGE_MAX_ADJUST}`, "invalid_credit_change");
    }
  }
  const from = { plan: sub.plan, interval: sub.interval === "year" ? ("year" as const) : ("month" as const) };
  const to = { plan: input.plan, interval: input.interval };
  const changeKind = planChangeKind(from, to);
  if (changeKind === "same") throw Errors.conflict("This is already the plan", "same_plan");

  const provider = requireProvider(ctx.requestId, "change_plan");
  await providerCall(ctx.requestId, "change_plan", () =>
    provider.changeSubscriptionPlan(sub.providerSubscriptionId!, to, { proration: input.proration })
  );

  const accountId = await db.$transaction(async (tx) => {
    await tx.subscription.update({ where: { userId }, data: { plan: to.plan, interval: to.interval } });
    const account = await ensureCreditAccountInTx(tx, userId);
    await tx.creditAccount.update({ where: { id: account.id }, data: { allowancePlan: to.plan } });
    return account.id;
  });

  let creditsDelta: number | null = 0;
  let creditsError: string | null = null;
  let balance: { planBalance: number; topupBalance: number } | null = null;
  const reason = `admin_plan_change:${from.plan}-${to.plan}`;
  try {
    if (input.credits === "set_to_plan") {
      const account = await db.creditAccount.findUniqueOrThrow({ where: { id: accountId }, select: { planBalance: true, topupBalance: true } });
      creditsDelta = PLANS[to.plan].credits - account.planBalance;
      balance = creditsDelta === 0
        ? account
        : await adjust(accountId, { plan: creditsDelta }, reason, `${ctx.key}:credits`, ctx.actorId ?? undefined);
    } else if (typeof input.credits === "object") {
      const n = input.credits.adjust;
      creditsDelta = n;
      balance = await adjust(accountId, n > 0 ? { plan: n } : n, reason, `${ctx.key}:credits`, ctx.actorId ?? undefined);
    } else {
      balance = await db.creditAccount.findUnique({ where: { id: accountId }, select: { planBalance: true, topupBalance: true } });
    }
  } catch (e) {
    log.error({ requestId: ctx.requestId, billing: "change_plan_credits", err: errInfo(e) });
    creditsDelta = null;
    creditsError = e instanceof ApiError ? e.code : "credits_not_applied";
  }

  const planAfter = resolveSubscriptionPlan({ ...sub, plan: to.plan }).plan;
  await applyMemberLimitSafely(userId, planBefore, planAfter, ctx.requestId);
  await notifySafely(userId, { kind: "plan_changed", plan: to.plan }, `billing:plan_changed:${sub.providerSubscriptionId}:${to.plan}:${to.interval}`);
  return {
    from,
    to,
    kind: changeKind === "upgrade" ? "upgrade" : "downgrade",
    planBefore,
    planAfter,
    creditsDelta,
    creditsError,
    balance,
  };
}

/** Statuses a dispute can be settled to (`ADMIN_CONSOLE.md` §1). */
export const DISPUTE_RESOLUTIONS = ["ACTIVE", "CANCELED", "EXPIRED"] as const;
export type DisputeResolution = (typeof DISPUTE_RESOLUTIONS)[number];

/**
 * Settles a payment dispute (Backoffice Step 5.1, `ADMIN_CONSOLE.md` §1):
 * DISPUTED is sticky (no webhook lifts it), so support sets the status the
 * dispute ended with. Leaving DISPUTED lifts `billing_frozen` (`reserve()`
 * reads the status) and, when the effective plan changes, applies the
 * collaborator limits. Credits that expired while it was disputed (Step 8.4)
 * are not given back here: that is a credit adjustment.
 */
export async function clearDispute(
  userId: string,
  status: DisputeResolution,
  requestId: string
): Promise<{ previousStatus: "DISPUTED"; status: DisputeResolution; planBefore: PlanKey; planAfter: PlanKey }> {
  const result = await db.$transaction(async (tx) => {
    // The same lock the webhooks take, so a billing event can't interleave.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    const sub = await tx.subscription.findUnique({
      where: { userId },
      select: { plan: true, status: true, currentPeriodEnd: true, cancelAtPeriodEnd: true, lastEventAt: true },
    });
    if (!sub) throw Errors.notFound("Subscription");
    if (sub.status !== "DISPUTED") throw Errors.conflict("This subscription is not disputed", "not_disputed");
    const updated = await tx.subscription.update({
      where: { userId },
      data: { status, ...(status === "ACTIVE" ? {} : { cancelAtPeriodEnd: false }) },
      select: { plan: true, status: true, currentPeriodEnd: true, cancelAtPeriodEnd: true, lastEventAt: true },
    });
    return { planBefore: resolveSubscriptionPlan(sub).plan, planAfter: resolveSubscriptionPlan(updated).plan };
  });
  await applyMemberLimitSafely(userId, result.planBefore, result.planAfter, requestId);
  return { previousStatus: "DISPUTED", status, ...result };
}

async function notifySafely(userId: string, payload: Record<string, unknown>, dedupeKey: string) {
  try {
    await notify(userId, "SUBSCRIPTION_CHANGED", payload, { dedupeKey });
  } catch (e) {
    log.error({ billing: "notify", err: errInfo(e) });
  }
}

/**
 * The caller's subscription and effective plan (the same plan as
 * `getEntitlements`), when their credits next reset, and what they can do
 * from the billing page. Provider ids are never sent to the browser.
 */
export async function getMySubscription(userId: string): Promise<MySubscription> {
  const grant = await ensureCurrentGrantForUser(userId).catch(() => null);
  const [sub, entitlements, account] = await Promise.all([
    loadSubscription(userId),
    getEntitlements(userId),
    db.creditAccount.findUnique({ where: { userId }, select: { planBalance: true, topupBalance: true } }),
  ]);
  const resetsAt = grant?.resetsAt?.toISOString() ?? null;
  const balance = (account?.planBalance ?? 0) + (account?.topupBalance ?? 0);
  if (!sub) return { effectivePlan: entitlements.plan, resetsAt, balance, subscription: null };
  const now = new Date();
  const periodOver = sub.currentPeriodEnd !== null && sub.currentPeriodEnd <= now;
  const live = ["ACTIVE", "TRIALING"].includes(sub.status) && entitlements.plan !== "FREE";
  return {
    effectivePlan: entitlements.plan,
    resetsAt,
    balance,
    subscription: {
      plan: sub.plan,
      interval: sub.interval === "year" ? "year" : "month",
      status: sub.status,
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      canManage: Boolean(sub.providerCustomerId),
      canCancel: Boolean(sub.providerSubscriptionId) && CANCELLABLE.has(sub.status) && !sub.cancelAtPeriodEnd && !periodOver,
      canResume: Boolean(sub.providerSubscriptionId) && live && sub.cancelAtPeriodEnd && !periodOver,
      canChangePlan: Boolean(sub.providerSubscriptionId) && live && !sub.cancelAtPeriodEnd,
      paymentIssue: sub.status === "PAST_DUE",
    },
  };
}
