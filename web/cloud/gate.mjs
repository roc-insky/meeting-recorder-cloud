// 登录门（三页共用）：未登录时页面上唯一可见的内容。
//
// 规则：进入页面立即把 body 标成 guest（页头导航与账号区由 style.css 隐藏），
// 只有会话确认成功、页面进入已登录状态时才调用 setGuestMode(doc, false)。
// 所有动态文本都通过 textContent 写入；不使用 innerHTML。
//
// 登录方式由 /api/cloud/auth/method 决定：
//   password -> 页面内的用户名 / 密码表单
//   email    -> 预留邮箱的登录链接（兼容旧 provider）
//   proxy    -> 单按钮，由服务器访问口令保护
// method 探测失败时回退邮箱模式，保证旧部署与测试仍可使用。

export const LOGIN_PATH = "/api/cloud/auth/login";
export const PASSWORD_PATH = "/api/cloud/auth/password";
export const AUTH_METHOD_PATH = "/api/cloud/auth/method";

// 只接受站内相对路径，挡掉 //evil、反斜杠、控制字符与超长值。
export function safeNextPath(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || code === 0x5c) return "";
  }
  return trimmed;
}

export function currentPath(doc) {
  const win = (doc && doc.defaultView) || globalThis;
  const location = win.location || {};
  const path = typeof location.pathname === "string" && location.pathname ? location.pathname : "/";
  const search = typeof location.search === "string" ? location.search : "";
  return safeNextPath(path + search) || "/";
}

