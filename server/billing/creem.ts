import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  BILLING_INTERVALS,
  BillingProviderError,
  PAID_PLANS,
  WebhookSignatureError,
  type BillingEventData,
  type BillingInterval,
  type BillingProvider,
  type NormalizedEvent,
  type PaidPlanKey,
  type PlanChangeProration,
  type ProviderSubscriptionStatus,
} from "@/server/billing/provider";

/**
 * Creem adapter (Step 8.2), plain `fetch` with the `x-api-key` header.
 * Paths and fields checked against docs.creem.io on 2026-11-19:
 * - `POST /v1/checkouts` { product_id, request_id, success_url, customer: { id | email }, metadata } → { id, checkout_url }
 * - `POST /v1/customers/billing` { customer_id } → { customer_portal_link }
 * - `POST /v1/subscriptions/{id}/cancel` { mode: "scheduled" | "immediate", onExecute: "cancel" }
 * - `POST /v1/subscriptions/{id}/resume` (no body; only `paused` / `scheduled_cancel` subscriptions) — 2026-11-21
 * - `POST /v1/subscriptions/{id}/upgrade` { product_id, update_behavior } — 2026-11-21; takes effect now,
 *   `proration-charge-immediately` charges the prorated difference at once
 * - webhooks: `creem-signature` = hex HMAC-SHA256 of the raw body with the webhook secret;
 *   payload { id: "evt_…", eventType, created_at (ms), object }.
 * Errors come back as { trace_id, status, error, message[] }.
 */

export const CREEM_TEST_API_BASE = "https://test-api.creem.io";
export const CREEM_LIVE_API_BASE = "https://api.creem.io";

/** No retries: checkouts and cancellations are not idempotent. */
export const CREEM_TIMEOUT_MS = 10_000;

/**
 * Creem's `update_behavior` for a plan change (docs.creem.io, "Upgrade
 * subscription" and "Subscription upgrades", read 2026-12-17).
 */
export const CREEM_UPDATE_BEHAVIOR: Record<PlanChangeProration, string> = {
  charge_immediately: "proration-charge-immediately",
  charge_next_invoice: "proration-charge",
  none: "proration-none",
};

export type CreemProductIds = Record<PaidPlanKey, Record<BillingInterval, string>>;

export type CreemConfig = {
  apiKey: string;
  apiBase: string;
  webhookSecret?: string;
  products: CreemProductIds;
};

/** plan + interval → Creem product id. Only the server knows product ids; the client sends `{ plan, interval }`. */
export function creemProductId(
  products: CreemProductIds,
  plan: PaidPlanKey,
  interval: BillingInterval
): string {
  const id = products[plan]?.[interval];
  if (!id) {
    throw new BillingProviderError("checkout", `No Creem product for ${plan}/${interval}`);
  }
  return id;
}

type FetchLike = typeof fetch;

type Json = Record<string, unknown>;
const asObject = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const asString = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const asNumber = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Creem sends related objects either expanded (`{ id, … }`) or as a bare id. */
const idOf = (v: unknown): string | null => asString(v) ?? asString(asObject(v)?.id);
function asDate(v: unknown): Date | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

const CREEM_STATUSES: Record<string, ProviderSubscriptionStatus> = {
  active: "active",
  trialing: "trialing",
  past_due: "past_due",
  unpaid: "unpaid",
  paused: "paused",
  scheduled_cancel: "scheduled_cancel",
  canceled: "canceled",
  cancelled: "canceled",
  expired: "expired",
};

function readSubscription(v: unknown): BillingEventData["subscription"] {
  const o = asObject(v);
  const id = idOf(v);
  if (!id) return null;
  return {
    id,
    status: CREEM_STATUSES[asString(o?.status) ?? ""] ?? "unknown",
    productId: idOf(o?.product),
    currentPeriodStart: asDate(o?.current_period_start_date),
    currentPeriodEnd: asDate(o?.current_period_end_date),
    canceledAt: asDate(o?.canceled_at),
  };
}

function readTransaction(v: unknown): BillingEventData["transaction"] {
  const o = asObject(v);
  const id = idOf(v);
  if (!id) return null;
  return {
    id,
    amountPaid: asNumber(o?.amount_paid) ?? asNumber(o?.amount),
    refundedAmount: asNumber(o?.refunded_amount),
  };
}

/**
 * Reads the fields the state machine needs out of a Creem event object
 * (docs.creem.io `code/webhooks`, read 2026-11-20). `checkout.completed` carries
 * a checkout (`request_id`, `metadata`, `customer`, `subscription`, `order`);
 * `subscription.*` a subscription (`last_transaction` on paid/canceled/expired);
 * `refund.created` a refund (`refund_amount`, `reason`, `transaction`,
 * `subscription`, `checkout`); `dispute.created` a dispute.
 */
