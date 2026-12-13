import { expect, test } from "@playwright/test";
import { fillNewRevshareDeal, mockOffersApi, saveNewDeal } from "./offers-helpers";

test("creating a brand deal stays on the table and does not open the edit popup", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await mockOffersApi(page);
  await page.goto("/app/offers");
  await expect(page.getByRole("heading", { name: "Offers", exact: true })).toBeVisible();
  await fillNewRevshareDeal(page, "Betsson", "35", "2026-12-01");
  await saveNewDeal(page);

  await expect(page.getByText("Saved Betsson.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Betsson" })).toBeVisible();
  await expect(page.locator(".offer-index-table")).toContainText("Revenue Share (RS %)");
  await expect(page.locator(".offer-index-table")).toContainText("35% RS");
  await expect(page.locator(".offer-index-table")).toContainText("from 2026-12-01");
  await expect(page.locator("dialog.offer-drawer")).not.toBeVisible();
  await expect(page.getByRole("heading", { name: "Change deal" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Save new terms" })).toHaveCount(0);

  await page.getByRole("button", { name: "Betsson" }).click();
  await expect(page.locator("dialog.offer-drawer")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Current deal" })).toBeVisible();
  await expect(page.getByText("Saved. These terms are in effect for every offer of this brand.")).toBeVisible();
  await expect(page.getByText("35% RS from 2026-12-01")).toBeVisible();
  await expect(page.getByRole("button", { name: "Save new terms" })).toHaveCount(0);
  await expect(page.getByText("Optional. Current terms stay until you save new ones.")).toBeVisible();

  await page.getByRole("button", { name: "Change deal" }).click();
  await expect(page.getByRole("button", { name: "Save new terms" })).toBeVisible();
  expect(errors).toEqual([]);
});
