/** @jest-environment jsdom */
import * as React from "react";
import fs from "node:fs";
import path from "node:path";
import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import manifest from "@/app/manifest";
import { MASKABLE_ICON, APP_ICON, BRAND } from "@/lib/brand/mark";
import { THEME_COLORS } from "@/lib/theme";
import {
  MASKABLE_ICON_SIZES,
  SPLASH_DEVICES,
  SPLASH_MARK_CSS_PX,
  SPLASH_MAX_MS,
  allSplashImages,
  parseSplashImageId,
  splashMarkPixels,
  startupImages,
} from "@/lib/pwa/splash";
import { isMetadataImageRoute } from "@/utils/routes";
import { AppSplash, resetAppSplashForTesting } from "@/components/pwa/app-splash";

jest.mock("server-only", () => ({}));
jest.mock("next-intl/server", () =>
  jest.requireActual("../test-utils/next-intl").serverIntlMock(() => "en")
);

const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

describe("Mobile Step M5 — splash screen", () => {
  describe("iOS startup images", () => {
    it("lists one image per device, orientation and colour scheme", () => {
      const links = startupImages();
      expect(links).toHaveLength(SPLASH_DEVICES.length * 2 * 2);
      expect(new Set(links.map((l) => l.media)).size).toBe(links.length);
      expect(links).toContainEqual({
        url: "/splash/1179x2556-dark",
        media:
          "screen and (device-width: 393px) and (device-height: 852px) and (-webkit-device-pixel-ratio: 3) and (orientation: portrait) and (prefers-color-scheme: dark)",
      });
      expect(links).toContainEqual({
        url: "/splash/2556x1179-light",
        media:
          "screen and (device-width: 393px) and (device-height: 852px) and (-webkit-device-pixel-ratio: 3) and (orientation: landscape) and (prefers-color-scheme: light)",
      });
      for (const link of links) {
        expect(parseSplashImageId(link.url.replace("/splash/", ""))).not.toBeNull();
      }
    });

    it("draws only the listed sizes", () => {
      expect(parseSplashImageId("1179x2556-light")).toEqual({
        width: 1179,
        height: 2556,
        scheme: "light",
      });
      for (const id of ["1179x2556", "1179x2556-blue", "100x100-dark", "9999x9999-dark", "../x"]) {
        expect(parseSplashImageId(id)).toBeNull();
      }
      expect(allSplashImages().every((i) => Math.max(i.width, i.height) <= 2868)).toBe(true);
    });

    it("draws the mark at the logo screen's size, at the device's pixel ratio", () => {
      expect(splashMarkPixels({ width: 1179, height: 2556, scheme: "dark" })).toBe(
        SPLASH_MARK_CSS_PX * 3
      );
      expect(splashMarkPixels({ width: 2732, height: 2048, scheme: "light" })).toBe(
        SPLASH_MARK_CSS_PX * 2
      );
    });

    it("the image route uses the theme backgrounds and accents", () => {
      const route = read("app/splash/[id]/route.tsx");
      expect(route).toContain("THEME_COLORS[image.scheme]");
      expect(route).toContain("BRAND.accentDark");
      expect(route).toContain("BRAND.accentLight");
    });

    it("the root layout lists them and opens like an app on iOS", () => {
      const layout = read("app/layout.tsx");
      expect(layout).toMatch(/appleWebApp:\s*{[\s\S]*capable: true[\s\S]*startupImage: startupImages\(\)/);
      expect(layout).toContain('"apple-mobile-web-app-capable": "yes"');
    });
  });

  describe("maskable icons", () => {
    it("are in the manifest next to the usual ones", async () => {
      const m = await manifest();
      const maskable = (m.icons ?? []).filter((i) => i.purpose === "maskable");
      expect(maskable.map((i) => [i.src, i.sizes])).toEqual(
        MASKABLE_ICON_SIZES.map((px) => [`/maskable-icon/${px}`, `${px}x${px}`])
      );
      expect((m.icons ?? []).filter((i) => !i.purpose).map((i) => i.src)).toEqual([
        "/icon/192",
        "/icon/512",
        "/apple-icon",
      ]);
    });

    it("fill the whole image and keep the mark in the 80 % safe circle", () => {
      expect(MASKABLE_ICON.radius).toBe(0);
      expect(MASKABLE_ICON.background).toBe(APP_ICON.background);
      // The mark (stroke included) reaches from 2.25 to 97.75 of 100.
      const halfSide = 47.75 * (1 - 2 * (MASKABLE_ICON.padding ?? 0));
      expect(halfSide * Math.SQRT2).toBeLessThan(40);
    });

    it("Android's start-up splash is the dark theme's background", async () => {
      const m = await manifest();
      expect(m.background_color).toBe(THEME_COLORS.dark);
    });

    it("the icon and splash routes are public (fetched while adding to the Home Screen)", () => {
      for (const p of ["/maskable-icon/192", "/maskable-icon/512", "/splash/1179x2556-dark"]) {
        expect(isMetadataImageRoute(p)).toBe(true);
      }
      expect(isMetadataImageRoute("/splashes")).toBe(false);
    });
  });

  describe("logo screen in the installed app", () => {
    let frames: FrameRequestCallback[];

    beforeEach(() => {
      jest.useFakeTimers();
      resetAppSplashForTesting();
      frames = [];
      jest
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((cb) => (frames.push(cb), frames.length));
      jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    const runFrames = () =>
      act(() => {
        for (let i = 0; i < 2; i++) {
          const pending = frames;
          frames = [];
          pending.forEach((cb) => cb(0));
        }
      });

    function renderSplash(client = new QueryClient()) {
      return {
        client,
        ...render(
          <QueryClientProvider client={client}>
            <AppSplash />
          </QueryClientProvider>
        ),
      };
    }

    const state = () => screen.getByTestId("app-splash").getAttribute("data-state");

    it("is decorative and shows the mark at the startup images' size", () => {
      renderSplash();
      const splash = screen.getByTestId("app-splash");
      expect(splash).toHaveAttribute("aria-hidden", "true");
      expect(splash.querySelector("svg")).toHaveAttribute("width", String(SPLASH_MARK_CSS_PX));
      expect(state()).toBe("visible");
    });

    it("hides two frames after mount when nothing is loading", () => {
      renderSplash();
      expect(state()).toBe("visible");
      runFrames();
      expect(state()).toBe("hidden");
    });

    it("waits for the first data, then hides", async () => {
      const client = new QueryClient();
      let resolve!: (v: number) => void;
      void client.fetchQuery({ queryKey: ["first"], queryFn: () => new Promise<number>((r) => (resolve = r)) });
      renderSplash(client);
      runFrames();
      expect(state()).toBe("visible");
      await act(async () => {
        resolve(1);
      });
      expect(state()).toBe("hidden");
    });

    it(`hides after ${SPLASH_MAX_MS} ms at most`, () => {
      const client = new QueryClient();
      void client.fetchQuery({ queryKey: ["slow"], queryFn: () => new Promise(() => {}) });
      renderSplash(client);
      runFrames();
      act(() => jest.advanceTimersByTime(SPLASH_MAX_MS - 1));
      expect(state()).toBe("visible");
      act(() => jest.advanceTimersByTime(1));
      expect(state()).toBe("hidden");
    });

    it("isn't shown again in the same document (moving back into the app)", () => {
      const first = renderSplash();
      runFrames();
      first.unmount();
      renderSplash();
      expect(state()).toBe("hidden");
    });

    it("is shown only in the installed app, and hides by itself without script", () => {
      const css = read("app/globals.css");
      expect(css).toMatch(/\.app-splash \{\s*display: none;/);
      expect(css).toContain(
        "@media (display-mode: standalone), (display-mode: fullscreen), (display-mode: minimal-ui)"
      );
      expect(css).toMatch(/animation: app-splash-timeout [^;]* 2s forwards/);
      expect(SPLASH_MAX_MS).toBe(2000);
    });

    it("is rendered with the app shell", () => {
      expect(read("app/(app)/layout.tsx")).toContain("<AppSplash />");
    });

    it("uses the brand accents the startup images use", () => {
      // --accent in globals.css equals BRAND (fix-F5-10-brand-mark test).
      expect(read("app/globals.css")).toMatch(/\.app-splash \{[^}]*color: var\(--accent\)/);
      expect(BRAND.accentLight).toBeDefined();
    });
  });
});
