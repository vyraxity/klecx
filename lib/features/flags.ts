/**
 * Feature switches (Step 10.6): risky features that can be paused without a code change.
 *
 * Every feature has a default (`featureDefault()`): on, except the features in
 * `DEFAULT_OFF_FEATURES` (image generation). Two layers change it:
 * - `DISABLED_FEATURES` (env, comma-separated keys): off for that deployment until the
 *   variable changes (Vercel applies it on the next deploy or redeploy); nothing turns it on;
 * - an admin's runtime switch (`feature_flags` table, `PUT /api/v1/admin/features/:key`):
 *   pauses a feature that is on by default, or turns on one that is off by default;
 *   takes effect within `FEATURE_FLAG_CACHE_MS` on every server instance, no redeploy.
 *
 * This file is isomorphic (keys and the browser-facing shape); the server side is `server/flags.ts`.
 */
export const FEATURE_KEYS = [
  /** The kill switch: every new AI call (answers, Asks, the question queue, reviews,
   *  voice input, natural-voice read-aloud and voice previews). */
  "ai",
  /** The web-search tool: answers are written without searching. */
  "webSearch",
  /** Voice input (transcription) in the composer. */
  "voiceInput",
  /** Natural voices for read-aloud: the player uses the browser's voice. */
  "naturalVoices",
  /** "Ask Klecx to review" on responses and documents. */
  "documentReview",
  /** New invitations (and resends) and new share links; existing members and links keep working. */
  "collaboration",
  /** New sign-ups (email and Google/GitHub); existing accounts still sign in. */
  "signups",
  /** New checkouts and plan upgrades; webhooks, cancel, resume and the portal keep working. */
  "checkout",
  /**
   * Image generation (text-only launch, owner decided 2026-11-20). **Off by default**:
   * on only after an admin turns it on (Creem's image requirements: `CLAUDE.md`,
   * "Text-only launch"). Moved from `NEXT_PUBLIC_IMAGE_GENERATION_ENABLED` on 2026-12-16.
   */
  "imageGeneration",
] as const;

export type FeatureKey = (typeof FEATURE_KEYS)[number];

export type FeatureStates = Record<FeatureKey, boolean>;

export function isFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === "string" && (FEATURE_KEYS as readonly string[]).includes(value);
}

/** How long a server instance trusts its copy of the runtime pauses. */
export const FEATURE_FLAG_CACHE_MS = 10_000;

/** Features that stay off until an admin turns them on (a runtime switch with `enabled: true`). */
export const DEFAULT_OFF_FEATURES: readonly FeatureKey[] = ["imageGeneration"];

/**
 * A feature's state when no admin has changed it. Under Jest, a test can change a
 * default for its own file (`setFeatureDefaultsForTesting`): `jest.setup.ts` runs the
 * image tests with image generation on, as they ran before the switch moved here.
 */
export function featureDefault(key: FeatureKey): boolean {
  if (process.env.NODE_ENV === "test") {
    const override = testDefaults()[key];
    if (typeof override === "boolean") return override;
  }
  return !DEFAULT_OFF_FEATURES.includes(key);
}

/** Every feature at its default: the browser's state until the server's answer is known. */
export function defaultFeatureStates(): FeatureStates {
  return Object.fromEntries(FEATURE_KEYS.map((key) => [key, featureDefault(key)])) as FeatureStates;
}

/** Every feature on (tests and fixtures). */
export const ALL_FEATURES_ON: FeatureStates = Object.fromEntries(
  FEATURE_KEYS.map((key) => [key, true])
) as FeatureStates;

type TestDefaults = Partial<Record<FeatureKey, boolean>>;
const TEST_DEFAULTS_KEY = "__klecxFeatureDefaultsForTesting";

function testDefaults(): TestDefaults {
  return ((globalThis as Record<string, unknown>)[TEST_DEFAULTS_KEY] as TestDefaults | undefined) ?? {};
}

/** Jest only: change features' defaults for the current test file (merged into the earlier ones). */
export function setFeatureDefaultsForTesting(defaults: TestDefaults): void {
  if (process.env.NODE_ENV !== "test") return;
  (globalThis as Record<string, unknown>)[TEST_DEFAULTS_KEY] = { ...testDefaults(), ...defaults };
}

/** The error codes a paused feature answers with (503). */
export const AI_PAUSED_CODE = "ai_paused";
export const FEATURE_PAUSED_CODE = "feature_paused";
