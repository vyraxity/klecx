/** @jest-environment jsdom */
import * as React from "react";
import fs from "node:fs";
import path from "node:path";
import { act, render } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import enMessages from "@/messages/en.json";
import esMessages from "@/messages/es.json";
import frMessages from "@/messages/fr.json";
import {
  ICON_CACHE,
  OFFLINE_URL,
  RUNTIME_CACHE_PREFIX,
  STATIC_CACHE,
  SW_URL,
  isAppIcon,
  isNeverCached,
  isPageNavigation,
  isStaticAsset,
  offlinePageRevision,
} from "@/lib/pwa/sw-policy";
import {
  INSTALL_STORAGE_KEYS,
  countVisit,
  detectInstallPlatform,
  isIosDevice,
  shouldOfferInstall,
} from "@/lib/pwa/install-prompt";
import { resetInstallPromptForTesting, listenForInstallPrompt } from "@/lib/pwa/install-event";
import { clearServiceWorkerCaches } from "@/lib/pwa/caches";
import { useGenerationStore } from "@/lib/stores/generation";

const toast = jest.fn();
jest.mock("sonner", () => ({ toast: (...args: unknown[]) => toast(...args) }));

type Handler = (event?: unknown) => void;
const serwistInstances: FakeSerwist[] = [];
class FakeSerwist {
  url: string;
  options: unknown;
  handlers = new Map<string, Set<Handler>>();
  register = jest.fn(async () => undefined);
  update = jest.fn(async () => undefined);
  messageSkipWaiting = jest.fn(() => this.emit("controlling"));
  constructor(url: string, options: unknown) {
    this.url = url;
    this.options = options;
    serwistInstances.push(this);
  }
  addEventListener(type: string, fn: Handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Handler) {
    this.handlers.get(type)?.delete(fn);
  }
  emit(type: string) {
    for (const fn of this.handlers.get(type) ?? []) fn({});
  }
}
jest.mock("@serwist/window", () => ({
  Serwist: jest.fn((url: string, options: unknown) => new FakeSerwist(url, options)),
}));

// Imported after the mocks.
import { ServiceWorkerRegistration } from "@/components/pwa/service-worker-registration";
import { InstallPrompt } from "@/components/pwa/install-prompt";

const ROOT = path.join(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {node}
    </NextIntlClientProvider>
  );
}

const u = (p: string) => new URL(p, "https://klecx.test");

describe("Mobile Step M6 — what the service worker may cache", () => {
  it("caches only the build's hashed files and the app icons", () => {
    expect(isStaticAsset(u("/_next/static/chunks/app.js"), true)).toBe(true);
    expect(isStaticAsset(u("/_next/static/media/inter.woff2"), true)).toBe(true);
    expect(isStaticAsset(u("/_next/static/chunks/app.js"), false)).toBe(false);
    expect(isAppIcon(u("/icon/192"), true)).toBe(true);
    expect(isAppIcon(u("/apple-icon"), true)).toBe(true);
    expect(isAppIcon(u("/manifest.webmanifest"), true)).toBe(true);
    expect(isAppIcon(u("/icon/192"), false)).toBe(false);
  });

  it.each([
    "/api/v1/me",
    "/api/v1/workspaces/w1",
    "/api/v1/me/exports/e1/download",
    "/s/token123",
    "/_next/image?url=https%3A%2F%2Fres.cloudinary.com%2Fx.png&w=640&q=75",
    "/workspaces/w1",
    "/settings/usage",
    "/",
    "/serwist/sw.js",
  ])("never caches %s", (p) => {
    expect(isStaticAsset(u(p), true)).toBe(false);
    expect(isAppIcon(u(p), true)).toBe(false);
  });

  it("lists the paths that are never answered from a cache", () => {
    expect(isNeverCached("/api/auth/session")).toBe(true);
    expect(isNeverCached("/s/abc")).toBe(true);
    expect(isNeverCached("/_next/static/x.js")).toBe(false);
  });

  it("passes page loads to the network (offline page on failure), never API downloads", () => {
    const nav = { mode: "navigate" as RequestMode, method: "GET" };
    expect(isPageNavigation(nav, u("/workspaces/w1"), true)).toBe(true);
    expect(isPageNavigation(nav, u("/api/v1/me/exports/e1/download"), true)).toBe(false);
    expect(isPageNavigation({ ...nav, method: "POST" }, u("/workspaces"), true)).toBe(false);
    expect(isPageNavigation({ mode: "cors", method: "GET" }, u("/workspaces"), true)).toBe(false);
    expect(isPageNavigation(nav, u("/x"), false)).toBe(false);
  });

  it("gives the offline page a revision per deploy", () => {
    expect(offlinePageRevision({ VERCEL_GIT_COMMIT_SHA: "abc" })).toBe("abc");
    expect(offlinePageRevision({}, () => 42)).toBe("build-42");
  });

  it("names every runtime cache with the prefix sign-out deletes", () => {
    expect(STATIC_CACHE.startsWith(RUNTIME_CACHE_PREFIX)).toBe(true);
    expect(ICON_CACHE.startsWith(RUNTIME_CACHE_PREFIX)).toBe(true);
  });

  it("wires the worker to these rules, waits for Reload, and falls back to the offline page", () => {
    const sw = read("app/sw.ts");
    expect(sw).toContain("skipWaiting: false");
    expect(sw).toContain("isPageNavigation(");
    expect(sw).toContain("isStaticAsset(");
    expect(sw).toContain("isAppIcon(");
    expect(sw).toContain("url: OFFLINE_URL");
    // Serwist's defaultCache caches pages and /api answers: never use it.
    expect(sw).not.toContain("defaultCache");
    const route = read("app/serwist/[path]/route.ts");
    expect(route).toContain('swSrc: "app/sw.ts"');
    expect(route).toContain("PRECACHE_GLOB_PATTERNS");
    expect(SW_URL).toBe("/serwist/sw.js");
    expect(OFFLINE_URL).toBe("/offline");
  });

  it("serves the worker revalidated and limited to Klecx's own origin", () => {
    const config = read("next.config.mjs");
    expect(config).toMatch(/source: "\/serwist\/:path\*"[\s\S]*?Cache-Control[\s\S]*?no-cache[\s\S]*?default-src 'self'/);
  });
});

