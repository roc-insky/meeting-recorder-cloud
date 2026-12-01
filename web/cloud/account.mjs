// Shared member account content keeps all three page headers aligned.
export function renderMemberAccount(account, userId, logoutButton) {
  if (!account) return;
  const doc = account.ownerDocument;
  const short = userId.length > 12 ? userId.slice(0, 8) + "…" + userId.slice(-2) : userId;
  const label = doc.createElement("span");
  label.className = "account-id";
  label.textContent = "账号 " + short;
  account.replaceChildren(label, logoutButton);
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
