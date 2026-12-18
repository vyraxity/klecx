import { expect, test, newUser } from "./helpers";

/**
 * Mobile step M7: on a phone `/settings` is a list of the pages, each page
 * links back to it, and Usage's details span the card. A wide screen still
 * opens Profile with the side nav.
 */
test("Settings on a phone: list of pages, back link, Usage details @mobile", async ({ browser }) => {
  test.setTimeout(90_000);
  const { page } = await newUser(browser, "settingsphone");
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto("/settings");
  const list = page.getByTestId("settings-phone-list");
  await expect(list).toBeVisible();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(list.getByRole("link")).toHaveCount(12);
  // No sideways-scrolling tab row any more.
  await expect(page.getByTestId("settings-nav")).toBeHidden();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await list.getByRole("link", { name: "Usage" }).click();
  await page.waitForURL(/\/settings\/usage$/);
  const details = page.getByTestId("usage-allowance-details");
  await expect(details).toBeVisible();
  const card = (await page.getByTestId("usage-allowance").boundingBox())!;
  const box = (await details.boundingBox())!;
  // Spans the card (minus its padding), not a half-width column.
  expect(box.width).toBeGreaterThan(card.width * 0.8);

  await page.getByRole("link", { name: "All settings" }).click();
  await page.waitForURL(/\/settings$/);
  await expect(list).toBeVisible();

  // A wide screen: /settings opens Profile, the side nav is there, no back link.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForURL(/\/settings\/profile$/);
  await expect(page.getByTestId("settings-nav")).toBeVisible();
  await expect(page.getByTestId("settings-list-link")).toBeHidden();
});