describe("Mobile Step M6 — sign-out clears the runtime caches", () => {
  it("deletes klecx-* caches and keeps the precache", async () => {
    const deleted: string[] = [];
    Object.defineProperty(window, "caches", {
      configurable: true,
      value: {
        keys: async () => ["klecx-static", "klecx-icons", "serwist-precache-v2-https://klecx.test/"],
        delete: async (name: string) => {
          deleted.push(name);
          return true;
        },
      },
    });
    await expect(clearServiceWorkerCaches()).resolves.toBe(2);
    expect(deleted).toEqual(["klecx-static", "klecx-icons"]);
  });

  it("is part of clearAllClientCaches()", () => {
    expect(read("components/providers/query-provider.tsx")).toContain("void clearServiceWorkerCaches()");
  });
});

describe("Mobile Step M6 — registration and the new-version prompt", () => {
  const originalEnv = process.env.NODE_ENV;
  beforeEach(() => {
    toast.mockClear();
    serwistInstances.length = 0;
    Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: {} });
  });
  afterEach(() => {
    (process.env as Record<string, string>).NODE_ENV = originalEnv!;
  });

  it("doesn't register outside production builds", () => {
    render(withIntl(<ServiceWorkerRegistration />));
    expect(serwistInstances).toHaveLength(0);
  });

  it("registers the worker and offers Reload when a new version waits", async () => {
    (process.env as Record<string, string>).NODE_ENV = "production";
    const reload = jest.fn();
    Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, reload } });
    render(withIntl(<ServiceWorkerRegistration />));
    expect(serwistInstances).toHaveLength(1);
    const sw = serwistInstances[0]!;
    expect(sw.url).toBe("/serwist/sw.js");
    expect(sw.options).toEqual({ scope: "/", type: "classic" });
    expect(sw.register).toHaveBeenCalled();

    act(() => sw.emit("waiting"));
    expect(toast).toHaveBeenCalledWith(
      "A new version of Klecx is available.",
      expect.objectContaining({ duration: Infinity, action: expect.objectContaining({ label: "Reload" }) }),
    );
    const options = toast.mock.calls[0]![1] as { action: { onClick: () => void } };
    act(() => options.action.onClick());
    expect(sw.messageSkipWaiting).toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("Mobile Step M6 — when to offer installing", () => {
  it("never on the first visit, in the installed app, once done, or without a way to install", () => {
    const base = { platform: "prompt" as const, installed: false, visits: 2, done: false };
    expect(shouldOfferInstall(base)).toBe(true);
    expect(shouldOfferInstall({ ...base, visits: 1 })).toBe(false);
    expect(shouldOfferInstall({ ...base, installed: true })).toBe(false);
    expect(shouldOfferInstall({ ...base, done: true })).toBe(false);
    expect(shouldOfferInstall({ ...base, platform: "none" })).toBe(false);
    expect(shouldOfferInstall({ ...base, platform: "ios" })).toBe(true);
  });

  it("knows iPhones and iPads (which report a Mac with touch)", () => {
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1";
    const ipad = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.2 Safari/605.1.15";
    expect(isIosDevice(iphone, 5)).toBe(true);
    expect(isIosDevice(ipad, 5)).toBe(true);
    expect(isIosDevice(ipad, 0)).toBe(false);
    expect(detectInstallPlatform({ userAgent: ipad, maxTouchPoints: 0, hasDeferredPrompt: true })).toBe("prompt");
    expect(detectInstallPlatform({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0", maxTouchPoints: 0, hasDeferredPrompt: false })).toBe("none");
  });

  it("counts a visit once per browser session", () => {
    const store = () => {
      const m = new Map<string, string>();
      return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    };
    const local = store();
    const s1 = store();
    expect(countVisit(local, s1)).toBe(1);
    expect(countVisit(local, s1)).toBe(1);
    expect(countVisit(local, store())).toBe(2);
    expect(local.getItem(INSTALL_STORAGE_KEYS.visits)).toBe("2");
  });
});

describe("Mobile Step M6 — the install offer after an answer", () => {
  function finishAnswer() {
    act(() => {
      useGenerationStore.getState().startStream("w1", { prompt: "hi" });
    });
    act(() => {
      useGenerationStore.getState().completeStream("w1", "answer");
    });
  }

  beforeEach(() => {
    toast.mockClear();
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetInstallPromptForTesting();
    useGenerationStore.getState().clearAllStreams();
    window.matchMedia = ((query: string) => ({
      media: query,
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });

  function firePrompt() {
    const event = new Event("beforeinstallprompt") as Event & {
      prompt: jest.Mock;
      userChoice: Promise<{ outcome: string }>;
    };
    event.prompt = jest.fn(async () => undefined);
    event.userChoice = Promise.resolve({ outcome: "accepted" });
    act(() => {
      window.dispatchEvent(event);
    });
    return event;
  }

  it("stays quiet on the first visit", () => {
    listenForInstallPrompt();
    render(withIntl(<InstallPrompt />));
    firePrompt();
    finishAnswer();
    expect(toast).not.toHaveBeenCalled();
  });

  it("offers Install after an answer on a later visit and opens the browser's dialog", () => {
    window.localStorage.setItem(INSTALL_STORAGE_KEYS.visits, "1");
    listenForInstallPrompt();
    render(withIntl(<InstallPrompt />));
    const event = firePrompt();
    finishAnswer();
    expect(toast).toHaveBeenCalledWith("Install Klecx", expect.objectContaining({ cancel: expect.objectContaining({ label: "Not now" }) }));
    const options = toast.mock.calls[0]![1] as { action: { label: string; onClick: () => void } };
    expect(options.action.label).toBe("Install");
    act(() => options.action.onClick());
    expect(event.prompt).toHaveBeenCalled();
    expect(window.localStorage.getItem(INSTALL_STORAGE_KEYS.done)).toBe("1");
  });

  it("remembers Not now", () => {
    window.localStorage.setItem(INSTALL_STORAGE_KEYS.visits, "3");
    listenForInstallPrompt();
    render(withIntl(<InstallPrompt />));
    firePrompt();
    finishAnswer();
    const options = toast.mock.calls[0]![1] as { cancel: { onClick: () => void } };
    act(() => options.cancel.onClick());
    toast.mockClear();
    finishAnswer();
    expect(toast).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(INSTALL_STORAGE_KEYS.done)).toBe("1");
  });
});

describe("Mobile Step M6 — text in every language", () => {
  const keys = ["updateReady", "reload", "installTitle", "installBody", "install", "notNow", "iosTitle", "iosBody", "gotIt"];
  it.each([
    ["en", enMessages],
    ["es", esMessages],
    ["fr", frMessages],
  ])("%s has the Pwa texts and the offline page's Try again", (_, messages) => {
    const m = messages as unknown as { Pwa: Record<string, string>; Errors: { offline: Record<string, string> } };
    for (const key of keys) expect(m.Pwa[key]).toBeTruthy();
    expect(m.Errors.offline.tryAgain).toBeTruthy();
  });
});
