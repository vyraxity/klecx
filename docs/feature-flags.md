# Feature switches and the AI kill switch (Step 10.6)

Some features can be **paused without a code change**, for example when the AI provider has an outage, costs spike, a feature is being abused, or a tester finds a serious bug. Pausing never deletes anything, and turning the feature back on restores it as it was.

The code is in `server/flags.ts` (server) and `lib/features/flags.ts` (the list of keys, shared with the browser).

## The switches

| Key | What it pauses | What keeps working | What people see |
| --- | --- | --- | --- |
| `ai` | **The kill switch.** Every new AI call: answers, regenerations, Asks, the question queue, reviews, voice input, natural-voice read-aloud (not yet cached) and voice previews. | Everything else: reading, comments, `@mentions`, downloads, sharing, settings. Answers already being written finish. Cached read-aloud audio still plays. | A banner at the top of the app ("AI is paused for a moment"); Send, the microphone and "Ask Klecx to review" are greyed out with "Paused for a moment"; a request that gets through anyway answers 503 `ai_paused`. |
| `webSearch` | The web-search tool. | Answers (written without searching; no search surcharge). | Nothing special: the answer just doesn't cite web sources. |
| `voiceInput` | Voice input (transcription). | Typing. | The microphone is greyed out; 503 `feature_paused`. |
| `naturalVoices` | Natural voices for read-aloud (new audio). | Read-aloud with the browser's voice; audio already generated plays as before. | The player switches to the browser voice ("unavailable"). |
| `documentReview` | "Ask Klecx to review". | Existing review comments and their fixes. | The Review button is greyed out; 503 `feature_paused`. |
| `collaboration` | New invitations, resending invitations, new share links. | Existing members, existing invitations (they can still be accepted) and existing share links. | "This feature is paused for a moment…" in the invite / share dialog. |
| `signups` | New accounts (email and Google/GitHub). | Signing in to existing accounts. | "New sign-ups are paused for now…" on the sign-up form. A Google/GitHub sign-up lands on the sign-in error page. |
| `checkout` | New purchases and plan upgrades. | Webhooks, credits for renewals, cancel, resume, the payment portal and invoices. | "This feature is paused for a moment…" on Plan & billing. |
| `imageGeneration` | **Off by default** (text-only launch): image generations and regenerations. An admin **turns it on** (`enabled: true`) once Creem has approved image generation for the store (`CLAUDE.md`, "Text-only launch"), and can turn it off again. | Text answers and everything else; existing images stay. | While off: no image mode in the composer, no image starters, no image plan lines or image costs on pricing, text-only FAQ and help wording, image answers can't be regenerated; a request that gets through answers 403 `image_generation_disabled`. |

Every feature has a **default**: on, except `imageGeneration` (`DEFAULT_OFF_FEATURES` in `lib/features/flags.ts`). `DISABLED_FEATURES` (layer 1) keeps a feature off whatever an admin does; otherwise an admin's runtime switch (layer 2) decides, and without one the default. A `feature_flags` row exists only while a feature differs from its default: `enabled = false` = paused, `enabled = true` = turned on (image generation). Billing stays hidden until `BILLING_ENABLED=true` (no switch can show it). Image generation used to be the build-time variable `NEXT_PUBLIC_IMAGE_GENERATION_ENABLED` (removed 2026-12-16). For the whole site, `MAINTENANCE_MODE=true` sends every page to `/maintenance`.

## Layer 1: `DISABLED_FEATURES` (environment variable)

For a feature that should stay off on a deployment, e.g. `DISABLED_FEATURES="voiceInput,documentReview"`.

- Vercel: Project → Settings → Environment Variables → add or edit `DISABLED_FEATURES` for **Production** or **Preview** → Save → **Redeploy** the latest deployment (Vercel applies variables only to new deployments; this takes a minute or two).
- An unknown key (a typo) stops the app from starting, with the list of known keys in the build/function log. That's on purpose: a typo must not leave a feature on silently.
- An admin can't turn on at runtime a feature this variable turns off.

## Layer 2: an admin's runtime pause (no redeploy)

For an emergency. It takes effect at once on the server that handles the request and **within 10 seconds** everywhere else (`FEATURE_FLAG_CACHE_MS`). The app rechecks every minute, and when the tab regains focus, to show or hide the banner and the greyed-out buttons.

Since Backoffice Step 2.1 the admin routes accept only a token signed with the backoffice's key (`docs/admin-api.md`); the browser console no longer works on preview or production. Until the backoffice's switches page exists (Backoffice Step 6.1), use `scripts/admin-call.mjs` from a terminal, with that environment's values in your shell (never committed, never in chat):

