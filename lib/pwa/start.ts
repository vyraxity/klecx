/**
 * Mobile Step M3: where the installed app starts.
 *
 * `start_url` points at the workspaces: signed in, that is the app; signed
 * out, `proxy.ts` sends the request to sign-in (owner's choice, 2026-12-18:
 * someone who installed Klecx wants to sign in, not see the landing page).
 * `?source=pwa` only marks the visit for analytics later; nothing reads it.
 *
 * `id` must stay "/": installs made before this step took their identity
 * from the old `start_url: "/"`, and a manifest without the same `id` would
 * be a different app to the browser.
 */
export const INSTALLED_APP_ID = "/";
export const INSTALLED_APP_SCOPE = "/";
export const INSTALLED_APP_START_URL = "/workspaces?source=pwa";