export function readCreemEventData(type: string, object: unknown): BillingEventData {
  const o = asObject(object) ?? {};
  const isSubscription = type.startsWith("subscription.");
  const checkout = type === "checkout.completed" ? o : asObject(o.checkout);
  const metadata = asObject(o.metadata) ?? asObject(checkout?.metadata) ?? {};

  const subscription = isSubscription ? readSubscription(o) : readSubscription(o.subscription);
  const transaction = isSubscription
    ? readTransaction(o.last_transaction ?? o.last_transaction_id)
    : type === "checkout.completed"
      ? readTransaction(asObject(o.order)?.transaction)
      : readTransaction(o.transaction);

  return {
    requestId: asString(o.request_id) ?? asString(checkout?.request_id),
    metadataUserId: asString(metadata.userId),
    metadataPlan: asString(metadata.plan),
    metadataInterval: asString(metadata.interval),
    customerId: idOf(o.customer) ?? (isSubscription ? null : idOf(asObject(o.subscription)?.customer)),
    subscription,
    transaction,
    refund:
      type === "refund.created" && idOf(o)
        ? { id: idOf(o)!, amount: asNumber(o.refund_amount), reason: asString(o.reason) }
        : null,
    dispute: type === "dispute.created" && idOf(o) ? { id: idOf(o)! } : null,
  };
}

/**
 * Backoffice Step 3.2 — financial breakdown of a Creem webhook object, in
 * minor units (cents). Verified against `docs.creem.io/code/webhooks.md` and
 * `docs.creem.io/api-reference/endpoint/get-transaction.md` (2026-12-11):
 * - `last_transaction.amount_paid` **includes** `tax_amount` (e.g. `amount: 1000`,
 *   `tax_amount: 210`, `amount_paid: 1210`), and reflects any discount. Gross
 *   revenue (ex-tax) is therefore `max(0, amount_paid - tax_amount)` (falling
 *   back to `max(0, amount - discount_amount)` when `amount_paid` is absent).
 * - Creem's transaction and webhook payloads have **no fee field** today;
 *   `feeCents` reads `fee_amount`/`fee` if ever added, otherwise returns `null`
 *   so the backoffice applies its configured fee rate (3.9% + $0.40).
 */
export type CreemEventFinancials = {
  transactionId: string | null;
  refundId: string | null;
  disputeId: string | null;
  grossPaymentCents: number;
  taxCents: number;
  feeCents: number | null;
  refundExTaxCents: number;
  refundTaxCents: number;
  disputeExTaxCents: number;
};

function splitProportionalTax(
  totalCents: number,
  txAmountPaid: number | null,
  txTaxAmount: number | null
): { exTaxCents: number; taxCents: number } {
  const safeTotal = Math.max(0, totalCents);
  const tax = Math.max(0, txTaxAmount ?? 0);
  if (txAmountPaid !== null && txAmountPaid > 0 && tax > 0) {
    const exTax = Math.round((safeTotal * Math.max(0, txAmountPaid - tax)) / txAmountPaid);
    return { exTaxCents: exTax, taxCents: Math.max(0, safeTotal - exTax) };
  }
  return { exTaxCents: safeTotal, taxCents: 0 };
}

export function readCreemEventFinancials(type: string, object: unknown): CreemEventFinancials {
  const o = asObject(object) ?? {};
  const isSubscription = type.startsWith("subscription.");
  const txRaw = isSubscription ? (o.last_transaction ?? o.last_transaction_id) : o.transaction;
  const tx = asObject(txRaw);
  const transactionId = idOf(txRaw);

  let grossPaymentCents = 0;
  let taxCents = 0;
  let feeCents: number | null = null;
  let refundId: string | null = null;
  let refundExTaxCents = 0;
  let refundTaxCents = 0;
  let disputeId: string | null = null;
  let disputeExTaxCents = 0;

  if (type === "subscription.paid") {
    const amountPaid = asNumber(tx?.amount_paid);
    const amount = asNumber(tx?.amount);
    const discount = Math.max(0, asNumber(tx?.discount_amount) ?? 0);
    taxCents = Math.max(0, asNumber(tx?.tax_amount) ?? 0);
    if (amountPaid !== null) {
      grossPaymentCents = Math.max(0, amountPaid - taxCents);
    } else if (amount !== null) {
      grossPaymentCents = Math.max(0, amount - discount);
    }
    feeCents =
      asNumber(tx?.fee_amount) ??
      asNumber(tx?.fee) ??
      asNumber(o.fee_amount) ??
      asNumber(o.fee);
  } else if (type === "refund.created") {
    refundId = idOf(o);
    const refundTotal = Math.max(0, asNumber(o.refund_amount) ?? 0);
    const split = splitProportionalTax(refundTotal, asNumber(tx?.amount_paid), asNumber(tx?.tax_amount));
    refundExTaxCents = split.exTaxCents;
    refundTaxCents = split.taxCents;
  } else if (type === "dispute.created") {
    disputeId = idOf(o);
    const disputeTotal = Math.max(0, asNumber(o.amount) ?? asNumber(tx?.amount_paid) ?? 0);
    const split = splitProportionalTax(disputeTotal, asNumber(tx?.amount_paid), asNumber(tx?.tax_amount));
    disputeExTaxCents = split.exTaxCents;
  }

  return {
    transactionId,
    refundId,
    disputeId,
    grossPaymentCents,
    taxCents,
    feeCents,
    refundExTaxCents,
    refundTaxCents,
    disputeExTaxCents,
  };
}