```bash
export KLECX_API_URL=https://dev.klecx.com KLECX_AUDIENCE=klecx-preview BACKOFFICE_KEY_ID=... BACKOFFICE_SIGNING_KEY='...'
```

```bash
node scripts/admin-call.mjs GET /api/v1/admin/features
```

```bash
node scripts/admin-call.mjs PUT /api/v1/admin/features/ai '{"enabled":false,"reason":"provider outage"}'
```

```bash
node scripts/admin-call.mjs PUT /api/v1/admin/features/ai '{"enabled":true}'
```

Locally, use the same script with `KLECX_API_URL=http://localhost:3000`, `KLECX_AUDIENCE=klecx-local` and a local key pair (`docs/admin-api.md`, "Keys"), or the backoffice's Operations → Feature switches. The old browser-console call with a `users.role = ADMIN` account was removed in Backoffice Step 7.2 (401 without a token, in every environment).

Replace `ai` with any key from the table. Each answer shows `enabled` (what the app does now), `disabledByEnv` (off through `DISABLED_FEATURES`: change the variable and redeploy instead) and `paused` (who paused it — `byAdminId` for a backoffice admin, `byUserId` only on pauses made by a Klecx admin account before Backoffice Step 2.1 — when and why).

Every change is written to `audit_logs` (`FEATURE_PAUSED` / `FEATURE_RESUMED`, `target_id` = the key) and logged as `feature flag changed`; `GET /api/v1/admin/features/history?key&limit&cursor` (`features.read`, Backoffice Step 6.1) exposes that history to the backoffice. The pauses themselves are rows in `feature_flags` (a row means "off"). Deleting a row by hand also resumes the feature, within 10 seconds.

If the database can't be read, each server keeps the last pauses it knew about.

## When to use which

| Situation | Do this |
| --- | --- |
| The AI provider is down or answers with errors | Pause `ai`, put a note on the status page, resume when it's back. |
| Costs climb faster than expected (an alert from `docs/observability.md`) | Pause `ai` first, find the cause (`GET /api/v1/admin/metrics`), then suspend the account or freeze its credits (`ADMIN_CONSOLE.md` §14) and resume. |
| The web-search provider is down or near its daily cap | Pause `webSearch`. |
| Invitation or share-link spam | Pause `collaboration`, suspend the accounts involved, resume. |
| A wave of fake sign-ups, or the beta is full | Pause `signups`. |
| A billing bug or a problem at the payment provider | Pause `checkout`; renewals and webhooks keep working. |
| A feature should stay off on one environment | `DISABLED_FEATURES` there. |

## For developers

- Server: `await assertFeature("collaboration")` (503 `feature_paused` when off), `await assertAiFeature("documentReview")` (the kill switch, then the feature's own switch), `await isFeatureOn("webSearch")` to just skip something. Check **after** authorization (a stranger must still get 404) and **before** reserving credits or calling a provider.
- Every AI call that reserves credits through `reserveForWorkspaceGeneration()` is also refused there when `ai` is paused: a safety net for new AI features.
- Browser: `useFeatureFlags()` (`lib/api/hooks/features.tsx`) gives `{ ai, webSearch, …, imageGeneration }` from `GET /api/v1/features` (signed-in only; booleans, never reasons). Only `<AiPausedBanner>` in the app shell fetches (`{ fetch: true }`); other controls read its cache. Until it answers (and on signed-out pages such as pricing), the states the root layout rendered with apply (`<FeatureStatesProvider>`, from `getFeatureStates()`), else each default. Grey out a control with `<Gated reason={{ code: "paused" }}>`.
- Image generation: `await isFeatureOn("imageGeneration")` on the server (entitlements, `createAndStreamGeneration`, help articles, the pricing page's FAQ data, metadata); `useFeatureFlags().imageGeneration` in the browser. A new switch that is off by default goes into `DEFAULT_OFF_FEATURES`.
- A new switch: add the key to `FEATURE_KEYS` with a comment, check it in the service, list it in the table above, in `README.md` (`DISABLED_FEATURES`) and in `.env.example`.
- Tests: under Jest the runtime pauses are read only in a test file that calls `enableRuntimePausesForTesting(true)`, because the test workers share one database. See `__tests__/step-10-6-feature-flags.test.ts`. `jest.setup.ts` runs the tests with image generation **on** (`setFeatureDefaultsForTesting({ imageGeneration: true })`, as the image tests ran before); tests of the off state set it to `false`.