// 登录链接用绝对地址（同源），既有 e2e 按 ORIGIN + "/api/cloud/auth/login" 精确断言。
export function absoluteLoginPath(doc, value) {
  const win = (doc && doc.defaultView) || globalThis;
  const origin = win.location && typeof win.location.origin === "string" ? win.location.origin : "";
  const path = typeof value === "string" && value ? value : LOGIN_PATH;
  if (!origin || /^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return path;
  return origin + path;
}

export function loginHrefFor(doc, options) {
  const settings = options || {};
  const base = absoluteLoginPath(doc, settings.loginPath);
  const params = new URLSearchParams();
  const email = typeof settings.email === "string" ? settings.email.trim() : "";
  if (email) params.set("email", email);
  const next = settings.next === undefined ? currentPath(doc) : safeNextPath(settings.next);
  if (next) params.set("next", next);
  const query = params.toString();
  return query ? base + "?" + query : base;
}

export function setGuestMode(doc, guest) {
  if (!doc) return;
  const on = Boolean(guest);
  if (doc.body && doc.body.classList) doc.body.classList.toggle("auth-guest", on);
  const html = doc.documentElement;
  if (html && html.dataset) html.dataset.auth = on ? "guest" : "member";
}

function el(doc, tag, props) {
  const settings = props || {};
  const node = doc.createElement(tag);
  if (settings.className) node.className = settings.className;
  if (settings.text !== undefined) node.textContent = settings.text;
  for (const [key, value] of Object.entries(settings.attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    node.setAttribute(key, value);
  }
  return node;
}

function makeField(doc, options) {
  const settings = options || {};
  const wrap = el(doc, "div", { className: "login-field" });
  const input = el(doc, "input", {
    className: settings.className || "login-input",
    attrs: {
      id: settings.id,
      name: settings.name,
      type: settings.type || "text",
      autocomplete: settings.autocomplete,
      maxlength: settings.maxlength,
      autocapitalize: settings.autocapitalize,
      spellcheck: settings.spellcheck,
      inputmode: settings.inputmode,
      placeholder: settings.placeholder,
      "data-testid": settings.testId,
      "aria-describedby": settings.describedBy,
    },
  });
  wrap.append(
    el(doc, "label", { text: settings.label, attrs: { for: settings.id } }),
    input,
  );
  return { wrap, input };
}

// 渲染登录门并立即进入 guest 模式。options: { loginPath, next, message,
// emailRequired, passwordRequired }
export function renderLoginGate(doc, options) {
  const settings = options || {};
  const base = absoluteLoginPath(doc, settings.loginPath);
  const passwordBase = absoluteLoginPath(doc, PASSWORD_PATH);
  const next = settings.next === undefined ? currentPath(doc) : safeNextPath(settings.next);
  const win = doc.defaultView || globalThis;

  // 必须在任何异步工作之前进入 guest：页面初始类只是兜底，这里再次确认。
  setGuestMode(doc, true);

  const section = el(doc, "section", {
    className: "login-gate",
    attrs: { "data-testid": "login-gate", "aria-labelledby": "login-gate-heading" },
  });
  const lede = el(doc, "p", {
    text:
      typeof settings.message === "string" && settings.message
        ? settings.message
        : "登录后才能查看和使用会议记录、声纹库与职位面试。未登录时不会请求麦克风权限，也不会显示任何会议内容。",
  });
  section.append(
    el(doc, "h1", { text: "请先登录", attrs: { id: "login-gate-heading" } }),
    lede,
  );

  const form = el(doc, "form", {
    className: "login-form",
    attrs: { novalidate: "novalidate", "data-testid": "login-form" },
  });
  section.append(form);

  const nextInput = el(doc, "input", { attrs: { type: "hidden", name: "next", value: next } });
  let activeSubmit = null;

  function makeError() {
    const error = el(doc, "p", {
      className: "login-error",
      attrs: { role: "alert", "data-testid": "login-error" },
    });
    error.hidden = true;
    return error;
  }

  function showError(error, text, input) {
    error.textContent = text;
    error.hidden = false;
    if (input) {
      input.setAttribute("aria-invalid", "true");
      try {
        input.focus();
      } catch {
        // 焦点只是增强；错误文本仍然可读。
      }
    }
  }

  function clearError(error, inputs) {
    error.hidden = true;
    for (const input of inputs) input.removeAttribute("aria-invalid");
  }

  function renderLoading() {
    lede.textContent =
      "登录后才能查看和使用会议记录、声纹库与职位面试。未登录时不会请求麦克风权限，也不会显示任何会议内容。";
    form.removeAttribute("method");
    form.removeAttribute("action");
    form.replaceChildren(
      el(doc, "p", {
        className: "login-loading",
        text: "正在载入登录方式…",
        attrs: { role: "status", "data-testid": "login-loading" },
      }),
    );
  }

  function renderEmailMode() {
    lede.textContent =
      "登录后才能查看和使用会议记录、声纹库与职位面试。未登录时不会请求麦克风权限，也不会显示任何会议内容。";
    form.setAttribute("method", "get");
    form.setAttribute("action", base);
    const error = makeError();
    const email = makeField(doc, {
      id: "login-email",
      name: "email",
      type: "email",
      autocomplete: "username",
      inputmode: "email",
      placeholder: "you" + String.fromCharCode(64) + "example.com",
      label: "邮箱",
      className: "login-email login-input",
      testId: "login-email",
    });
    const submit = el(doc, "a", {
      className: "btn btn--primary login-submit",
      text: "登录",
      attrs: { href: base, "data-testid": "login-link", role: "button" },
    });

    const submitLogin = () => {
      const value = typeof email.input.value === "string" ? email.input.value.trim() : "";
      if (!value) {
        showError(error, "请填写邮箱地址。", email.input);
        return;
      }
      if (!value.includes(String.fromCharCode(64))) {
        showError(error, "邮箱地址格式不正确。", email.input);
        return;
      }
      clearError(error, [email.input]);
      const target = loginHrefFor(doc, { loginPath: base, email: value, next });
      if (win.location && typeof win.location.assign === "function") win.location.assign(target);
    };
    activeSubmit = submitLogin;
    submit.addEventListener("click", (event) => {
      event.preventDefault();
      submitLogin();
    });
    form.replaceChildren(email.wrap, nextInput, error, submit);
    try {
      email.input.focus();
    } catch {
      // 忽略无焦点环境。
    }
  }

  function renderProxyMode() {
    lede.textContent =
      "本部署由服务器访问口令保护。通过口令验证后，点击下方按钮即可进入。";
    form.setAttribute("method", "get");
    form.setAttribute("action", base);
    const error = makeError();
    const submit = el(doc, "a", {
      className: "btn btn--primary login-submit",
      text: "登录",
      attrs: { href: base, "data-testid": "login-link", role: "button" },
    });
    const submitLogin = () => {
      clearError(error, []);
      const target = loginHrefFor(doc, { loginPath: base, email: "", next });
      if (win.location && typeof win.location.assign === "function") win.location.assign(target);
    };
    activeSubmit = submitLogin;
    submit.addEventListener("click", (event) => {
      event.preventDefault();
      submitLogin();
    });
    form.replaceChildren(nextInput, error, submit);
  }

  function renderPasswordMode() {
    lede.textContent = "请使用管理员分配的用户名和密码登录。";
    form.setAttribute("method", "post");
    form.setAttribute("action", passwordBase);
    const error = makeError();
    const username = makeField(doc, {
      id: "login-username",
      name: "username",
      type: "text",
      autocomplete: "username",
      maxlength: 64,
      autocapitalize: "none",
      spellcheck: "false",
      label: "用户名",
      className: "login-username login-input",
      testId: "login-username",
    });
    const password = makeField(doc, {
      id: "login-password",
      name: "password",
      type: "password",
      autocomplete: "current-password",
      maxlength: 256,
      label: "密码",
      className: "login-password login-input",
      testId: "login-password",
    });
    const submit = el(doc, "button", {
      className: "btn btn--primary login-submit",
      text: "登录",
      attrs: { type: "submit", "data-testid": "login-submit" },
    });

    const submitLogin = async () => {
      const nameValue = typeof username.input.value === "string" ? username.input.value.trim() : "";
      const passwordValue = typeof password.input.value === "string" ? password.input.value : "";
      if (!nameValue || !passwordValue) {
        showError(error, "请填写用户名和密码。", !nameValue ? username.input : password.input);
        return;
      }
      clearError(error, [username.input, password.input]);
      submit.disabled = true;
      submit.textContent = "正在登录…";
      try {
        const response = await win.fetch(passwordBase, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ username: nameValue, password: passwordValue, next }),
        });
        let payload = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }
        if (response.ok) {
          const target = safeNextPath(payload && payload.next) || next || "/";
          if (win.location && typeof win.location.assign === "function") win.location.assign(target);
          return;
        }
        if (response.status === 401) {
          showError(error, "用户名或密码不正确。", password.input);
        } else if (response.status === 429) {
          showError(error, "尝试次数过多，请稍后再试。", password.input);
        } else if (response.status === 403) {
          showError(error, "登录请求被拒绝，请刷新页面后重试。", null);
        } else {
          showError(error, "登录失败，请稍后重试。", null);
        }
      } catch {
        showError(error, "无法连接服务，请稍后重试。", null);
      } finally {
        submit.disabled = false;
        submit.textContent = "登录";
      }
    };
    activeSubmit = submitLogin;
    form.replaceChildren(username.wrap, password.wrap, nextInput, error, submit);
    try {
      username.input.focus();
    } catch {
      // 忽略无焦点环境。
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (activeSubmit) void activeSubmit();
  });

  const renderMode = (data) => {
    if (data && (data.password_required === true || data.provider === "password")) {
      renderPasswordMode();
      return;
    }
    if (data && data.email_required === false) {
      renderProxyMode();
      return;
    }
    renderEmailMode();
  };

  renderLoading();
  if (settings.passwordRequired === true) {
    renderPasswordMode();
  } else if (settings.emailRequired === false) {
    renderProxyMode();
  } else if (settings.emailRequired === true) {
    renderEmailMode();
  } else if (typeof win.fetch === "function") {
    win
      .fetch(AUTH_METHOD_PATH, {
        headers: { accept: "application/json" },
        credentials: "same-origin",
      })
      .then((response) => (response && response.ok ? response.json() : null))
      .then((data) => renderMode(data))
      .catch(() => renderEmailMode());
  } else {
    renderEmailMode();
  }

  return section;
}
