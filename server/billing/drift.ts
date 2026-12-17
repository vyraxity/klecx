import "server-only";
import type { PlanKey } from "@/server/billing/plans";
import type { BillingEventData, BillingProvider, ProviderSubscriptionStatus } from "@/server/billing/provider";
import type { SubStatus } from "@/server/db/generated/client";

/**
 * Comparing a subscription with the billing provider (Step 10.3's
 * `reconcile-billing`, Backoffice Step 5.5's `billing_drifts` and re-sync).
 * One place, so the job, the drift rows and the re-sync check agree.
 */

/** What our row should say for a provider status (as the webhook state machine maps it). */
export const PROVIDER_TO_LOCAL: Partial<Record<ProviderSubscriptionStatus, SubStatus>> = {
  active: "ACTIVE",
  scheduled_cancel: "ACTIVE",
  trialing: "TRIALING",
  past_due: "PAST_DUE",
  unpaid: "PAST_DUE",
  paused: "PAUSED",
  canceled: "CANCELED",
  expired: "EXPIRED",
};

/** Period ends further apart than this count as drift (time zones, clock skew). */
export const PERIOD_TOLERANCE_MS = 36 * 60 * 60_000;

export type DriftReason = "status" | "scheduled_cancel" | "cancel_flag" | "period_end" | "plan" | "missing_at_provider";

export type LocalSubscription = {
  status: SubStatus;
  plan: PlanKey;
  interval: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
};

export type RemoteSubscription = NonNullable<BillingEventData["subscription"]>;

/** Why our row and the provider's subscription disagree; empty when they agree. */
export function driftReasons(
  local: LocalSubscription,
  remote: RemoteSubscription | null,
  provider: Pick<BillingProvider, "planForProduct">
): DriftReason[] {
  if (!remote) return ["missing_at_provider"];
  const reasons: DriftReason[] = [];
  const expected = PROVIDER_TO_LOCAL[remote.status];
  // DISPUTED is ours to settle (Step 8.3): only an admin lifts it.
  if (expected && expected !== local.status && local.status !== "DISPUTED") reasons.push("status");
  if (remote.status === "scheduled_cancel" && !local.cancelAtPeriodEnd) reasons.push("scheduled_cancel");
  if (remote.status === "active" && local.cancelAtPeriodEnd) reasons.push("cancel_flag");
  if (
    remote.currentPeriodEnd &&
    local.currentPeriodEnd &&
    Math.abs(remote.currentPeriodEnd.getTime() - local.currentPeriodEnd.getTime()) > PERIOD_TOLERANCE_MS
  ) {
    reasons.push("period_end");
  }
  const plan = remotePlan(remote, provider);
  if (plan && (plan.plan !== local.plan || plan.interval !== local.interval)) reasons.push("plan");
  return reasons;
}

/** The plan and interval the provider's product sells; null for a product we don't know. */
export function remotePlan(
  remote: RemoteSubscription | null,
  provider: Pick<BillingProvider, "planForProduct">
): { plan: PlanKey; interval: "month" | "year" } | null {
  if (!remote?.productId) return null;
  return provider.planForProduct(remote.productId);
}
