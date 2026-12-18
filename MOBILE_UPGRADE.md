# Mobile upgrade plan (after launch)

**Goal:** make Klecx feel like a mobile app on phones, installed or not, until the React Native app exists. Planned for **right after launch**, possibly while Creem reviews the store. Owner's request, 2026-11-27.

This file collects everything that work needs: the measured problems, the fixes, and the mobile/PWA features. Add to it whenever a review or a test finds something mobile-specific; turn items into steps (one PR each) when the work starts.

**The steps, in order, are in §5** (planned 2026-12-18 after a walkthrough of the app on a phone viewport, §1.1, and the owner's three asks: renaming from the top bar, skipping the landing page in the installed app, a splash screen).

---

## 1. Where we are (2026-11-27)

### Measured: Lighthouse on `dev.klecx.com`, Chrome DevTools, device **Mobile**

| Page | Performance | FCP | LCP | TBT | CLS | Speed Index |
| --- | --- | --- | --- | --- | --- | --- |
| `/help` | **74** | 1.6 s | 2.0 s | **1,230 ms** | 0.001 | 2.8 s |
| `/auth/login` | **78** | 1.5 s | 1.8 s | **900 ms** | 0 | 2.6 s |
| `/workspaces` | **64** | 1.6 s | 2.0 s | **1,950 ms** | 0 | **7.3 s** |
| `/settings/usage` | **57** | 1.5 s | 1.9 s | **1,630 ms** | **0.206** | **6.1 s** |

Every page scored low on Mobile (the owner tested all of them; the table has the ones with screenshots). On **Desktop** all pages meet the targets, and **Accessibility** is green everywhere, on both.

What the numbers mean:

- **Lighthouse "Mobile" simulates a mid-range phone**: about a **4× slower processor** and a slow 4G connection. Desktop uses neither, which is why the same pages pass there.
- **FCP / LCP are fine everywhere** (first text and the main content appear in about 1.5–2 s). The pages *arrive* quickly.
- **Total Blocking Time (TBT) is the main problem on every page**: 0.9–2 s during which a phone's processor is busy running JavaScript and the page can't respond to a tap. It is most of the score loss.
- **Speed Index 6–7 s on app pages**: the page is visible early but keeps changing for seconds, because its content is fetched *after* the JavaScript has started (skeletons first, data later).
- **CLS 0.206 on `/settings/usage`**: things move after they appear — the charts and meters take their real size when the data arrives.

Targets for this work: **Mobile Performance ≥ 80 on marketing and sign-in, ≥ 70 on app pages** to start with (Lighthouse's own scale treats 90+ as good; a heavy app on a simulated mid-range phone rarely gets there, and real-user numbers matter more — §4), CLS < 0.1 everywhere, TBT < 600 ms.

### What already exists

- **Web app manifest** (`app/manifest.ts`, translated): name, icons (192, 512, Apple 180 from `app/icon.tsx` / `app/apple-icon.tsx`), `display: standalone`, theme and background colours. That's why Chrome on Android already offers "Install app".
- **No service worker**: nothing works offline; the `/offline` page and the offline banner (`components/offline/offline-banner.tsx`) only help while a page is already open.
- **Phone layout**: the sidebar becomes a drawer below `md`, density "compact" is desktop-only so phones keep full-size tap targets (Step 9.2), 44 px targets in the read-aloud player (Step 10.5), touch selection for annotations (`__tests__/fix-touch-annotations.test.tsx`), safe-area padding at the bottom of the app shell.
- **No `viewport` / `theme-color` settings** of our own (Next.js defaults).
- End-to-end journeys already run on a phone viewport (`mobile` project, `@mobile` tag).


### 1.1 Walkthrough on a phone (2026-12-18)

The test-mode build (`npm run e2e:build`), signed in, on an **iPhone 13 viewport (390 × 844)** in Chromium: landing, sign-up, the home composer, an answer, renaming, the drawer, the top bar menu, selecting text → Ask → the thread column, Comments & Asks, Share, the model picker, every Settings page, pricing and help. No page scrolls sideways (checked on `/`, `/pricing`, `/features`, `/help`, `/workspaces`, `/settings/profile|usage|billing`). What needs work:

| # | Where | What a phone user sees | Fix (step in §5) |
| --- | --- | --- | --- |
| W1 | Top bar → tap the workspace title (or ⋯ → Rename) | The title turns into an input about **10 characters wide** between the menu button and the icons; the text scrolls inside it, so you can't see what you type. | Rename in a dialog on phones (M2). The sidebar's Rename already opens one (`renamingWorkspace` in `app-shell.tsx`): reuse it. |
| W2 | Top bar in a workspace | The title is cut to **"Exp…"**: the language pill (🌐 EN ⌄) alone takes a quarter of the bar, next to comments, bell and ⋯. | Language moves to the account menu / Settings on phones; the title gets the room (M8). |
| W3 | Composer (home and workspace) | Takes **~30 % of the screen** in a workspace: a 3-line box, then attach · mic · "Fast & Efficient (≈ 2 credits per message)" · a second row with "Questions" · then Send alone on a third row. | One row on phones: attach, mic, a short model chip ("Fast", credits in its menu), Questions as an icon, Send; the box starts at one line and grows (M8). |
| W4 | Composer, rename input, language select | Font sizes **14 px / 14 px / 12 px**: iOS Safari zooms the page in when they get focus, and doesn't zoom back out. | Every input ≥ 16 px below `sm` (M1). |
| W5 | Answer card | A left column for the Klecx avatar takes **~18 % of the width**; the actions (Copy, Regenerate, Edit, Read aloud, ⋯, Export) wrap onto **three rows** with large gaps. | Avatar inline with the model chip; Copy · Regenerate · Read aloud + ⋯ for the rest, one row (M8). |
| W6 | Select text → toolbar | Comment / Ask float **over the next lines** of the answer. On a real phone the system's Copy/Look up menu also appears above a selection, so the two fight for the same spot. | On touch: a bar docked above the composer while text is selected (Comment · Ask · Add to queue), the Ask question in a bottom sheet (M10). |
| W7 | Share, Choose your username, upgrade and confirm dialogs | Centred modals; Share's tabs are cut ("Public Li…"), its member row cuts the username/email. The keyboard will cover the lower half of these on a phone. | Bottom sheets on phones, full width, buttons stuck to the bottom above the keyboard; Share's tabs scroll or become icons (M9). |
| W8 | Drawer → Search | Shows **"Ctrl K"**, meaningless on a phone. | Hide shortcut hints on touch devices (`(hover: none)`) (M1). |
| W9 | Settings | The page list is a sideways-scrolling row with no hint that more pages exist; Usage's "Left / Resets on" values sit in a half-width column. | On phones `/settings` is a list of pages (like a phone's own settings), each page has a back arrow; fix the key/value rows (M7). |
| W10 | First visit | The cookie notice covers **~22 %** of the landing page and of the first app screen. | A one-line bar on phones (M1). |
| W11 | Home | The onboarding checklist fills the screen below the composer. | Collapsed to one line on phones ("2 of 4 done ⌄") (M8). |
| W12 | `<head>` | Only `width=device-width, initial-scale=1`: no `theme-color`, no `viewport-fit=cover`, no `interactive-widget`, no Apple web-app tags. | M1. |
| W13 | Comments & Asks panel, thread column | Work: full screen with a close / back arrow, and the browser's Back closes a thread column (the column is in the URL). Keep; check dialogs and the drawer too (M9). | — |

---

## 2. Performance fixes (mobile)

In order of expected effect. Measure before and after each with `npm run analyze` (bundle) and Lighthouse **Mobile** (§4).

1. **Ship less JavaScript with the app shell.** Today every signed-in page loads the whole shell at once: sidebar, command palette, Share dialog (`ShareAndPeopleDialog`, ~2,000 lines), upgrade dialog, notes popover, notifications, read-aloud player, claim-username dialog, all annotation code… Load what isn't on screen when it's first needed (`next/dynamic`): dialogs, popovers, the command palette, the read-aloud player, the all-annotations drawer, the onboarding checklist. Expected: the biggest drop in TBT on `/workspaces` and Settings.
2. **Render more on the server.** Pages whose content doesn't change while you look at them (help center list, legal pages, the static parts of Settings) can be server components, sending HTML instead of JavaScript. `components/help/help-center-view.tsx` is a client component for its search box: keep only the search/filter as a small client island and render the list on the server. Same idea for the marketing header/footer and the auth pages' wrapper.
3. **Send the first data with the page** (Speed Index). App pages fetch their data after the JavaScript runs (TanStack Query). Pre-fetch the first screen's data on the server and hand it to the client (`HydrationBoundary` / initial data): workspace list, credits, the Settings page's own data. The page then shows real content at once instead of skeletons.
4. **No layout shifts** (CLS): skeletons must have the final size of what they stand for — `/settings/usage` charts and meters first; check the credits card, the onboarding checklist and the banners (claim username, payment issue, locale suggestion) that appear above content.
5. **Smaller dependencies on the critical path.** Check with the analyzer: `lucide-react` imports (only named icons, `optimizePackageImports`), zod in the browser (only the schemas forms need), date/number formatting, Sentry's browser SDK once enabled (load it after the page is interactive, sample less on mobile).
6. **Fonts:** check how many weights/subsets load (`next/font`), preload only the ones above the fold.
7. **Hydration work:** components that render twice for browser-only values (theme, time-of-day greeting, voice support) — keep them small.
8. **Third parties:** none load on marketing pages today; keep it that way (any analytics or chat widget would undo the work).

---

## 3. Mobile and PWA features


### 3.0 The owner's asks (2026-12-18)

**Rename from the top bar (W1).** Below `md` (where the drawer replaces the sidebar), tapping the workspace title or ⋯ → **Rename** opens the existing rename dialog (the one the sidebar uses) instead of the inline input: the whole title visible in a full-width, 16 px field, already selected, with Save and Cancel, Enter saves. Desktop keeps the inline edit. The same dialog for projects (project page title) if it edits inline too. No new text: the dialog's strings exist.

**Installed app opens on the workspaces (skip the landing page).** The server can't tell an installed app from a browser tab by itself, and a cookie won't do it (on Android the installed app shares Chrome's cookies, so the browser would skip the landing page too). So:

1. **Manifest:** `start_url: "/workspaces?source=pwa"`, `scope: "/"` and **`id: "/"`**. The `id` must be set explicitly: today's installs got their identity from `start_url: "/"`, and changing `start_url` without `id` would make browsers treat the new manifest as a different app.
2. Opening the installed app then asks for `/workspaces`: **signed in → the workspaces**; signed out → `proxy.ts` already redirects to **sign-in** (not the landing page: someone who installed Klecx wants to sign in, not be sold it). `?source=pwa` is only a marker for analytics later; nothing depends on it.
3. **Safety net in the browser:** on `/`, when `matchMedia("(display-mode: standalone)").matches` (or iOS's `navigator.standalone`) and the signed-in hint cookie is set (`useSignedInHint()`, pre-10.6 fix PR 2), `router.replace("/workspaces")`. This covers iPhones on iOS < 16.4, which open the URL the person was on when they added Klecx to the home screen instead of `start_url`, and links inside the installed app that lead to `/` (the logo). In standalone mode, signing out goes to sign-in, not `/`.
4. A small `useDisplayMode()` hook (`standalone` | `browser`, with a server snapshot = `browser`) for this and the next items.

**Splash screen.** (Step M5, done 2026-12-18: 20 iPhone/iPad sizes in `lib/pwa/splash.ts`, drawn by `app/splash/[id]`; maskable icons from `app/maskable-icon/[size]` rather than `app/icon.tsx`, whose every size Next.js would also list as a tab icon; the manifest's `background_color` is now the dark theme's background; our logo screen is `components/pwa/app-splash.tsx`. **On a device:** check that the iPhone shows the startup image instead of white, and on Android whether the dark system splash before a light-theme app looks right.)

- **Android** draws one itself from the manifest: `background_color`, the 512 px icon and the name. Give it a **maskable** 512 px icon (today the logo is cropped into a circle) and a `background_color` that matches the app's first paint in both themes (the manifest has one colour: use the dark tile, as today, or the light background — check on a device which looks better before the shell paints).
- **iPhone** shows a white screen unless `apple-touch-startup-image` links exist **for each device size and orientation** (about 12 sizes). Generate them like `app/apple-icon.tsx` (`ImageResponse`: the mark centred on the background colour; light and dark with `media="(prefers-color-scheme: …)"`) from one route, e.g. `/splash/[size]`, and list them through Next.js metadata (`appleWebApp: { capable, title, statusBarStyle, startupImage }`).
- **While the app loads** (both): a logo screen rendered by the server in the app shell and shown **only in the installed app** (`@media (display-mode: standalone)` in CSS, so browser tabs never see it), removed when the shell has mounted and its first data has arrived, at most ~2 s, no animation under reduced motion. CSS and a class change only (the CSP allows no inline script without the nonce). The same mark as the icons (`lib/brand/mark.ts`), so the system splash and ours look like one screen.

### 3.1 Install and app feel

- **Service worker** (with a maintained library such as Serwist, or hand-written; decide in the step): cache the app shell, fonts, icons and static files; serve `/offline` when there's no network; **update flow** ("A new version of Klecx is available — Reload").
  - **Built in Step M6 (2026-12-18)** with Serwist's Turbopack integration (`@serwist/turbopack`: `app/serwist/[path]/route.ts` bundles `app/sw.ts` with esbuild during `next build` and serves it at `/serwist/sw.js`; `@serwist/window` registers it from the root layout). Rules in `lib/pwa/sw-policy.ts`: precache = `/offline` + the build's CSS; runtime caches `klecx-static` (`/_next/static/*`, cache-first, 300 entries / 30 days) and `klecx-icons`; page loads go to the network (never cached) and fall back to `/offline`, which has a **Try again** link; `/api/*`, `/s/*`, `/_next/image`, RSC payloads and other origins are never touched. **Not** Serwist's `defaultCache` (it caches pages and API answers). A new deploy waits for **Reload** (`skipWaiting: false`); open tabs check for one on focus, at most every 30 minutes. Sign-out (and a different account signing in) deletes the `klecx-*` caches (`clearAllClientCaches()`). Registered in production builds only. The worker's own response has `Content-Security-Policy: default-src 'self'` and `Cache-Control: no-cache`. Playwright blocks service workers in every journey except `e2e/22-service-worker.e2e.ts`. Push, share target and offline reading add modules under `app/sw/` (M15–M17).
  - **Privacy:** never cache API answers, workspace content, files or anything signed-in (`/api/*`, `/s/*`, documents, exports). Sign-out clears the caches. CSP: `worker-src 'self'` is already allowed (`lib/security/csp.ts`); check `connect-src` for the worker.
- **Manifest:** `id` (`/`, see §3.0), `scope`, `start_url` = `/workspaces?source=pwa` (signed-in people land in the app; signed-out ones are redirected to sign in; §3.0), **maskable icons** (Android crops icons into circles/squircles), **shortcuts** (New workspace, Settings), **screenshots** (Android shows a richer install sheet), `display_override`, `categories`.
- **Own install prompt:** catch `beforeinstallprompt` (Android/desktop Chrome) and offer "Install Klecx" at a good moment (after the first answer, never on the first visit), remembered when dismissed; **iOS** has no prompt: a short "Add to Home Screen" hint (Share → Add to Home Screen) shown once on iPhone Safari. Text in `en`, `es`, `fr`.
  - **Built in Step M6:** `lib/pwa/install-event.ts` keeps the event from the first page; `<InstallPrompt>` (app shell) shows a toast when an answer finishes, from the second browser session on (`lib/pwa/install-prompt.ts`), never in the installed app; Install / Not now / closing it → never again in this browser (`klecx-install-*` keys, listed in the Cookie Policy). iPhones and iPads (any iOS browser) get the one-time hint instead.
- **Viewport and colours:** `viewport-fit=cover` with safe-area insets on all edges (notch, home bar), `theme-color` for light and dark (`media="(prefers-color-scheme: …)"`), `interactive-widget=resizes-content` so the on-screen keyboard resizes the page instead of covering the composer, Apple status-bar style.
- **No zoom on focus (iOS):** inputs at least 16 px font on phones (iOS zooms into smaller ones).
- **Standalone mode details:** external links open in the browser; check **sign-in with Google/GitHub** and the **Creem checkout and portal** from the installed app (iOS opens them in Safari and may not come back to the app — test, and use a "Return to Klecx" page if needed); copy/share links use the **Web Share API** (`navigator.share`) when available.

### 3.2 Phone layout and gestures

- **Composer above the keyboard** (`visualViewport`), Send always reachable, attachments sheet instead of a menu on phones.
- **Navigation:** decide between the current drawer and a bottom bar (Workspaces · New · Notifications · Settings); back gesture/button closes sheets, threads and dialogs before leaving the page (history entries for open columns).
- **Threads and columns on phones:** each Ask/thread column opens as a full-screen sheet with a clear back button (today's column stack is built for wide screens).
- **Selection toolbar on touch:** position above the system selection menu, larger buttons; re-test highlights, Comment/Ask and quick fixes with fingers.
- **Read-aloud player** at the bottom on phones (thumb reach), above the safe area; lock-screen controls through the **Media Session API**.
- **Pull-to-refresh / overscroll:** `overscroll-behavior` so scrolling a column doesn't reload the page.
- **Tables and wide content** (Markdown tables, code, usage tables): horizontal scroll inside the block, never the page (the pseudo-locale journey already checks no page-level sideways scroll).
- **Long-press / context menus** where desktop uses hover (hovercards, tooltips, quick-fix previews).

### 3.3 Later in the upgrade (owner said yes, 2026-12-18; Wave 6 in §5)

- **Push notifications** (mentions, invitations, ready exports): standard Web Push from our service worker with VAPID keys (no third-party push company; the browsers' own push services deliver it), a permission asked at a useful moment (never on first visit), a per-kind setting next to the email ones in Settings → Notifications, subscriptions stored per device and removed on sign-out. iOS delivers it **only to the installed app** (16.4+). New env `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` (owner sets them in Vercel; never in git), Privacy Policy and the data export updated.
- **Share target:** "Share to Klecx" from other apps (text, links, files) opens a new workspace with the shared text in the composer and files attached (`share_target` in the manifest, a POST handled by the service worker for files). Installed app only (Android; iOS doesn't support share targets for web apps).
- **Offline reading** of recently opened workspaces: a copy of the last N workspaces' answers on the device (IndexedDB, not the service worker's HTTP cache), read-only while offline, **deleted on sign-out and when access is lost**, off for shared workspaces whose owner turns sharing off. Privacy review first (a phone that's shared or lost keeps the copy until sign-out): decide the N, whether it's opt-in (recommended) and whether to encrypt it, before building.

---

## 4. Testing

- **Lighthouse Mobile in CI** (Step M4, done 2026-12-18): `npm run lighthouse` measures the same eight pages a second time with Lighthouse's default mobile settings, after the desktop checks (`npm run lighthouse -- --phone` for the phone report alone, `--desktop` for the checks alone). **Report only:** a table in the log, `.lighthouseci/reports/phone-summary.md` (in the `lighthouse-reports` artifact) and the job summary of the `lighthouse` job in `e2e.yml`, each page marked against the targets above, but nothing fails yet (`scripts/lib/lighthouse-phone.mjs`, `PHONE_TARGETS`). Step M14 turns the targets into failures.

  **Baseline** (2026-12-18, `dev` @ 96a5ada, test build in a cloud session, median of 3):

  | Page | Performance | Accessibility | FCP | LCP | TBT | CLS | Speed Index | Targets |
  | --- | --- | --- | --- | --- | --- | --- | --- | --- |
  | `/` | 89 | 96 | 1.5 s | 1.5 s | 439 ms | 0.000 | 1.5 s | met |
  | `/pricing` | 88 | 96 | 1.5 s | 1.5 s | 444 ms | 0.000 | 1.5 s | met |
  | `/features` | 89 | 96 | 1.5 s | 1.5 s | 432 ms | 0.000 | 1.5 s | met |
  | `/help` | 92 | 100 | 1.5 s | 1.5 s | 330 ms | 0.001 | 1.5 s | met |
  | `/auth/login` | **66** | 100 | 1.4 s | **5.4 s** | 536 ms | 0.000 | 1.4 s | performance < 80 |
  | `/workspaces` | 90 | 100 | 1.2 s | 2.0 s | 365 ms | 0.001 | 1.2 s | met |
  | `/settings/profile` | 92 | 100 | 1.2 s | 1.9 s | 336 ms | 0.000 | 1.2 s | met |
  | `/settings/usage` | 80 | 100 | 1.2 s | 2.0 s | 481 ms | **0.161** | 1.2 s | CLS ≥ 0.1 |

  **Read it next to §1, not instead of it.** The test build is lighter than `dev.klecx.com` (no Sentry, fake AI and storage, the server on the same machine, an empty account), so it scores well above what the owner measured there (e.g. `/workspaces` 90 here, 64 on the preview; TBT 0.3–0.5 s here, 0.9–2 s there). What it is good for is **catching a change for the worse** from one run to the next and the problems that show even here: the sign-in page's **LCP of 5.4 s** (its largest element appears late on a phone; Step M13 should look at it) and the usage page's **layout shift** (§2.4, Step M12). Real phones: §4's real-user numbers. Shared CI machines vary by a few points: compare trends, not single runs.
- **Real devices:** an Android phone (Chrome) and an iPhone (Safari), installed and not installed: sign up, first answer, annotations by touch, read-aloud, upload from the camera roll, Plan & billing → checkout → back.
- **Real-user numbers:** lab scores vary with the machine (see `docs/performance.md`); real visitors' numbers (Vercel Speed Insights or Sentry's web vitals, Privacy Policy updated if added) show what phones actually get.
- **DevTools → Application → Manifest / Service workers:** installability, icons, offline behaviour.
- The end-to-end `mobile` project gets journeys for the new phone behaviour (keyboard + composer, sheets, back button).

---

## 5. Steps and waves

**Owner's decisions (2026-12-18):** the installed app, signed out, opens **sign-in**; the service worker uses **Serwist**; the **side drawer stays** (no bottom bar). Push notifications, share target and offline reading are in (Wave 6).

Each step = one PR in `vyraxity/klecx`, branch `fix/M<n>-<short-title>` from the latest `dev`, tests and `en`/`es`/`fr` text in the same PR, checked on the phone viewport (and the `mobile` e2e project) before the PR. The steps of one wave touch different files, so each can be built in its own thread at the same time; where two share a file the table says which merges first (the second merges `dev` in before its PR).

| Step | What | Main files | Covers |
| --- | --- | --- | --- |
| **Wave 1** | | | |
| **M1** Phone basics | `viewport` export (`viewport-fit=cover`, `interactive-widget=resizes-content`, `theme-color` light/dark), safe-area insets on all edges, inputs ≥ 16 px on phones, no shortcut hints on touch, compact cookie bar | `app/layout.tsx` (viewport), `app/globals.css`, cookie notice, sidebar `kbd` | W4, W8, W10, W12 |
| **M2** Rename in a dialog on phones | Top-bar title and ⋯ → Rename open the existing rename dialog below `md`; projects too | `components/layout/topbar.tsx`, `app-shell.tsx`, project page title | W1, §3.0 |
| **M3** Installed app start | Manifest `id`/`scope`/`start_url`, shortcuts; `useDisplayMode()`; standalone `/` → `/workspaces`; sign-out → sign-in in the app; OAuth and Creem checkout/portal checked from the installed app | `app/manifest.ts`, landing page (hero), `components/auth/Logout.tsx`, new `lib/pwa/` | §3.0, §3.1 |
| **M4** Lighthouse Mobile in CI | Mobile run next to desktop in `scripts/lighthouse.mjs` (report only), baseline numbers recorded here | `scripts/lighthouse.mjs`, `.github/workflows/e2e.yml` | §4 |
| **Wave 2** | | | |
| **M5** Splash screen | iOS startup images, the in-app logo screen (installed app only), maskable icons | new `app/splash/`, `app/icon.tsx`, `app/layout.tsx` metadata (`appleWebApp`), app shell | §3.0 |
| **M6** Service worker (Serwist) | Static/app-shell caching (no signed-in content), `/offline`, "new version — Reload", caches cleared on sign-out; Android install prompt and the iOS "Add to Home Screen" hint | `next.config.mjs`, new `app/sw.ts`, `components/pwa/`, CSP check | §3.1 |
| **M7** Settings on phones | `/settings` as a list on phones, back arrows, Usage layout | `app/(app)/settings/`, `components/settings/` | W9 |
| | *M5 and M6 both add to the app shell and M5 to the manifest's icons: M5 merges first.* | | |
| **Wave 3** | | | |
| **M8** Top bar, composer, answer card | Language off the phone top bar, one-row composer, inline avatar, one-row actions, collapsible onboarding checklist | `topbar.tsx`, composer, response card, onboarding checklist | W2, W3, W5, W11 |
| **M9** Bottom sheets and Back | Dialogs as bottom sheets on phones (Share, username, upgrade, confirmations, model picker, attachments); Back closes sheets, the drawer and columns before leaving the page | `components/ui/dialog*`, `ShareAndPeopleDialog`, drawer | W7, W13 |
| | *M8 and M9 both touch the model picker: M8 merges first.* | | |
| | *M8 done 2026-12-18: below `md` the top bar has no language select (account menu → **Language**, or Settings → Language & AI); the composer is one row (icons for attach, mic, mode and Questions, the model chip shows `Models.<key>.shortName`, credits stay in its menu and accessible name) and an empty box is one line (`adjustHeight()` ignores the placeholder, short placeholders `Home.composer*PlaceholderShort` via `useIsPhoneLayout()`); the answer card's avatar sits in its header and Edit/Export move into ⋯; the onboarding checklist is one line ("2 of 4 completed ⌄") until opened. Journey `e2e/23-phone-composer-and-answer.e2e.ts`. M9: the model picker is still the `Popover` in `composer.tsx`.* | | |
| | *M9 done 2026-12-18: every dialog and confirmation is a bottom sheet below `md` (`lib/layout/phone-sheet.ts`; the command palette sits at the top instead, `phoneLayout="top"`), above the iOS keyboard (`--keyboard-inset`, `lib/layout/keyboard-inset.ts`), footers stay at the sheet's bottom; the composer's attach menu, model picker and question queue are popover sheets (`phoneSheet`, rules in `app/globals.css`); Share's header, tabs (scroll sideways) and member rows fit a phone. Back closes dialogs, sheets (the drawer, Comments & Asks) and popover sheets on phones and touch screens (`lib/layout/back-to-close.ts`); thread columns were already in the address. **On a device:** Android's back gesture and iOS's swipe with a dialog open, and a sheet with the iOS keyboard up.* | | |
| **Wave 4** | | | |
| **M10** Touch selection | Docked Comment/Ask bar above the composer while text is selected, Ask in a bottom sheet (M9's), quick fixes and hovercards by tap | selection toolbar, `lib/annotations/` | W6, §3.2 |
| **M11** Read-aloud and keyboard | Player at the bottom on phones, Media Session controls, composer above the keyboard (`visualViewport`), `overscroll-behavior` | `read-aloud-dock.tsx`, composer position | §3.2 |
| | *Both place something just above the composer: M10 merges first.* | | |
| **Wave 5** | | | |
| **M12** Performance: app shell | Dialogs, palette, player, panels loaded on first use; first data sent with the page (`HydrationBoundary`); skeletons at their final size | app shell, `app/(app)/**/page.tsx`, query prefetch | §2.1, §2.3, §2.4 |
| **M13** Performance: marketing and help | Server components for help, legal, marketing header/footer, auth wrapper; fonts; `optimizePackageImports` | `app/(marketing)/`, `components/help/`, `next.config.mjs` | §2.2, §2.5, §2.6 |
| **M14** Phone journeys and device pass | `mobile` e2e journeys for the new behaviour (sheets, Back, keyboard, rename, installed start), Lighthouse Mobile targets turned into failures, the real-device checklist (§4) | `e2e/`, `scripts/lighthouse.mjs` | §4 |
| | *M14 runs last in the wave (it tests what M12/M13 change).* | | |
| **Wave 6** | | | |
| **M15** Push notifications | §3.3; owner sets the VAPID keys in Vercel first | service worker (push handler module), `server/notifications/`, Settings → Notifications, schema | §3.3 |
| **M16** Share target | §3.3 | `app/manifest.ts`, service worker (share module), new share-in route | §3.3 |
| **M17** Offline reading | §3.3, after the owner's privacy answers (N, opt-in, encryption) | IndexedDB store in `lib/offline/`, sign-out cleanup | §3.3 |
| | *All three add a module to the service worker: keep one file per feature (`app/sw/*.ts`) and merge in the order M15, M16, M17.* | | |
