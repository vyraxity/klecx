import type { Page } from "@playwright/test";
import { expect, newUser, test } from "./helpers";

/**
 * Journey 22 (Mobile Step M6): the service worker.
 * - It installs and controls the page; the precache holds only the offline
 *   page and CSS.
 * - Signed in, it caches no page, no API answer and nothing signed-in: only
 *   `/_next/static/*` and the app icons.
 * - Offline, a page that can't load shows the offline page at its own
 *   address, and "Try again" loads it once the network is back.
 * - Signing out deletes the runtime caches.
 */
test.use({ serviceWorkers: "allow" });

const SW_PATH = "/serwist/sw.js";

async function waitForWorker(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const reg = await navigator.serviceWorker.getRegistration("/");
          return reg?.active?.scriptURL ?? null;
        }),
      { timeout: 20_000, message: "service worker active" },
    )
    .toContain(SW_PATH);
}

async function cachedPaths(page: Page): Promise<Record<string, string[]>> {
  return page.evaluate(async () => {
    const out: Record<string, string[]> = {};
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      out[name] = (await cache.keys()).map((r) => {
        const url = new URL(r.url);
        return url.origin === location.origin ? url.pathname : url.href;
      });
    }
    return out;
  });
}

function allowed(path: string): boolean {
  return (
    path === "/offline" ||
    path.startsWith("/_next/static/") ||
    path === "/apple-icon" ||
    path === "/favicon.ico" ||
    path === "/manifest.webmanifest" ||
    path.startsWith("/icon")
  );
}

test("the service worker caches only the app's own files and serves the offline page", async ({ browser }) => {
  const user = await newUser(browser, "sw");
  const { page } = user;

  await waitForWorker(page);
  // The first load isn't controlled yet (clientsClaim takes over); reload to be sure.
  await page.goto("/workspaces");
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

  // Use the app a little: pages and API answers go through the worker.
  await page.goto("/settings/profile");
  await page.goto("/workspaces");
  await page.waitForLoadState("networkidle");

  const stored = await cachedPaths(page);
  const precache = Object.entries(stored).find(([name]) => name.includes("precache"));
  expect(precache?.[1], "offline page precached").toContain("/offline");
  const everything = Object.values(stored).flat();
  expect(everything.length).toBeGreaterThan(1);
  expect(everything.filter((p) => !allowed(p)), "nothing but build files, icons and /offline").toEqual([]);

  // Offline: the page that can't load shows the offline page, at its own address.
  await user.context.setOffline(true);
  await page.goto("/settings/usage");
  await expect(page.getByText("You are currently offline.")).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/settings/usage");

  // Back online: "Try again" loads the page it stood in for.
  await user.context.setOffline(false);
  await page.getByRole("link", { name: "Try again" }).click();
  await expect(page.getByText("You are currently offline.")).toHaveCount(0);
  await page.waitForURL(/\/settings\/usage/);

  // Signing out deletes the runtime caches (the precache stays: offline page
  // and CSS). The sign-in page then fills them again with build files, so a
  // marker entry shows the delete happened.
  await page.goto("/settings/profile");
  const MARKER = "/_next/static/e2e-sign-out-marker.js";
  await page.evaluate(async (url) => {
    await (await caches.open("klecx-static")).put(url, new Response("marker"));
  }, MARKER);
  await page.getByRole("button", { name: "Sign Out" }).click();
  await page.waitForURL(/\/auth\/login/);
  await expect.poll(async () => Object.values(await cachedPaths(page)).flat()).not.toContain(MARKER);
});
