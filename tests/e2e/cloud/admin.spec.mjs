import { expect, test } from "@playwright/test";

const ORIGIN = "http://127.0.0.1:" + (process.env.CLOUD_TEST_PORT ?? "43119");
const ADMIN = "/web/cloud/admin.html";
const CSRF_TOKEN = "test-csrf-token";

function seedUsers() {
  return [
    {
      id: "u-admin",
      username: "admin",
      email: null,
      display_name: "管理员",
      role: "admin",
      disabled: false,
      created_at: "2026-12-01T09:00:00Z",
    },
    {
      id: "u-alice",
      username: "alice",
      email: null,
      display_name: "Alice",
      role: "member",
      disabled: false,
      created_at: "2026-12-02T09:00:00Z",
    },
  ];
}

async function mockAdmin(page, options = {}) {
  const role = options.role ?? "admin";
  const state = {
    role,
    users: seedUsers(),
    listRequests: 0,
    createRequests: [],
    resetRequests: [],
    patchRequests: [],
    csrfHeaders: [],
  };
  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  await page.context().addCookies([
    { name: "cloud_csrf", value: CSRF_TOKEN, url: ORIGIN },
  ]);

  await page.route("**/api/cloud/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();

    if (path === "/api/cloud/auth/method") {
      await json(route, { provider: "password", email_required: false, password_required: true });
      return;
    }

    if (path === "/api/cloud/auth/session") {
      if (options.sessionStatus === 401) {
        await json(route, { code: "session_expired" }, 401);
        return;
      }
      const current = role === "admin" ? state.users[0] : state.users[1];
      await json(route, {
        user_id: current.id,
        csrf_token: CSRF_TOKEN,
        expires_at: "2030-01-01T00:00:00Z",
        username: current.username,
        display_name: current.display_name,
        role,
      });
      return;
    }

    const usersPath = "/api/cloud/admin/users";
    if (path === usersPath && method === "GET") {
      state.listRequests += 1;
      if (role !== "admin") {
        await json(route, { code: "admin_required" }, 403);
        return;
      }
      await json(route, { items: state.users });
      return;
    }

    if (method !== "GET") state.csrfHeaders.push(request.headers()["x-csrf-token"] ?? null);
    if (method !== "GET" && request.headers()["x-csrf-token"] !== CSRF_TOKEN) {
      await json(route, { code: "csrf_failed" }, 403);
      return;
    }

    if (path === usersPath && method === "POST") {
      const body = JSON.parse(request.postData() ?? "{}");
      state.createRequests.push(body);
      if (state.users.some((user) => user.username === body.username)) {
        await json(route, { code: "username_taken" }, 409);
        return;
      }
      const user = {
        id: "u-created-" + state.users.length,
        username: body.username,
        email: null,
        display_name: body.display_name ?? null,
        role: body.role ?? "member",
        disabled: false,
        created_at: "2026-12-16T09:00:00Z",
      };
      state.users.push(user);
      await json(route, user, 201);
      return;
    }

    const resetMatch = path.match(/^\/api\/cloud\/admin\/users\/([^/]+)\/password$/);
    if (resetMatch && method === "POST") {
      const body = JSON.parse(request.postData() ?? "{}");
      const user = state.users.find((item) => item.id === decodeURIComponent(resetMatch[1]));
      state.resetRequests.push({ id: user ? user.id : null, password: body.password });
      if (!user) {
        await json(route, { code: "not_found" }, 404);
        return;
      }
      await json(route, user);
      return;
    }

    const patchMatch = path.match(/^\/api\/cloud\/admin\/users\/([^/]+)$/);
    if (patchMatch && method === "PATCH") {
      const body = JSON.parse(request.postData() ?? "{}");
      const user = state.users.find((item) => item.id === decodeURIComponent(patchMatch[1]));
      state.patchRequests.push({ id: user ? user.id : null, disabled: body.disabled });
      if (!user) {
        await json(route, { code: "not_found" }, 404);
        return;
      }
      if (user.id === "u-admin" && body.disabled) {
        await json(route, { code: "cannot_disable_self" }, 400);
        return;
      }
      user.disabled = Boolean(body.disabled);
      await json(route, user);
      return;
    }

    await json(route, { code: "not_found" }, 404);
  });

  return state;
}

test("members are denied user management without a list request", async ({ page }) => {
  const state = await mockAdmin(page, { role: "member" });
  await page.goto(ADMIN);

  await expect(page.getByTestId("admin-denied")).toBeVisible();
  await expect(page.getByTestId("admin-denied")).toContainText("无权访问");
  await expect(page.locator(".app-nav")).toBeVisible();
  await expect(page.getByTestId("admin-link")).toHaveCount(0);
  expect(state.listRequests).toBe(0);
});

test("an administrator creates an account and sees the initial password once", async ({ page }) => {
  const state = await mockAdmin(page);
  await page.goto(ADMIN);

  await expect(page.getByTestId("admin-page")).toBeVisible();
  await expect(page.getByTestId("admin-user")).toHaveCount(2);

  await page.getByTestId("admin-username").fill("bob");
  await page.getByTestId("admin-display-name").fill("Bob");
  await page.getByTestId("admin-password").fill("initial-pass-123");
  await page.getByTestId("admin-role").selectOption("member");
  await page.getByTestId("admin-create").click();

  await expect(page.getByTestId("admin-notice")).toContainText("已创建 bob");
  await expect(page.getByTestId("admin-notice")).toContainText("initial-pass-123");
  await expect(page.getByTestId("admin-user")).toHaveCount(3);
  await expect(
    page.getByTestId("admin-user").filter({ hasText: "bob" }),
  ).toBeVisible();
  expect(state.createRequests).toEqual([
    { username: "bob", password: "initial-pass-123", role: "member", display_name: "Bob" },
  ]);
  expect(state.csrfHeaders).toContain(CSRF_TOKEN);
});

test("an administrator resets a password and disables the account", async ({ page }) => {
  const state = await mockAdmin(page);
  await page.goto(ADMIN);

  const alice = page.getByTestId("admin-user").filter({ hasText: "alice" });
  await alice.getByTestId("admin-reset").click();
  await expect(page.getByTestId("admin-reset-dialog")).toBeVisible();
  await page.getByTestId("reset-password").fill("reset-pass-456");
  await page.getByTestId("reset-submit").click();

  await expect(page.getByTestId("admin-notice")).toContainText("已重置 alice");
  await expect(page.getByTestId("admin-notice")).toContainText("reset-pass-456");
  await expect(page.getByTestId("admin-reset-dialog")).toBeHidden();
  expect(state.resetRequests).toEqual([{ id: "u-alice", password: "reset-pass-456" }]);

  await alice.getByTestId("admin-toggle").click();
  await expect(page.getByTestId("admin-notice")).toContainText("已停用 alice");
  await expect(alice).toHaveClass(/is-disabled/);
  await expect(alice.getByTestId("admin-toggle")).toHaveText("启用账号");
  expect(state.patchRequests).toEqual([{ id: "u-alice", disabled: true }]);
});
