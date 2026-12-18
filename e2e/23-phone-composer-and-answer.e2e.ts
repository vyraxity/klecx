import { expect, test, newUser, composer, ask } from "./helpers";
import type { Locator, Page } from "@playwright/test";

/**
 * Mobile step M8 on an iPhone-sized viewport: the onboarding checklist is one
 * line until opened, the composer is one row with a one-line box, the answer
 * card has no avatar column and one row of actions (Edit and Export in ⋯), and
 * the top bar leaves the language to the account menu.
 */

const SHOTS = process.env.M8_SCREENSHOTS;

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** Every visible child sits on the same row (same vertical centre ± 4 px). */
async function oneRow(row: Locator): Promise<number> {
  const centres = await row.evaluate((el) =>
    Array.from(el.querySelectorAll(":scope > *, :scope > * > *"))
      .filter((c) => {
        const r = c.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(c).position !== "absolute";
      })
      .map((c) => {
        const r = c.getBoundingClientRect();
        return r.top + r.height / 2;
      })
  );
  return Math.max(...centres) - Math.min(...centres);
}

test("Phone: checklist, one-row composer, answer card, language in the account menu @mobile", async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await newUser(browser, "phonecomposer");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/workspaces");

  // Onboarding checklist: one line, opens on tap.
  const toggle = page.getByTestId("onboarding-toggle");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("onboarding-details")).toBeHidden();
  await shot(page, "home-phone");
  await toggle.click();
  await expect(page.getByTestId("onboarding-details")).toBeVisible();
  await toggle.click();

  // Composer: one-line box, one row of controls, short model name.
  const box = composer(page);
  expect((await box.boundingBox())!.height).toBeLessThanOrEqual(52);
  expect(await oneRow(page.getByTestId("composer-controls"))).toBeLessThanOrEqual(4);
  await expect(page.getByTestId("composer-model-short")).toBeVisible();
  await expect(page.getByTestId("composer-model-trigger")).toHaveAccessibleName(/Fast & Efficient/);

  // The top bar has no language select on phones.
  await expect(page.getByTestId("topbar").getByRole("combobox", { name: "Select language" })).toBeHidden();

  // An answer: avatar inline, actions on one row, Edit/Export in ⋯.
  await ask(page, "Explain photosynthesis briefly");
  await page.waitForURL(/\/workspaces\/[^/?]+/);
  const card = page.locator('[id^="response-"]').last();
  await expect(card.getByTestId("response-inline-avatar")).toBeVisible();
  const actions = card.getByTestId("response-actions");
  // One row of 44 px phone tap targets (plus the divider's padding).
  expect((await actions.boundingBox())!.height).toBeLessThanOrEqual(60);
  expect(await oneRow(actions)).toBeLessThanOrEqual(4);
  await expect(actions.getByRole("button", { name: "Edit" })).toBeHidden();
  await expect(box).toBeVisible();
  expect((await box.boundingBox())!.height).toBeLessThanOrEqual(52);
  expect(await oneRow(page.getByTestId("composer-controls"))).toBeLessThanOrEqual(4);
  await shot(page, "workspace-phone");
  await actions.getByRole("button", { name: "More options" }).click();
  await expect(page.getByTestId("menu-edit-response")).toBeVisible();
  await expect(page.getByTestId("menu-export-response")).toBeVisible();
  await shot(page, "answer-menu-phone");
  await page.keyboard.press("Escape");

  // No sideways scrolling.
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  // Language from the account menu in the drawer.
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("dialog").getByRole("button").filter({ hasText: "Phonecomposer Tester" }).click();
  await page.getByTestId("account-menu-language").click();
  await shot(page, "account-language-phone");
  await page.getByRole("menuitemradio", { name: "Español" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "es", { timeout: 15_000 });
});
