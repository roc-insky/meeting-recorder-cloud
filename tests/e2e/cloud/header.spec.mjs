import { expect, test } from "@playwright/test";

const pages = ["index.html", "voiceprints.html", "interview.html"];

async function mockSession(page, userId, status = 200, logoutStatus = 200) {
  let sessionStatus = status;
  await page.context().addCookies([{ name: "cloud_csrf", value: "header-test", url: "http://127.0.0.1:" + (process.env.CLOUD_TEST_PORT ?? "43119") }]);
  await page.route("**/api/cloud/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/logout")) {
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["x-csrf-token"]).toBe("header-test");
      sessionStatus = 401;
      await route.fulfill({ status: logoutStatus, json: logoutStatus === 200 ? {} : { error: "session_expired" } });
    } else if (path.endsWith("/auth/session")) {
      await route.fulfill({ status: sessionStatus, json: sessionStatus === 200 ? { user_id: userId } : { error: "session_expired" } });
    } else {
      await route.fulfill({ json: { meetings: [], profiles: [], positions: [] } });
    }
  });
}

// Missing logout controls or a different ID format must not shift the shared navigation.
for (const width of [1440, 768, 390]) {
  for (const userId of ["short-id", "user-1234567890-abcdefghijklmnopqrstuvwxyz"]) {
    test("headers have matching geometry at " + width + " for " + userId, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await mockSession(page, userId);
      let reference;
      for (const [index, name] of pages.entries()) {
        await page.goto("/web/cloud/" + name);
        await expect(page.locator("#account")).toContainText("账号");
        const geometry = await page.evaluate(() => {
          const result = {};
          for (const selector of [".app-header", ".brand", ".app-nav", "#account"]) {
            const node = document.querySelector(selector);
            const { x, y, width, height } = node.getBoundingClientRect();
            result[selector] = { x, y, width, height, fontSize: getComputedStyle(node).fontSize };
          }
          return result;
        });
        if (reference) expect(geometry).toEqual(reference);
        reference = geometry;
        await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
        await expect(page.locator('.app-nav a[aria-current="page"]')).toHaveText(["当前会议", "声纹登记", "职位与面试"][index]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await page.locator(".app-header").screenshot({ path: testInfo.outputPath(name + ".png") });
      }
    });
  }
}

for (const name of pages) {
  for (const logoutStatus of [200, 401]) {
    test(name + " logout returns to login gate, status " + logoutStatus, async ({ page }) => {
      await mockSession(page, "short-id", 200, logoutStatus);
      await page.goto("/web/cloud/" + name);
      await page.getByRole("button", { name: "退出登录" }).click();
      await expect(page.getByTestId("login-gate")).toBeVisible();
      await expect(page.locator(".app-nav")).toBeHidden();
      await expect(page.locator("#account")).toBeHidden();
    });
  }
  test(name + " hides navigation and account for guests", async ({ page }) => {
    await mockSession(page, "", 401);
    await page.goto("/web/cloud/" + name);
    await expect(page.getByTestId("login-gate")).toBeVisible();
    await expect(page.locator(".app-nav")).toBeHidden();
    await expect(page.locator("#account")).toBeHidden();
  });
}
