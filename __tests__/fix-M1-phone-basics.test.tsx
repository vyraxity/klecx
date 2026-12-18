/**
 * Mobile step M1 — phone basics: the viewport (`viewport-fit=cover`,
 * `interactive-widget`, `theme-color` per scheme that follows the chosen
 * theme), safe-area insets, text fields of at least 16 px on phones, no
 * keyboard-shortcut hints on touch devices and a one-line cookie bar on phones.
 */
import React from "react";
import fs from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { CookieNotice } from "@/components/legal/cookie-notice";
import { THEME_COLORS, syncThemeColorMeta } from "@/lib/theme";
import en from "@/messages/en.json";
import es from "@/messages/es.json";
import fr from "@/messages/fr.json";

jest.mock("@/components/providers/site-config-provider", () => ({
  useSiteConfig: () => ({ appName: "Klecx" }),
}));

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), "utf8");
const globalsCss = read("app/globals.css");

/** oklch → sRGB hex (CSS Color 4), to check THEME_COLORS against `--bg`. */
function oklchToHex(L: number, C: number, h: number): string {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return (
    "#" +
    rgb
      .map((x) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055))
      .map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, "0"))
      .join("")
  );
}

describe("M1 — viewport and theme colour", () => {
  it("exports a viewport with cover, resizes-content and a theme colour per scheme", () => {
    const layout = read("app/layout.tsx");
    expect(layout).toMatch(/export const viewport: Viewport = \{/);
    expect(layout).toMatch(/viewportFit: "cover"/);
    expect(layout).toMatch(/interactiveWidget: "resizes-content"/);
    expect(layout).toMatch(/media: "\(prefers-color-scheme: light\)", color: THEME_COLORS\.light/);
    expect(layout).toMatch(/media: "\(prefers-color-scheme: dark\)", color: THEME_COLORS\.dark/);
  });

  it("uses each theme's --bg from globals.css as its theme colour", () => {
    const blocks = { light: globalsCss.split(":root")[1], dark: globalsCss.split('[data-theme="dark"]')[1] };
    for (const theme of ["light", "dark"] as const) {
      const match = blocks[theme]?.match(/--bg:\s*oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/);
      expect(match).toBeTruthy();
      const [, L, C, h] = match!;
      expect(THEME_COLORS[theme]).toBe(oklchToHex(Number(L), Number(C), Number(h)));
    }
  });

  it("points every theme-color tag at the theme shown", () => {
    document.head.innerHTML =
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f9fafb">' +
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b0d12">';
    syncThemeColorMeta("dark");
    const values = [...document.querySelectorAll('meta[name="theme-color"]')].map((m) =>
      m.getAttribute("content")
    );
    expect(values).toEqual([THEME_COLORS.dark, THEME_COLORS.dark]);
    syncThemeColorMeta("light");
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(
      THEME_COLORS.light
    );
    expect(read("components/providers/theme-provider.tsx")).toMatch(/syncThemeColorMeta\(resolvedTheme\)/);
  });
});

describe("M1 — safe areas", () => {
  it("pads the body on every edge and offers full-height utilities without the insets", () => {
    expect(globalsCss).toMatch(
      /padding: env\(safe-area-inset-top, 0px\) env\(safe-area-inset-right, 0px\)\s+env\(safe-area-inset-bottom, 0px\) env\(safe-area-inset-left, 0px\)/
    );
    expect(globalsCss).toMatch(/@utility h-dvh-safe/);
    expect(globalsCss).toMatch(/@utility min-h-dvh-safe/);
  });

  it("full-screen layouts use the safe heights", () => {
    expect(read("components/layout/app-shell.tsx")).toMatch(/grid h-dvh-safe /);
    for (const file of [
      "app/(marketing)/layout.tsx",
      "components/auth/AuthWrapper.tsx",
      "components/invite/InviteLanding.tsx",
      "app/error.tsx",
      "app/not-found.tsx",
      "app/maintenance/page.tsx",
      "app/offline/page.tsx",
      "app/s/[token]/page.tsx",
    ]) {
      const src = read(file);
      expect(src).not.toMatch(/\bmin-h-screen\b/);
      expect(src).toMatch(/min-h-dvh-safe/);
    }
  });

  it("fixed panels, banners and toasts keep clear of the insets", () => {
    expect(read("components/layout/app-shell.tsx")).toMatch(/p-0 safe-pad-t safe-pad-b safe-pad-l md:hidden/);
    expect(read("components/annotations/all-annotations-drawer.tsx")).toMatch(
      /safe-pad-t safe-pad-b safe-pad-l safe-pad-r/
    );
    expect(read("components/ui/sheet.tsx")).toMatch(/top-\[calc\(1rem\+env\(safe-area-inset-top,0px\)\)\]/);
    expect(read("components/offline/offline-banner.tsx")).toMatch(/env\(safe-area-inset-top,0px\)/);
    expect(read("components/layout/locale-suggestion-banner.tsx")).toMatch(/env\(safe-area-inset-top,0px\)/);
    const sonner = read("components/ui/sonner.tsx");
    expect(sonner).toMatch(/safe-area-inset-\$\{edge\}/);
    expect(sonner).toMatch(/mobileOffset=\{TOAST_MOBILE_OFFSET\}/);
  });
});

describe("M1 — no zoom on focus, no shortcut hints on touch", () => {
  it("text fields are at least 16 px below sm, outside Tailwind's layers", () => {
    const rule = globalsCss.slice(globalsCss.indexOf("@media (max-width: 639.98px)"));
    expect(rule).toMatch(/textarea,\s*select\s*\{\s*font-size: 16px;/);
    // Unlayered: the last @layer block closes before it.
    expect(globalsCss.lastIndexOf("@layer")).toBeLessThan(globalsCss.indexOf("@media (max-width: 639.98px)"));
  });

  it("defines a touch variant and hides every shortcut hint with it", () => {
    expect(globalsCss).toMatch(/@custom-variant touch \(@media \(hover: none\)\);/);
    const sidebar = read("components/layout/sidebar.tsx");
    expect(sidebar.match(/<kbd [^>]*>/g)?.every((tag) => tag.includes("touch:hidden"))).toBe(true);
    const toolbar = read("components/annotations/selection-toolbar.tsx");
    expect(toolbar.match(/<kbd [^>]*>/g)?.every((tag) => tag.includes("touch:hidden"))).toBe(true);
    expect(read("components/ui/command.tsx")).toMatch(/tracking-widest touch:hidden/);
  });
});

describe("M1 — compact cookie bar", () => {
  it("has a short sentence in every language with a link to the policy", () => {
    for (const m of [en, es, fr]) {
      expect(m.CookieNotice.textShort).toContain("{appName}");
      expect(m.CookieNotice.textShort).toMatch(/<link>.+<\/link>/);
      expect(m.CookieNotice.textShort.length).toBeLessThan(m.CookieNotice.text.length / 2);
    }
  });

  it("renders the short sentence (phones) next to the full text (sm and up)", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <CookieNotice />
      </NextIntlClientProvider>
    );
    const short = screen.getByTestId("cookie-notice-short");
    expect(short).toHaveTextContent("Klecx uses essential cookies only.");
    expect(short).toHaveClass("sm:hidden");
    const link = screen.getByRole("link", { name: "essential cookies" });
    expect(link).toHaveAttribute("href", "/cookies");
    // Close and the policy button are for wider screens; Accept is on every screen.
    expect(screen.getByRole("button", { name: en.CookieNotice.close })).toHaveClass("hidden", "sm:block");
    expect(screen.getByRole("link", { name: en.CookieNotice.policy })).toHaveClass("hidden");
    expect(screen.getByRole("button", { name: en.CookieNotice.accept })).not.toHaveClass("hidden");
  });
});
