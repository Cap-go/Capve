import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fillNewRevshareDeal, mockOffersApi, saveNewDeal } from "./offers-helpers";

const dir = process.env.OFFERS_SCREENSHOT_DIR;
const prefix = process.env.OFFERS_SCREENSHOT_PREFIX ?? "shot";

test.skip(!dir, "Set OFFERS_SCREENSHOT_DIR to capture Offers before/after screenshots");

const viewports = [
  { name: "1280", width: 1280, height: 800 },
  { name: "820", width: 820, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

test("capture Offers create + edit states", async ({ page }) => {
  test.setTimeout(60_000);
  await mkdir(dir!, { recursive: true });
  await mockOffersApi(page);
  await page.goto("/app/offers");
  await expect(page.getByRole("heading", { name: "Offers", exact: true })).toBeVisible();
  await fillNewRevshareDeal(page, "Betsson", "35", "2026-12-01");
  await saveNewDeal(page);
  await expect(page.getByRole("button", { name: "Betsson" })).toBeVisible();

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(dir!, `${prefix}-create-${viewport.name}.png`),
      fullPage: true,
    });
  }

  const dialog = page.locator("dialog.offer-drawer");
  if (!(await dialog.isVisible())) {
    await page.getByRole("button", { name: "Betsson" }).click();
  }
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("heading", { name: "Betsson", exact: true })).toBeVisible();

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(dir!, `${prefix}-edit-${viewport.name}.png`),
      fullPage: true,
    });
  }
});
