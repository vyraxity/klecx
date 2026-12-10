import "server-only";
import { CREDIT_USD, GROUNDING_SURCHARGE_CREDITS } from "@/lib/ai/model-catalog";
import {
  DAILY_SEARCH_REQUEST_CAP,
  FREE_SEARCH_REQUESTS_PER_MONTH,
  getProviderPrice,
} from "@/lib/ai/provider-prices";

/**
 * Step 10.2 / Backoffice Step 3.1 — what an AI call cost us at the provider,
 * in USD, from the usage recorded on its `Generation` and the **provider**
 * price book (`lib/ai/provider-prices.ts`) at the call's start time. Used by
 * the metrics, the cost alerts and `ai_cost_records`. A call with no usage
 * recorded costs 0 here.
 *
 * Customer credit charges stay in `lib/ai/model-catalog.ts` and
 * `lib/speech/pricing.ts` and are unaffected.
 */

/**
 * Provider price of one search query (Grounding with Google Search), USD:
 * $14 per 1,000 **queries**, after 5,000 free search requests a month shared
 * by every Gemini 3+ model on the account (confirmed by the owner from the
 * pricing page, Standard tab, 2026-11-24). One grounded request can run
 * several queries. Costs here ignore the free allowance (it's per account and
 * month); the metrics show the month's count against it.
 */
export const PROVIDER_SEARCH_USD = getProviderPrice("search")?.perSearchQuery ?? 0.014;

export { FREE_SEARCH_REQUESTS_PER_MONTH, DAILY_SEARCH_REQUEST_CAP };

/** What we charge for one search, USD (the credit surcharge). */
export const SEARCH_SURCHARGE_USD = GROUNDING_SURCHARGE_CREDITS * CREDIT_USD;

export type Usage = {
  inputTokens?: unknown;
  outputTokens?: unknown;
  thoughtTokens?: unknown;
  searches?: unknown;
  searchQueries?: unknown;
  searchInputTokens?: unknown;
  searchOutputTokens?: unknown;
  audioInputTokens?: unknown;
  seconds?: unknown;
  chars?: unknown;
  images?: unknown;
};

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function readUsage(raw: unknown): Usage {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Usage) : {};
}

/** Web searches (grounded requests) behind one call. */
export function searchesOf(raw: unknown): number {
  return num(readUsage(raw).searches);
}

/** Search queries the provider ran (older rows recorded only `searches`: one each). */
export function searchQueriesOf(raw: unknown): number {
  const u = readUsage(raw);
  return num(u.searchQueries) || num(u.searches);
}

/** The search requests' own cost: queries + their tokens on the economy model. */
export function searchCostUsd(raw: unknown, at: Date = new Date()): number {
  const u = readUsage(raw);
  const perQuery = getProviderPrice("search", at)?.perSearchQuery ?? 0;
  const economy = getProviderPrice("text-economy", at);
  const economyIn = economy?.in ?? 0;
  const economyOut = economy?.out ?? 0;
  return (
    searchQueriesOf(raw) * perQuery +
    (num(u.searchInputTokens) * economyIn + num(u.searchOutputTokens) * economyOut) / 1_000_000
  );
}

export interface CostInput {
  kind: string;
  modelKey: string;
  status: string;
  usage: unknown;
  createdAt: Date;
}

/** Provider cost of one call, USD: tokens (or images, or audio seconds) plus executed searches. */
export function generationCostUsd(g: CostInput): number {
  const u = readUsage(g.usage);
  if (g.kind === "SPEECH") {
    // Failed read-aloud rows keep the pre-call estimate in `usage.seconds`.
    if (g.status !== "COMPLETED") return 0;
    const p = getProviderPrice("speech-natural", g.createdAt);
    if (!p) return 0;
    return (
      num(u.seconds) * (p.perAudioSecond ?? 0) +
      (Math.ceil(num(u.chars) / 4) * (p.ttsTextIn ?? 0)) / 1_000_000
    );
  }
  const p = getProviderPrice(g.modelKey, g.createdAt);
  if (!p) return 0;
  if (g.kind === "IMAGE" || p.perImage !== undefined) {
    // An image is billed by the provider only when one was produced.
    return g.status === "COMPLETED" ? (num(u.images) || 1) * (p.perImage ?? 0) : 0;
  }
  const textIn = p.in ?? 0;
  const audioIn = p.audioIn ?? textIn;
  const out = p.out ?? 0;
  // Audio input (voice) has its own price; the rest of the input is text.
  const inputTokens = num(u.inputTokens);
  const audio = Math.min(num(u.audioInputTokens), inputTokens);
  const tokens =
    ((inputTokens - audio) * textIn + audio * audioIn + (num(u.outputTokens) + num(u.thoughtTokens)) * out) /
    1_000_000;
  return tokens + searchCostUsd(g.usage, g.createdAt);
}
