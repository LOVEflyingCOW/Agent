import {
  delay,
  evaluate,
  waitForExpression,
} from "../lib/browser-cdp.mjs";

export function createQaIdentity() {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  return {
    displayName: "Visual QA",
    password: "TandemVisualQA2026!",
    email: `visual-qa-${suffix}@example.com`,
    bootstrapEmail: `visual-qa-bootstrap-${suffix}@example.com`,
  };
}

export async function verifyAuthScreen(client) {
  await waitForExpression(
    client,
    `Boolean(document.querySelector(".auth-shell") && document.querySelector(".auth-form"))`,
    "the authentication screen",
  );
  const loginView = await evaluate(
    client,
    `(() => {
      const tabs = [...document.querySelectorAll(".auth-mode-switch button")];
      return {
        heading: document.querySelector(".auth-panel h2")?.textContent?.trim() || "",
        tabs: tabs.map((tab) => tab.textContent?.trim()),
        fieldCount: document.querySelectorAll(".auth-form input").length
      };
    })()`,
  );
  if (
    loginView.heading !== "Sign in to Tandem" ||
    !loginView.tabs.includes("Sign in") ||
    !loginView.tabs.includes("Create account") ||
    loginView.fieldCount !== 2
  ) {
    throw new Error(`Unexpected login screen: ${JSON.stringify(loginView)}`);
  }

  const switched = await evaluate(
    client,
    `(() => {
      const button = [...document.querySelectorAll(".auth-mode-switch button")]
        .find((item) => item.textContent?.trim() === "Create account");
      if (!button) return false;
      button.click();
      return true;
    })()`,
  );
  if (!switched) throw new Error("Could not open the registration form.");
  await waitForExpression(
    client,
    `document.querySelectorAll(".auth-form input").length === 3`,
    "the registration form",
    5_000,
  );
  const registerView = await evaluate(
    client,
    `(() => ({
      heading: document.querySelector(".auth-panel h2")?.textContent?.trim() || "",
      labels: [...document.querySelectorAll(".auth-form label > span")]
        .map((label) => label.textContent?.trim())
    }))()`,
  );
  if (
    registerView.heading !== "Start a workspace" ||
    !["Display name", "Email", "Password"].every((label) =>
      registerView.labels.includes(label),
    )
  ) {
    throw new Error(
      `Unexpected registration screen: ${JSON.stringify(registerView)}`,
    );
  }
  return { login: loginView, register: registerView };
}

async function registerAccount(client, email, displayName, password) {
  return evaluate(
    client,
    `(async () => {
      const response = await fetch("/api/auth/register", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          displayName: ${JSON.stringify(displayName)},
          email: ${JSON.stringify(email)},
          password: ${JSON.stringify(password)}
        })
      });
      const payload = await response.json().catch(() => ({}));
      return {
        ok: response.ok,
        status: response.status,
        email: payload.user?.email || "",
        displayName: payload.user?.displayName || "",
        workspaceCount: payload.workspaces?.length ?? -1,
        message: payload.error?.message || payload.message || ""
      };
    })()`,
  );
}

async function logoutAccount(client) {
  return evaluate(
    client,
    `(async () => {
      const csrfCookie = document.cookie
        .split("; ")
        .find((entry) => entry.startsWith("tandem_csrf="));
      const csrfToken = decodeURIComponent(csrfCookie?.split("=").slice(1).join("=") || "");
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        headers: {
          Accept: "application/json",
          "X-CSRF-Token": csrfToken
        }
      });
      return response.ok;
    })()`,
  );
}

export async function registerQaAccount(client, identity) {
  let registration = await registerAccount(
    client,
    identity.email,
    identity.displayName,
    identity.password,
  );
  let expectedEmail = identity.email;
  if (!registration.ok) {
    throw new Error(
      `Could not register the visual QA account: HTTP ${
        registration.status
      } ${registration.message || ""}`.trim(),
    );
  }

  // The first account in an older database can claim legacy anonymous
  // workspaces. Use it only as a bootstrap account so the final QA account
  // still exercises automatic starter-workspace creation.
  if (registration.workspaceCount > 0) {
    if (!(await logoutAccount(client))) {
      throw new Error("Could not log out the legacy-workspace bootstrap account.");
    }
    registration = await registerAccount(
      client,
      identity.bootstrapEmail,
      identity.displayName,
      identity.password,
    );
    expectedEmail = identity.bootstrapEmail;
    if (!registration.ok || registration.workspaceCount !== 0) {
      throw new Error(
        `The final QA account did not start without a workspace: ${JSON.stringify(
          registration,
        )}`,
      );
    }
  }

  if (
    registration.email !== expectedEmail ||
    registration.displayName !== identity.displayName ||
    registration.workspaceCount !== 0
  ) {
    throw new Error(
      `Registration returned an unexpected account: ${JSON.stringify(registration)}`,
    );
  }
  return registration;
}

export async function waitForAuthenticatedWorkspace(client, identity) {
  await waitForExpression(
    client,
    `Boolean(
      document.querySelector(".workspace-switcher") &&
      document.querySelector(".topbar") &&
      document.querySelector(".conversation") &&
      document.querySelector(".composer")
    )`,
    "the authenticated workspace shell",
    30_000,
  );
  await delay(800);
  const workspace = await evaluate(
    client,
    `(() => ({
      name: document.querySelector(".workspace-switcher__copy > span")?.textContent?.trim() || "",
      account: document.querySelector(".sidebar-account__copy > span")?.textContent?.trim() || "",
      email: document.querySelector(".sidebar-account__copy small")?.textContent?.trim() || "",
      authority: document.querySelector(".sidebar-access-row")?.textContent?.replace(/\\s+/g, " ").trim() || ""
    }))()`,
  );
  if (
    !workspace.name ||
    workspace.account !== identity.displayName ||
    workspace.email !== identity.email
  ) {
    throw new Error(
      `The starter workspace was not restored for the QA account: ${JSON.stringify(
        workspace,
      )}`,
    );
  }
  return workspace;
}
