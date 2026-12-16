// Shared member account content keeps all three page headers aligned.
//
// profile is the /api/cloud/auth/session payload and may carry username,
// display_name and role. Administrators also get a direct link to the account
// management page; members never see that link.
export function renderMemberAccount(account, userId, logoutButton, profile) {
  if (!account) return;
  const doc = account.ownerDocument;
  const data = profile && typeof profile === "object" ? profile : {};
  const username = typeof data.username === "string" && data.username ? data.username : "";
  const short = userId.length > 12 ? userId.slice(0, 8) + "…" + userId.slice(-2) : userId;
  const label = doc.createElement("span");
  label.className = "account-label";
  label.textContent = "账号 ";
  const id = doc.createElement("span");
  id.className = "account-id";
  id.textContent = username || short;
  if (username) id.title = username;
  account.replaceChildren(label, id);
  if (data.role === "admin") {
    const admin = doc.createElement("a");
    admin.className = "account-admin";
    admin.href = "./admin.html";
    admin.textContent = "用户管理";
    admin.setAttribute("data-testid", "admin-link");
    account.append(admin);
  }
  account.append(logoutButton);
}

export function createAccountLogoutButton(doc, client, onLoggedOut) {
  const button = doc.createElement("button");
  button.className = "account-logout";
  button.textContent = "退出登录";
  button.type = "button";
  button.setAttribute("data-testid", "logout-button");
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await client.request("/api/cloud/auth/logout", { method: "POST" });
    } catch {
      // Reconfirm the session even when it has already expired.
    }
    onLoggedOut();
  });
  return button;
}
