/**
 * @jest-environment jsdom
 */

/**
 * MOBILE_UPGRADE.md M8: on phones (below `md`) the top bar leaves the language
 * to the account menu, the composer is one row with a short model name and a
 * one-line box, the answer card's avatar sits in its header with Edit and
 * Export in ⋯, and the onboarding checklist is one line until opened. Most of
 * it is CSS (`max-md:` / `md:`), checked on a phone viewport by
 * `e2e/23-phone-composer-and-answer.e2e.ts`; this file covers the logic.
 */
import React from "react";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import en from "@/messages/en.json";
import es from "@/messages/es.json";
import fr from "@/messages/fr.json";
import { getClientModels } from "@/lib/ai/model-catalog";
import { PHONE_LAYOUT_QUERY, useIsPhoneLayout } from "@/lib/layout/phone-layout";
import { OnboardingChecklist } from "@/components/home/onboarding-checklist";

jest.mock("next-intl", () => jest.requireActual("../test-utils/next-intl").nextIntlMock);

type Listener = () => void;
let listeners: Listener[] = [];
let phone = false;

function installMatchMedia() {
  window.matchMedia = jest.fn((query: string) => ({
    get matches() {
      return phone && query === PHONE_LAYOUT_QUERY;
    },
    media: query,
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: (_: string, l: Listener) => {
      listeners = listeners.filter((x) => x !== l);
    },
  })) as unknown as typeof window.matchMedia;
}

function translatorFor(messages: typeof en) {
  return (key: string) => {
    let cur: unknown = messages.Models;
    for (const part of key.split(".")) cur = (cur as Record<string, unknown>)?.[part];
    return typeof cur === "string" ? cur : `Models.${key}`;
  };
}

describe("Mobile M8 — top bar, composer, answer card on phones", () => {
  beforeEach(() => {
    listeners = [];
    phone = false;
    installMatchMedia();
  });

  test("every model has a short name for the phone chip, in every language", () => {
    for (const messages of [en, es, fr]) {
      for (const kind of ["TEXT", "IMAGE"] as const) {
        for (const m of getClientModels(translatorFor(messages as typeof en), kind)) {
          expect(m.shortName).not.toMatch(/^Models\./);
          expect(m.shortName.length).toBeLessThanOrEqual(10);
          expect(m.shortName.length).toBeLessThan(m.name.length + 1);
        }
      }
    }
  });

  test("short composer placeholders exist in every language and are shorter", () => {
    for (const messages of [en, es, fr]) {
      const home = messages.Home as unknown as Record<string, string>;
      expect(home.composerPlaceholderShort!.length).toBeLessThan(home.composerPlaceholder!.length);
      expect(home.composerImagePlaceholderShort!.length).toBeLessThan(
        home.composerImagePlaceholder!.length
      );
    }
  });

  test("useIsPhoneLayout follows the media query, including later changes", () => {
    phone = true;
    const { result } = renderHook(() => useIsPhoneLayout());
    expect(result.current).toBe(true);
    phone = false;
    act(() => listeners.forEach((l) => l()));
    expect(result.current).toBe(false);
  });

  test("the onboarding checklist is one line on phones until opened", () => {
    render(
      <OnboardingChecklist
        onboarding={{
          emailVerified: true,
          usernameChosen: true,
          hasWorkspace: false,
          hasProject: false,
          dismissed: false,
        }}
        onTryTemplate={() => undefined}
        onRequestNewProject={() => undefined}
      />
    );
    const toggle = screen.getByTestId("onboarding-toggle");
    const details = screen.getByTestId("onboarding-details");
    expect(toggle).toHaveTextContent("2 of 4 completed");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", details.id);
    // Hidden below md only: wide screens always show the steps.
    expect(details).toHaveClass("max-md:hidden");
    expect(toggle).toHaveClass("md:hidden");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(details).not.toHaveClass("max-md:hidden");
    expect(screen.getByText("Personalize your profile name")).toBeInTheDocument();
  });
});
