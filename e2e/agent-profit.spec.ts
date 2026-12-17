import { expect, test } from "@playwright/test";

test("the profit simulation can pause, complete and replay", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const chart = page.locator(".mk-preview");
  await chart.getByRole("button", { name: "Pause" }).click();
  await expect(chart.getByText("Spend alert")).toBeVisible();
  await expect(chart.getByText("$4,700")).toBeVisible();
  await chart.getByRole("button", { name: "Resume" }).click();
  await expect(chart.getByText("AI adjusted")).toBeVisible();
  await expect(chart.getByText("$8,182")).toBeVisible();
  await chart.getByRole("button", { name: "Replay" }).click();
  await expect(chart.getByText("Spend alert")).toBeVisible();
});

test("reduced motion presents the result and allows manual steps", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const chart = page.locator(".mk-preview");
  await expect(chart.getByText("$8,182")).toBeVisible();
  await chart.getByRole("button", { name: "View steps" }).click();
  await expect(chart.getByText("Spend alert")).toBeVisible();
  await chart.getByRole("button", { name: "Next" }).click();
  await expect(chart.getByText(/With approval/)).toBeVisible();
  await chart.getByRole("button", { name: "Next" }).click();
  await expect(chart.getByText("$8,182")).toBeVisible();
});