/**
 * A Creem webhook body (already parsed) → the event the state machine reads.
 * Used after the signature check, and by the admin re-run (Backoffice Step 5.3)
 * on the payload stored in `billing_events`. Null when it has no id or type.
 */
export function parseCreemEvent(payload: unknown): NormalizedEvent | null {
  const p = (payload ?? {}) as { id?: unknown; eventType?: unknown; created_at?: unknown; object?: unknown };
  if (typeof p.id !== "string" || typeof p.eventType !== "string") return null;
  const createdAt =
    typeof p.created_at === "number" ? new Date(p.created_at) : new Date(String(p.created_at ?? ""));
  return {
    provider: "creem",
    id: p.id,
    type: p.eventType,
    createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
    object: p.object ?? null,
    payload,
    data: readCreemEventData(p.eventType, p.object),
  };
}

export function createCreemProvider(config: CreemConfig, fetchImpl: FetchLike = fetch): BillingProvider {
  const base = config.apiBase.replace(/\/+$/, "");

  async function call<T>(operation: string, path: string, body?: unknown, method: "GET" | "POST" = "POST"): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          "x-api-key": config.apiKey,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          accept: "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(CREEM_TIMEOUT_MS),
      });
    } catch (e) {
      const cause = e instanceof Error ? e.name : "unknown";
      throw new BillingProviderError(operation, "Creem request failed", { cause });
    }

    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const traceId = typeof json?.trace_id === "string" ? json.trace_id : undefined;
      throw new BillingProviderError(operation, `Creem answered ${res.status}`, {
        status: res.status,
        traceId,
      });
    }
    if (!json) {
      throw new BillingProviderError(operation, "Creem sent an unreadable response", { status: res.status });
    }
    return json as T;
  }

  return {
    name: "creem",

    async createCheckout(input) {
      const productId = creemProductId(config.products, input.plan, input.interval);
      const out = await call<{ id?: unknown; checkout_url?: unknown }>("checkout", "/v1/checkouts", {
        product_id: productId,
        request_id: input.requestId,
        success_url: input.successUrl,
        // Creem takes one of `id` or `email`.
        customer: input.customerId ? { id: input.customerId } : { email: input.email },
        metadata: { userId: input.userId, plan: input.plan, interval: input.interval },
      });
      if (typeof out.checkout_url !== "string" || typeof out.id !== "string") {
        throw new BillingProviderError("checkout", "Creem checkout response has no checkout_url");
      }
      return { url: out.checkout_url, checkoutId: out.id };
    },

    async createPortalLink(customerId) {
      const out = await call<{ customer_portal_link?: unknown }>("portal", "/v1/customers/billing", {
        customer_id: customerId,
      });
      if (typeof out.customer_portal_link !== "string") {
        throw new BillingProviderError("portal", "Creem portal response has no customer_portal_link");
      }
      return { url: out.customer_portal_link };
    },

    async cancelSubscription(subscriptionId, { atPeriodEnd }) {
      await call(
        "cancel",
        `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
        atPeriodEnd ? { mode: "scheduled", onExecute: "cancel" } : { mode: "immediate" }
      );
    },

    async resumeSubscription(subscriptionId) {
      await call("resume", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/resume`);
    },

    async changeSubscriptionPlan(subscriptionId, target, options) {
      await call("change_plan", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/upgrade`, {
        product_id: creemProductId(config.products, target.plan, target.interval),
        update_behavior: CREEM_UPDATE_BEHAVIOR[options?.proration ?? "charge_immediately"],
      });
    },

    async getSubscription(subscriptionId) {
      try {
        const out = await call<unknown>(
          "get_subscription",
          `/v1/subscriptions?subscription_id=${encodeURIComponent(subscriptionId)}`,
          undefined,
          "GET"
        );
        return readSubscription(out);
      } catch (e) {
        if (e instanceof BillingProviderError && e.details.status === 404) return null;
        throw e;
      }
    },

    verifyWebhook(rawBody, signature) {
      if (!config.webhookSecret) {
        throw new BillingProviderError("webhook", "CREEM_WEBHOOK_SECRET is not set");
      }
      if (!signature) throw new WebhookSignatureError("Missing creem-signature header");
      const expected = createHmac("sha256", config.webhookSecret).update(rawBody, "utf8").digest();
      const given = /^[0-9a-f]+$/i.test(signature.trim()) ? Buffer.from(signature.trim(), "hex") : Buffer.alloc(0);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new WebhookSignatureError();
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        throw new WebhookSignatureError("Webhook body is not JSON");
      }
      const event = parseCreemEvent(payload);
      if (!event) throw new WebhookSignatureError("Webhook body has no id or eventType");
      return event;
    },

    parseStoredEvent(payload) {
      return parseCreemEvent(payload);
    },

    planForProduct(productId) {
      for (const plan of PAID_PLANS) {
        for (const interval of BILLING_INTERVALS) {
          if (config.products[plan]?.[interval] === productId) return { plan, interval };
        }
      }
      return null;
    },
  };
}
