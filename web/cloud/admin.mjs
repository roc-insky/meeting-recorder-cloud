// Administrator account management.
//
// The server owns every rule: only role=admin can reach /api/cloud/admin/**,
// passwords are hashed with scrypt, and resetting or disabling an account
// revokes its existing sessions. This module only renders the list, creates
// accounts, resets passwords and toggles access.
//
// Passwords are shown once, immediately after creation or reset, so the
// administrator can hand them to the account owner. They are never fetched
// back from the server and never stored in localStorage.

import { createAccountLogoutButton, renderMemberAccount } from "./account.mjs";
import { currentPath, renderLoginGate, setGuestMode } from "./gate.mjs";
import { createCloudSession } from "./session.mjs";

const USERS_PATH = "/api/cloud/admin/users";
const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const PASSWORD_MIN_LENGTH = 10;
const PASSWORD_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";

function el(doc, tag, props) {
  const settings = props || {};
  const node = doc.createElement(tag);
  if (settings.className) node.className = settings.className;
  if (settings.text !== undefined) node.textContent = settings.text;
  if (settings.type) node.type = settings.type;
  for (const [key, value] of Object.entries(settings.attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    node.setAttribute(key, value);
  }
  return node;
}

function makeField(doc, options) {
  const settings = options || {};
  const wrap = el(doc, "div", { className: "field" });
  const input = el(doc, "input", {
    attrs: {
      id: settings.id,
      name: settings.name,
      type: settings.type || "text",
      autocomplete: settings.autocomplete,
      maxlength: settings.maxlength,
      minlength: settings.minlength,
      autocapitalize: settings.autocapitalize,
      spellcheck: settings.spellcheck,
      placeholder: settings.placeholder,
      "data-testid": settings.testId,
    },
  });
  wrap.append(
    el(doc, "label", { text: settings.label, attrs: { for: settings.id } }),
    input,
  );
  return { wrap, input };
}

function generatePassword() {
  const bytes = new Uint8Array(20);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  let value = "";
  for (const byte of bytes) value += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
  return value;
}

function formatDate(value) {
  if (typeof value !== "string" || !value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
}

function roleText(role) {
  return role === "admin" ? "管理员" : "成员";
}

function errorText(error) {
  if (!error) return "操作失败，请稍后重试。";
  if (error.status === 409 || error.code === "username_taken") return "该用户名已被占用。";
  if (error.status === 400) {
    return "用户名或密码不符合要求：用户名 3–64 位小写字母、数字、点、下划线或连字符，密码至少 10 位。";
  }
  if (error.status === 401) return "登录已过期，请重新登录。";
  if (error.status === 403) return "当前账号没有管理权限。";
  return "操作失败，请稍后重试。";
}

export function mountAdmin(root) {
  if (!root) return;
  const doc = root.ownerDocument;
  const win = doc.defaultView || globalThis;
  const account = doc.getElementById("account");
  const dialog = doc.getElementById("reset-dialog");
  const resetForm = doc.getElementById("reset-form");
  const resetAccount = doc.querySelector('[data-testid="reset-account"]');
  const resetPassword = doc.getElementById("reset-password");
  const resetError = doc.querySelector('[data-testid="reset-error"]');
  const resetSubmit = doc.querySelector('[data-testid="reset-submit"]');
  const resetGenerate = doc.querySelector('[data-testid="reset-generate"]');
  const resetCancel = doc.querySelector('[data-testid="reset-cancel"]');
  const client = createCloudSession();

  const state = {
    session: null,
    booting: true,
    users: [],
    loading: true,
    error: "",
    notice: "",
    noticeKind: "ok",
    gateMessage: "",
    busy: false,
  };
  let resetTarget = null;
  let destroyed = false;

  function logoutButton() {
    return createAccountLogoutButton(doc, client, () => win.location.reload());
  }

  function renderAccount() {
    if (!account) return;
    account.replaceChildren();
    if (state.session && state.session.user_id) {
      renderMemberAccount(account, state.session.user_id, logoutButton(), state.session);
    }
  }

  function showLoginGate(message) {
    state.session = null;
    state.booting = false;
    state.loading = false;
    state.error = "";
    state.gateMessage = typeof message === "string" ? message : "";
    render();
  }

  function showNotice(text, kind) {
    state.notice = text;
    state.noticeKind = kind || "ok";
  }

  function render() {
    if (destroyed) return;
    renderAccount();
    root.replaceChildren();
    if (!state.session) {
      if (state.booting) {
        root.append(buildBooting());
        return;
      }
      root.append(renderLoginGate(doc, { next: currentPath(doc), message: state.gateMessage }));
      return;
    }
    if (state.session.role !== "admin") {
      root.append(buildDenied());
      return;
    }
    if (state.loading) {
      root.append(buildLoading());
      return;
    }
    if (state.error) {
      root.append(buildError());
      return;
    }
    root.append(buildAdmin());
  }

  function buildBooting() {
    const section = el(doc, "section", {
      className: "admin-state",
      attrs: { role: "status", "data-testid": "admin-booting" },
    });
    section.append(el(doc, "p", { text: "正在验证登录状态…" }));
    return section;
  }

  function buildLoading() {
    const section = el(doc, "section", {
      className: "admin-state",
      attrs: { role: "status", "data-testid": "admin-loading" },
    });
    section.append(el(doc, "p", { text: "正在载入账号列表…" }));
    return section;
  }

  function buildDenied() {
    const section = el(doc, "section", {
      className: "admin-state",
      attrs: { "data-testid": "admin-denied" },
    });
    section.append(
      el(doc, "h1", { text: "无权访问" }),
      el(doc, "p", { text: "当前账号不是管理员，不能管理用户与访问权限。" }),
      el(doc, "a", { className: "btn", text: "返回当前会议", attrs: { href: "./index.html" } }),
    );
    return section;
  }

  function buildError() {
    const section = el(doc, "section", {
      className: "admin-state admin-state--error",
      attrs: { "data-testid": "admin-error-state" },
    });
    const retry = el(doc, "button", {
      className: "btn",
      text: "重试",
      attrs: { type: "button", "data-testid": "admin-retry" },
    });
    retry.addEventListener("click", () => {
      state.loading = true;
      state.error = "";
      render();
      void loadUsers();
    });
    section.append(
      el(doc, "h1", { text: "无法载入账号" }),
      el(doc, "p", { text: state.error }),
      retry,
    );
    return section;
  }

  function buildAdmin() {
    const section = el(doc, "section", {
      className: "admin",
      attrs: { "data-testid": "admin-page" },
    });
    const head = el(doc, "header", { className: "admin-head" });
    head.append(
      el(doc, "p", { className: "admin-kicker", text: "访问控制" }),
      el(doc, "h1", { text: "用户与访问" }),
      el(doc, "p", {
        className: "admin-lede",
        text: "账号由管理员分配，不开放自助注册。创建或重置后，密码只显示一次，请通过安全渠道交给对应的人。",
      }),
    );

    const grid = el(doc, "div", { className: "admin-grid" });
    grid.append(buildUserPanel(), buildCreatePanel());

    section.append(head);
    if (state.notice) {
      section.append(
        el(doc, "p", {
          className: "admin-notice admin-notice--" + state.noticeKind,
          text: state.notice,
          attrs: { role: "status", "data-testid": "admin-notice" },
        }),
      );
    }
    section.append(grid);
    section.append(
      el(doc, "p", {
        className: "admin-footnote",
        text: "停用账号或重置密码会立即撤销该账号已有的登录会话；管理员不能停用自己。",
      }),
    );
    return section;
  }

  function buildUserPanel() {
    const panel = el(doc, "section", { className: "admin-panel admin-users-panel" });
    const head = el(doc, "div", { className: "admin-panel-head" });
    head.append(
      el(doc, "h2", { text: "账号" }),
      el(doc, "span", { className: "admin-count", text: state.users.length + " 个" }),
    );
    panel.append(head);

    if (state.users.length === 0) {
      panel.append(el(doc, "p", { className: "admin-empty", text: "还没有可显示的账号。" }));
      return panel;
    }

    const list = el(doc, "ul", {
      className: "admin-user-list",
      attrs: { "data-testid": "admin-user-list" },
    });
    for (const user of state.users) list.append(buildUserRow(user));
    panel.append(list);
    return panel;
  }

  function buildUserRow(user) {
    const item = el(doc, "li", {
      className: "admin-user" + (user.disabled ? " is-disabled" : ""),
      attrs: { "data-testid": "admin-user" },
    });
    const identity = el(doc, "div", { className: "admin-user-identity" });
    const name = el(doc, "span", { className: "admin-username", text: user.username || user.id });
    identity.append(name);
    identity.append(
      el(doc, "span", {
        className: "admin-role admin-role--" + (user.role === "admin" ? "admin" : "member"),
        text: roleText(user.role),
      }),
    );
    if (state.session && user.id === state.session.user_id) {
      identity.append(el(doc, "span", { className: "admin-self", text: "当前账号" }));
    }

    const meta = el(doc, "p", { className: "admin-user-meta" });
    if (user.display_name) meta.append(el(doc, "span", { text: user.display_name }));
    meta.append(el(doc, "span", { text: "创建于 " + formatDate(user.created_at) }));
    meta.append(
      el(doc, "span", {
        className: "admin-state-label" + (user.disabled ? " is-disabled" : ""),
        text: user.disabled ? "已停用" : "正常",
      }),
    );

    const actions = el(doc, "div", { className: "admin-user-actions" });
    const reset = el(doc, "button", {
      className: "btn admin-action",
      text: "重置密码",
      attrs: { type: "button", "data-testid": "admin-reset" },
    });
    reset.addEventListener("click", () => openReset(user));
    actions.append(reset);

    if (!(state.session && user.id === state.session.user_id)) {
      const toggle = el(doc, "button", {
        className: "btn admin-action" + (user.disabled ? "" : " btn--danger"),
        text: user.disabled ? "启用账号" : "停用账号",
        attrs: { type: "button", "data-testid": "admin-toggle" },
      });
      toggle.addEventListener("click", () => {
        void toggleUser(user, toggle);
      });
      actions.append(toggle);
    }

    item.append(identity, meta, actions);
    return item;
  }

  function buildCreatePanel() {
    const panel = el(doc, "section", { className: "admin-panel admin-create-panel" });
    panel.append(
      el(doc, "h2", { text: "分配新账号" }),
      el(doc, "p", {
        className: "admin-hint",
        text: "设置初始密码，创建后把用户名和密码交给成员。成员登录后可正常使用会议记录、声纹与面试功能。",
      }),
    );

    const form = el(doc, "form", {
      className: "admin-create-form",
      attrs: { novalidate: "novalidate", "data-testid": "admin-create-form" },
    });
    const username = makeField(doc, {
      id: "admin-username",
      name: "username",
      label: "用户名",
      autocomplete: "off",
      maxlength: 64,
      autocapitalize: "none",
      spellcheck: "false",
      placeholder: "例如 zhang.san",
      testId: "admin-username",
    });
    const displayName = makeField(doc, {
      id: "admin-display-name",
      name: "display_name",
      label: "显示名（可选）",
      autocomplete: "off",
      maxlength: 100,
      placeholder: "例如 张三",
      testId: "admin-display-name",
    });
    const password = makeField(doc, {
      id: "admin-password",
      name: "password",
      label: "初始密码",
      type: "text",
      autocomplete: "new-password",
      maxlength: 256,
      spellcheck: "false",
      testId: "admin-password",
    });
    const generate = el(doc, "button", {
      className: "btn admin-generate",
      text: "生成密码",
      attrs: { type: "button", "data-testid": "admin-generate" },
    });
    generate.addEventListener("click", () => {
      password.input.value = generatePassword();
      password.input.focus();
      password.input.select();
    });
    const passwordRow = el(doc, "div", { className: "admin-password-row" });
    passwordRow.append(password.wrap, generate);

    const roleField = el(doc, "div", { className: "field" });
    const role = el(doc, "select", {
      attrs: { id: "admin-role", name: "role", "data-testid": "admin-role" },
    });
    role.append(
      el(doc, "option", { text: "成员", attrs: { value: "member" } }),
      el(doc, "option", { text: "管理员", attrs: { value: "admin" } }),
    );
    roleField.append(el(doc, "label", { text: "角色", attrs: { for: "admin-role" } }), role);

    const error = el(doc, "p", {
      className: "form-error",
      attrs: { role: "alert", "data-testid": "admin-create-error" },
    });
    error.hidden = true;

    const submit = el(doc, "button", {
      className: "btn btn--primary admin-submit",
      text: "创建账号",
      attrs: { type: "submit", "data-testid": "admin-create" },
    });

    form.append(username.wrap, displayName.wrap, passwordRow, roleField, error, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void createUser({
        username: username.input.value,
        displayName: displayName.input.value,
        password: password.input.value,
        role: role.value,
        error,
        form,
        submit,
      });
    });
    panel.append(form);
    return panel;
  }

  function validateCredentials(username, password, error) {
    const name = String(username || "").trim().toLowerCase();
    if (!USERNAME_PATTERN.test(name)) {
      error.textContent = "用户名需为 3–64 位小写字母、数字、点、下划线或连字符，且以字母或数字开头。";
      error.hidden = false;
      return null;
    }
    if (String(password || "").length < PASSWORD_MIN_LENGTH) {
      error.textContent = "密码至少需要 10 个字符。";
      error.hidden = false;
      return null;
    }
    if (String(password || "").length > 256) {
      error.textContent = "密码不能超过 256 个字符。";
      error.hidden = false;
      return null;
    }
    error.hidden = true;
    return name;
  }

  async function createUser(options) {
    if (state.busy) return;
    const name = validateCredentials(options.username, options.password, options.error);
    if (!name) return;
    state.busy = true;
    options.submit.disabled = true;
    options.submit.textContent = "正在创建…";
    try {
      const body = { username: name, password: options.password, role: options.role };
      const displayName = String(options.displayName || "").trim();
      if (displayName) body.display_name = displayName;
      const user = await client.request(USERS_PATH, { method: "POST", body });
      showNotice(
        "已创建 " + (user.username || name) + "，初始密码：" + options.password + "。请通过安全渠道交给该用户。",
        "ok",
      );
      options.form.reset();
      options.error.hidden = true;
      await loadUsers();
    } catch (problem) {
      if (problem && problem.status === 401) {
        showLoginGate("登录已过期，请重新登录。");
        return;
      }
      options.error.textContent = errorText(problem);
      options.error.hidden = false;
    } finally {
      state.busy = false;
      options.submit.disabled = false;
      options.submit.textContent = "创建账号";
    }
  }

  async function toggleUser(user, button) {
    if (state.busy) return;
    state.busy = true;
    button.disabled = true;
    try {
      const updated = await client.request(USERS_PATH + "/" + encodeURIComponent(user.id), {
        method: "PATCH",
        body: { disabled: !user.disabled },
      });
      state.users = state.users.map((item) => (item.id === updated.id ? updated : item));
      showNotice(
        updated.disabled
          ? "已停用 " + updated.username + "，其现有登录会话已撤销。"
          : "已启用 " + updated.username + "，可以重新登录。",
        "ok",
      );
      render();
    } catch (problem) {
      if (problem && problem.status === 401) {
        showLoginGate("登录已过期，请重新登录。");
        return;
      }
      showNotice(errorText(problem), "error");
      render();
    } finally {
      state.busy = false;
    }
  }

  function openReset(user) {
    resetTarget = user;
    if (resetAccount) resetAccount.textContent = user.username || user.id;
    if (resetPassword) resetPassword.value = "";
    if (resetError) {
      resetError.textContent = "";
      resetError.hidden = true;
    }
    if (dialog && typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
    if (resetPassword) {
      try {
        resetPassword.focus();
      } catch {
        // 忽略无焦点环境。
      }
    }
  }

  function closeReset() {
    if (dialog && dialog.open) dialog.close();
    resetTarget = null;
  }

  async function submitReset(event) {
    event.preventDefault();
    if (!resetTarget || !resetPassword) return;
    const value = resetPassword.value;
    if (value.length < PASSWORD_MIN_LENGTH) {
      resetError.textContent = "密码至少需要 10 个字符。";
      resetError.hidden = false;
      resetPassword.focus();
      return;
    }
    if (value.length > 256) {
      resetError.textContent = "密码不能超过 256 个字符。";
      resetError.hidden = false;
      resetPassword.focus();
      return;
    }
    resetError.hidden = true;
    resetSubmit.disabled = true;
    resetSubmit.textContent = "正在保存…";
    const target = resetTarget;
    try {
      const updated = await client.request(
        USERS_PATH + "/" + encodeURIComponent(target.id) + "/password",
        { method: "POST", body: { password: value } },
      );
      closeReset();
      showNotice(
        "已重置 " + (updated.username || target.username) + " 的密码：" + value + "。该账号旧会话已失效。",
        "ok",
      );
      await loadUsers();
    } catch (problem) {
      if (problem && problem.status === 401) {
        closeReset();
        showLoginGate("登录已过期，请重新登录。");
        return;
      }
      resetError.textContent = errorText(problem);
      resetError.hidden = false;
    } finally {
      resetSubmit.disabled = false;
      resetSubmit.textContent = "保存新密码";
    }
  }

  async function loadUsers() {
    state.loading = true;
    state.error = "";
    render();
    try {
      const payload = await client.request(USERS_PATH);
      state.users = payload && Array.isArray(payload.items) ? payload.items : [];
    } catch (problem) {
      if (problem && problem.status === 401) {
        showLoginGate("登录已过期，请重新登录。");
        return;
      }
      if (problem && problem.status === 403) {
        state.error = "";
        state.loading = false;
        state.session = { ...state.session, role: "member" };
        render();
        return;
      }
      state.error = errorText(problem);
    } finally {
      state.loading = false;
      render();
    }
  }

  async function boot() {
    state.loading = true;
    render();
    try {
      const session = await client.session();
      if (!session || !session.user_id) {
        showLoginGate();
        return;
      }
      state.session = session;
      state.booting = false;
      setGuestMode(doc, false);
      if (session.role !== "admin") {
        state.loading = false;
        render();
        return;
      }
      await loadUsers();
    } catch (problem) {
      if (problem && problem.status === 401) {
        showLoginGate();
        return;
      }
      state.booting = false;
      state.loading = false;
      state.error = "无法连接服务，请稍后重试。";
      render();
    }
  }

  if (resetForm) resetForm.addEventListener("submit", (event) => void submitReset(event));
  if (resetCancel) resetCancel.addEventListener("click", closeReset);
  if (resetGenerate) {
    resetGenerate.addEventListener("click", () => {
      if (!resetPassword) return;
      resetPassword.value = generatePassword();
      resetPassword.focus();
      resetPassword.select();
    });
  }

  void boot();
  return {
    refresh: boot,
    destroy: () => {
      destroyed = true;
    },
  };
}
