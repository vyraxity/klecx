/**
 * Backoffice Step 3.1 — Provider price book (separate from `lib/ai/model-catalog.ts`).
 *
 * `model-catalog.ts` holds what Klecx **charges** in credits (for example,
 * Standard Reasoning is charged at $1.50 / $7.50 from launch on purpose so
 * customer pricing doesn't jump on 2027-01-01). This file holds what the
 * **provider** actually bills Klecx, with effective dates, so cost dashboards,
 * metrics and per-call cost records (`ai_cost_records`) reflect real provider
 * cost without changing what people are charged.
 *
 * Confirmed on the provider's Standard tab on 2026-11-24.
 * Pure, environment-free module safe to import from tests, server and scripts.
 */

export const PRICE_BOOK_VERSION = "2026-11-24.1";

export const MICRO_USD_PER_USD = 1_000_000;

/** Grounded requests free per month (account-wide, all Gemini 3+ models). */
export const FREE_SEARCH_REQUESTS_PER_MONTH = 5000;

/** The provider's daily cap on grounded requests (account-wide). */
export const DAILY_SEARCH_REQUEST_CAP = 1500;

export type ProviderPriceKey =
  | "text-economy"
  | "text-standard"
  | "audio-transcribe"
  | "image-standard"
  | "speech-natural"
  | "search";

export interface ProviderPriceEntry {
  /** Effective from (UTC ISO-8601 timestamp, inclusive). Sorted oldest first. */
  from: string;
  /** USD per 1M text input tokens. */
  in?: number;
  /** USD per 1M output (and thought) tokens. */
  out?: number;
  /** USD per 1M audio input tokens (when different from `in`). */
  audioIn?: number;
  /** USD per generated image. */
  perImage?: number;
  /** USD per executed search query (Grounding with Google Search). */
  perSearchQuery?: number;
  /** USD per second of synthesized read-aloud audio. */
  perAudioSecond?: number;
  /** USD per 1M text input tokens for read-aloud TTS. */
  ttsTextIn?: number;
}

export const PROVIDER_PRICE_BOOK: Record<ProviderPriceKey, readonly ProviderPriceEntry[]> = {
  "text-economy": [
    // gemini-3.1-flash-lite: $0.25 text in, $0.50 audio in, $1.50 out per 1M tokens.
    { from: "1970-01-01T00:00:00Z", in: 0.25, audioIn: 0.5, out: 1.5 },
  ],
  "text-standard": [
    // gemini-3.8-flash: $0.75 / $3.75 until 2026-12-31; $1.50 / $7.50 from 2027-01-01.
    { from: "1970-01-01T00:00:00Z", in: 0.75, out: 3.75 },
    { from: "2027-01-01T00:00:00Z", in: 1.5, out: 7.5 },
  ],
  "audio-transcribe": [
    // Economy model: $0.25 text in, $0.50 audio in, $1.50 out per 1M tokens.
    { from: "1970-01-01T00:00:00Z", in: 0.25, audioIn: 0.5, out: 1.5 },
  ],
  "image-standard": [
    // $0.067 per generated image.
    { from: "1970-01-01T00:00:00Z", perImage: 0.067 },
  ],
  "speech-natural": [
    // Read-aloud TTS: $0.00015/s + $0.50/1M text tokens until 2026-12-31; doubles on 2027-01-01.
    { from: "1970-01-01T00:00:00Z", perAudioSecond: 0.00015, ttsTextIn: 0.5 },
    { from: "2027-01-01T00:00:00Z", perAudioSecond: 0.0003, ttsTextIn: 1.0 },
  ],
  search: [
    // Grounding with Google Search: $14 per 1,000 queries ($0.014 each), after 5,000 free requests/month.
    { from: "1970-01-01T00:00:00Z", perSearchQuery: 0.014 },
  ],
};

export function isProviderPriceKey(key: string): key is ProviderPriceKey {
  return Object.prototype.hasOwnProperty.call(PROVIDER_PRICE_BOOK, key);
}

/**
 * Returns the provider price entry in force for `key` at `at` (UTC).
 * Falls back to the earliest entry if `at` precedes all effective dates, or
 * null if `key` is not in the price book.
 */
export function getProviderPrice(key: string, at: Date = new Date()): ProviderPriceEntry | null {
  if (!isProviderPriceKey(key)) return null;
  const entries = PROVIDER_PRICE_BOOK[key];
  if (entries.length === 0) return null;
  const ts = at.getTime();
  let chosen = entries[0]!;
  for (const entry of entries) {
    if (Date.parse(entry.from) <= ts) {
      chosen = entry;
    } else {
      break;
    }
  }
  return chosen;
}

/** Converts USD to integer micro-USD (1 USD = 1,000,000), rounding to nearest micro-USD. */
export function usdToMicroUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * MICRO_USD_PER_USD);
}
