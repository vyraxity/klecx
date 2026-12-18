import type { Locator, Page } from "@playwright/test";
import { ask, expect, newUser, test } from "./helpers";

/**
 * Mobile step M9: on a phone, dialogs and the composer's menus are bottom
 * sheets, and Back closes them (and the drawer) before it leaves the page.
 */
const PHONE = { width: 390, height: 844 };
const WORKSPACE_OPTIONS = "Workspace options";

/** On a phone, Share is in the top bar's ⋯ menu. */
async function openShareOnPhone(page: Page): Promise<Locator> {
  const dialog = page.getByRole("dialog", { name: /^Share/ });
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      await page.keyboard.press("Escape");
      await page.getByRole("banner").getByRole("button", { name: WORKSPACE_OPTIONS }).click();
      await page.getByRole("menuitem", { name: "Share" }).click({ timeout: 3_000 });
    }
    await expect(dialog).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  return dialog;
}

async function expectBottomSheet(page: Page, sheet: Locator): Promise<void> {
  const box = (await sheet.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(Math.round(box.y + box.height)).toBeGreaterThanOrEqual(viewport.height - 2);
  expect(box.width).toBeGreaterThan(viewport.width - 2);
}

test("Bottom sheets and Back on a phone @mobile", async ({ browser }) => {
  test.setTimeout(120_000);
  const { page } = await newUser(browser, "sheetsphone");
  await page.setViewportSize(PHONE);

  await ask(page, "Write a short welcome note");
  await page.waitForURL(/\/workspaces\/[^/?]+/);
  const workspaceUrl = page.url();

  // Share is a bottom sheet; its tabs scroll instead of being cut; Back closes it.
  const share = await openShareOnPhone(page);
  await expectBottomSheet(page, share);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await page.goBack();
  await expect(share).toBeHidden();
  expect(page.url()).toBe(workspaceUrl);

  // The drawer: Back closes it, the page stays.
  await page.getByRole("button", { name: "Open navigation menu" }).click();
  const drawer = page.getByRole("dialog", { name: "Open navigation menu" });
  await expect(drawer).toBeVisible();
  await page.goBack();
  await expect(drawer).toBeHidden();
  expect(page.url()).toBe(workspaceUrl);

  // The model picker is a bottom sheet with full-height rows; Back closes it.
  await page.getByTestId("composer-model-trigger").click();
  const models = page.getByTestId("composer-model-menu");
  await expect(models).toBeVisible();
  await expectBottomSheet(page, models);
  const row = (await models.getByRole("button").first().boundingBox())!;
  expect(row.height).toBeGreaterThanOrEqual(44);
  await page.goBack();
  await expect(models).toBeHidden();
  expect(page.url()).toBe(workspaceUrl);

  // A confirmation: a bottom sheet whose footer sits below its text, not over it.
  await page.getByRole("banner").getByRole("button", { name: WORKSPACE_OPTIONS }).click();
  await page.getByRole("menuitem", { name: /Delete/ }).click();
  const confirm = page.getByRole("dialog", { name: "Delete workspace?" });
  await expect(confirm).toBeVisible();
  await expectBottomSheet(page, confirm);
  const header = (await confirm.locator('[data-slot="dialog-header"]').boundingBox())!;
  const footer = (await confirm.locator('[data-slot="dialog-footer"]').boundingBox())!;
  expect(footer.y).toBeGreaterThanOrEqual(header.y + header.height);
  await page.goBack();
  await expect(confirm).toBeHidden();
  expect(page.url()).toBe(workspaceUrl);

  // Closed with its own button, then one Back still leaves the page.
  const again = await openShareOnPhone(page);
  await again.getByRole("button", { name: "Close dialog" }).click();
  await expect(again).toBeHidden();
  await page.goBack();
  await page.waitForURL((url) => url.href !== workspaceUrl);
  expect(new URL(page.url()).pathname).toBe("/workspaces");
});
