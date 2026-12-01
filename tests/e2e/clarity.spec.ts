import { expect, test, type Page } from "@playwright/test";
import { expectNoHorizontalOverflow } from "./helpers";

// Shares the "targets" project's seeded server (10,000 fake transactions).

async function login(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Password").fill("password1234");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/$/);
}

test("where it's going: money flow, runway, changes and unusual charges", async ({ page }) => {
  await login(page);
  for (const size of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await page.goto("/pulse");
    await expect(page.getByRole("heading", { name: "Where it's going" })).toBeVisible();
    await expect(page.getByTestId("flow-tile")).toHaveCount(4);
    await expect(page.getByTestId("flow-tile").first()).toContainText("Spending");
    await expect(page.getByTestId("runway")).toContainText("How long your cash lasts");
    await expect(page.getByTestId("runway-verdict")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Spending more on" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Out of pattern" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  }
  await page.getByText("What counts as cash").click();
  await expect(page.getByTestId("runway")).toContainText("HSAs and retirement");
});

test("auto-categorize: the free lookup table learns and can be edited", async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/categorize");
  await expect(page.getByRole("heading", { name: "Auto-categorize" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Needs you/ })).toBeVisible();

  await page.getByRole("button", { name: "Run now" }).click();
  await expect(page.getByTestId("autocat-status")).toContainText("Last run");
  const map = page.getByTestId("vendor-map");
  await expect(map.locator("li").first()).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Find one vendor and file it somewhere else.
  const first = (await map.locator("li").first().locator("p").first().textContent())!.trim();
  await page.getByLabel("Find a vendor or category").fill(first);
  await page
    .getByRole("combobox", { name: `Category for ${first}` })
    .first()
    .click();
  await page.getByRole("option", { name: "Other" }).click();
  await expect(page.getByText(/^Saved/)).toBeVisible();
  await expect(map.locator("li").first()).toContainText("Your choice");
});

test("a category can count as a transfer", async ({ page }) => {
  await login(page);
  await page.goto("/settings/categories");
  const row = page
    .getByTestId("category-row")
    .filter({ hasText: /^.*Transfer/ })
    .first();
  await expect(row).toContainText("Transfer · not spending");
  await expect(page.getByTestId("category-row").filter({ hasText: "Sent to people" }).first()).toContainText(
    "not spending",
  );
});
