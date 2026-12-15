import { expect, test } from "@playwright/test";

const ORIGIN = "http://127.0.0.1:" + (process.env.CLOUD_TEST_PORT ?? "43119");
const PAGES = ["index.html", "voiceprints.html", "interview.html"];
const KEY = "meeting-recorder.theme";

async function mockSession(page, status = 200) {
  await page.context().addCookies([
    { name: "cloud_csrf", value: "theme-test", url: ORIGIN },
  ]);
  await page.route("**/api/cloud/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/session")) {
      return route.fulfill({
        status,
        json: status === 200 ? { user_id: "short-id" } : { error: "session_expired" },
      });
    }
    return route.fulfill({ json: { meetings: [], profiles: [], positions: [] } });
  });
}

test("defaults to system and follows the OS dark scheme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await mockSession(page, 401);
  await page.goto("/web/cloud/index.html");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "system");
  await expect(page.getByTestId("theme-select")).toHaveValue("system");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(14, 20, 22)");
});

test("a manual theme overrides the OS and survives reload", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await mockSession(page, 401);
  await page.goto("/web/cloud/index.html");
  await page.getByTestId("theme-select").selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(242, 244, 243)");
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe("light");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.getByTestId("theme-select")).toHaveValue("light");
});

test("dark selection works while the OS is light", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await mockSession(page, 401);
  await page.goto("/web/cloud/index.html");
  await page.getByTestId("theme-select").selectOption("dark");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(14, 20, 22)");
});

test("the selector is identical and usable on all three pages, including guests", async ({ page }) => {
  await mockSession(page, 401);
  let reference;
  for (const name of PAGES) {
    await page.goto("/web/cloud/" + name);
    const select = page.getByTestId("theme-select");
    await expect(select).toBeVisible();
    const box = await select.boundingBox();
    const rounded = {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.width),
      height: Math.round(box.height),
    };
    if (reference) expect(rounded).toEqual(reference);
    reference = rounded;
    await expect(page.locator(".app-nav")).toBeHidden();
    await expect(page.locator("#account")).toBeHidden();
  }
});

test("the inline head script applies the stored theme before the module loads", async ({ page }) => {
  await mockSession(page, 401);
  await page.addInitScript((key) => {
    localStorage.setItem(key, "dark");
  }, KEY);
  // Stall theme.mjs so only the inline head script can apply the theme; a
  // module-based implementation would leave data-theme unset here.
  await page.route("**/theme.mjs", () => {});
  await page.goto("/web/cloud/index.html", { waitUntil: "commit" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(14, 20, 22)");
  await expect(page.getByTestId("theme-select")).toHaveValue("system");
});

test("a manual theme persists across all three pages as a guest", async ({ page }) => {
  await mockSession(page, 401);
  await page.goto("/web/cloud/index.html");
  await page.getByTestId("theme-select").selectOption("dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  for (const name of ["voiceprints.html", "interview.html"]) {
    await page.goto("/web/cloud/" + name);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(14, 20, 22)");
    await expect(page.getByTestId("theme-select")).toHaveValue("dark");
  }
});
