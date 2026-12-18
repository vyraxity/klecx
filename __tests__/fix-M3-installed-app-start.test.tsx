/** @jest-environment jsdom */
import * as React from "react";
import fs from "node:fs";
import path from "node:path";
import { act, render } from "@testing-library/react";
import manifest from "@/app/manifest";
import enMessages from "@/messages/en.json";
import esMessages from "@/messages/es.json";
import frMessages from "@/messages/fr.json";
import { readDisplayMode, isInstalledApp, useDisplayMode } from "@/lib/pwa/display-mode";
import { INSTALLED_APP_START_URL } from "@/lib/pwa/start";
import { InstalledAppStart } from "@/components/pwa/installed-app-start";

let requestLocale = "en";
jest.mock("server-only", () => ({}));
jest.mock("next-intl/server", () =>
  jest.requireActual("../test-utils/next-intl").serverIntlMock(() => requestLocale)
);

const replace = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push: jest.fn(), refresh: jest.fn() }),
}));

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();
let matching = new Set<string>();

function installMatchMedia() {
  window.matchMedia = ((query: string) => ({
    media: query,
    get matches() {
      return matching.has(query);
    },
    addEventListener: (_: string, fn: Listener) => {
      if (!listeners.has(query)) listeners.set(query, new Set());
      listeners.get(query)!.add(fn);
    },
    removeEventListener: (_: string, fn: Listener) => listeners.get(query)?.delete(fn),
  })) as unknown as typeof window.matchMedia;
}

function setMode(queries: string[]) {
  matching = new Set(queries);
  for (const set of listeners.values()) for (const fn of set) fn();
}

beforeEach(() => {
  requestLocale = "en";
  replace.mockReset();
  listeners.clear();
  matching = new Set();
  installMatchMedia();
  delete (window.navigator as Navigator & { standalone?: boolean }).standalone;
});

describe("Mobile Step M3 — installed app start", () => {
  describe("manifest", () => {
    it("keeps the app's identity and opens on the workspaces", async () => {
      const m = await manifest();
      // Installs made with `start_url: "/"` keep the same identity.
      expect(m.id).toBe("/");
      expect(m.scope).toBe("/");
      expect(m.start_url).toBe("/workspaces?source=pwa");
      expect(m.start_url).toBe(INSTALLED_APP_START_URL);
      expect(m.display).toBe("standalone");
    });

    it.each([
      ["en", enMessages],
      ["es", esMessages],
      ["fr", frMessages],
    ])("offers New workspace and Settings shortcuts in %s", async (locale, messages) => {
      requestLocale = locale;
      const m = await manifest();
      expect(m.shortcuts?.map((s) => [s.name, s.url])).toEqual([
        [messages.Chat.newChat, "/workspaces?source=pwa-shortcut"],
        [messages.Chat.settings, "/settings?source=pwa-shortcut"],
      ]);
      for (const s of m.shortcuts ?? []) {
        expect(s.icons?.[0]?.src).toBe("/icon/192");
      }
    });
  });

  describe("display mode", () => {
    it("is 'browser' in a tab", () => {
      expect(readDisplayMode()).toBe("browser");
      expect(isInstalledApp()).toBe(false);
    });

    it.each(["(display-mode: standalone)", "(display-mode: fullscreen)", "(display-mode: minimal-ui)"])(
      "is 'standalone' with %s",
      (query) => {
        setMode([query]);
        expect(readDisplayMode()).toBe("standalone");
      }
    );

    it("is 'standalone' with iOS Safari's navigator.standalone", () => {
      Object.defineProperty(window.navigator, "standalone", { value: true, configurable: true });
      expect(isInstalledApp()).toBe(true);
    });

    it("is 'browser' when matchMedia is missing", () => {
      // @ts-expect-error old browsers
      delete window.matchMedia;
      expect(readDisplayMode()).toBe("browser");
    });

    it("useDisplayMode() follows a change of display mode", () => {
      let seen = "";
      function Probe() {
        seen = useDisplayMode();
        return null;
      }
      render(<Probe />);
      expect(seen).toBe("browser");
      act(() => setMode(["(display-mode: standalone)"]));
      expect(seen).toBe("standalone");
    });
  });

  describe("landing page in the installed app", () => {
    it("goes to the workspaces (the proxy sends signed-out people to sign-in)", () => {
      setMode(["(display-mode: standalone)"]);
      render(<InstalledAppStart />);
      expect(replace).toHaveBeenCalledWith("/workspaces?source=pwa");
    });

    it("never redirects a browser tab", () => {
      render(<InstalledAppStart />);
      expect(replace).not.toHaveBeenCalled();
    });

    it("is on the landing page", () => {
      const page = fs.readFileSync(path.join(process.cwd(), "app/(marketing)/page.tsx"), "utf8");
      expect(page).toMatch(/<InstalledAppStart \/>/);
    });
  });

  it("signing out goes to sign-in, never to the landing page", () => {
    for (const file of ["components/auth/Logout.tsx", "components/layout/sidebar.tsx"]) {
      const src = fs.readFileSync(path.join(process.cwd(), file), "utf8");
      const pushes = [...src.matchAll(/signOut\([\s\S]*?router\.(?:push|replace)\("([^"]+)"\)/g)].map(
        (m) => m[1]
      );
      expect(pushes).toEqual(["/auth/login"]);
    }
  });
});
