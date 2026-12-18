/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen } from "@testing-library/react";
import { SettingsBackLink, SettingsPhoneList } from "@/components/settings/settings-phone-nav";
import { SETTINGS_GROUPS, SETTINGS_HOME, SETTINGS_PAGES } from "@/lib/settings/nav";

jest.mock("next-intl", () => jest.requireActual("../test-utils/next-intl").nextIntlMock);

let mockPathname = "/settings";
const mockReplace = jest.fn();
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ refresh: jest.fn(), push: jest.fn(), replace: mockReplace }),
}));

function setPhone(matches: boolean) {
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as unknown as typeof window.matchMedia;
}

describe("Mobile M7 — Settings on phones", () => {
  beforeEach(() => mockReplace.mockClear());

  test("the groups hold every page once, in nav order", () => {
    expect(SETTINGS_GROUPS.flatMap((g) => g.pages)).toEqual([...SETTINGS_PAGES]);
  });

  test("on a phone /settings lists every page in groups and stays there", () => {
    setPhone(true);
    render(<SettingsPhoneList />);
    const list = screen.getByTestId("settings-phone-list");
    expect(Array.from(list.querySelectorAll("a")).map((a) => a.getAttribute("href"))).toEqual(
      SETTINGS_PAGES.map((p) => `/settings/${p}`)
    );
    expect(screen.getByRole("heading", { name: "Account" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Plan & usage" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Plan & billing" })).toHaveAttribute("href", "/settings/billing");
    expect(mockReplace).not.toHaveBeenCalled();
  });

  test("on a wide screen /settings moves on to Profile", () => {
    setPhone(false);
    render(<SettingsPhoneList />);
    expect(mockReplace).toHaveBeenCalledWith(SETTINGS_HOME);
  });

  test("each page links back to the list; the list itself doesn't", () => {
    mockPathname = "/settings/usage";
    const { unmount } = render(<SettingsBackLink />);
    expect(screen.getByRole("link", { name: "All settings" })).toHaveAttribute("href", "/settings");
    unmount();
    mockPathname = "/settings";
    render(<SettingsBackLink />);
    expect(screen.queryByTestId("settings-list-link")).toBeNull();
  });
});
