import { existsSync } from "node:fs";

export function findEdgeExecutable(env = process.env) {
  return [
    env.EDGE_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ]
    .filter(Boolean)
    .find(existsSync) || null;
}

export const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function waitForBrowser(port, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // Edge has not opened the debugging endpoint yet.
    }
    await delay(200);
  }
  throw new Error("Edge did not expose its DevTools endpoint in time.");
}

export async function createTarget(port, url = "about:blank") {
  const response = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
    { method: "PUT" },
  );
  if (!response.ok) {
    throw new Error(`Could not create an Edge target: HTTP ${response.status}`);
  }
  return response.json();
}

export function createClient(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  const eventWaiters = new Map();
  let nextId = 1;
  let closed = false;

  const ready = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
      return;
    }

    const waiters = eventWaiters.get(message.method);
    if (!waiters?.length) return;
    eventWaiters.delete(message.method);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(message.params);
    }
  });

  socket.addEventListener("close", () => {
    closed = true;
    const error = new Error("The browser debugging socket closed.");
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    for (const waiters of eventWaiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    }
    eventWaiters.clear();
  });

  const send = async (method, params = {}) => {
    await ready;
    if (closed) throw new Error("The browser debugging socket is closed.");
    const id = nextId++;
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    socket.send(JSON.stringify({ id, method, params }));
    return result;
  };

  const waitForEvent = async (method, timeout = 15_000) => {
    await ready;
    return new Promise((resolve, reject) => {
      const waiters = eventWaiters.get(method) || [];
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const current = eventWaiters.get(method);
          if (!current) return;
          const next = current.filter((entry) => entry !== waiter);
          if (next.length) eventWaiters.set(method, next);
          else eventWaiters.delete(method);
          reject(new Error(`Timed out waiting for ${method}`));
        }, timeout),
      };
      waiters.push(waiter);
      eventWaiters.set(method, waiters);
    });
  };

  return {
    send,
    waitForEvent,
    close: () => {
      closed = true;
      socket.close();
    },
  };
}

export async function evaluate(client, expression) {
  const evaluation = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (evaluation.exceptionDetails) {
    const detail =
      evaluation.exceptionDetails.exception?.description ||
      evaluation.exceptionDetails.text ||
      "Unknown browser evaluation error";
    throw new Error(detail);
  }
  return evaluation.result.value;
}

export async function waitForExpression(
  client,
  expression,
  label,
  timeout = 20_000,
  diagnosticExpression = "",
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await delay(200);
  }
  let diagnostic = "";
  if (diagnosticExpression) {
    try {
      diagnostic = JSON.stringify(
        await evaluate(client, diagnosticExpression),
      );
    } catch (error) {
      diagnostic = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(
    `Timed out waiting for ${label}.${diagnostic ? ` ${diagnostic}` : ""}`,
  );
}

export async function navigate(client, url) {
  const loaded = client.waitForEvent("Page.loadEventFired");
  const result = await client.send("Page.navigate", { url });
  if (result?.errorText) {
    throw new Error(`Could not navigate to ${url}: ${result.errorText}`);
  }
  await loaded;
}

export async function setViewport(client, viewport) {
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: viewport.mobile,
    screenWidth: viewport.width,
    screenHeight: viewport.height,
  });
  await client.send("Emulation.setTouchEmulationEnabled", {
    enabled: viewport.mobile,
    maxTouchPoints: viewport.mobile ? 5 : 1,
  });
}

export async function clickElement(client, selector, label) {
  const clicked = await evaluate(
    client,
    `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof HTMLElement)) return false;
      element.click();
      return true;
    })()`,
  );
  if (!clicked) throw new Error(`Could not click ${label}.`);
}

export async function pressKey(client, key, options = {}) {
  const payload = {
    key,
    ctrlKey: Boolean(options.ctrlKey),
    shiftKey: Boolean(options.shiftKey),
    altKey: Boolean(options.altKey),
  };
  const dispatched = await evaluate(
    client,
    `(() => {
      const target =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : document.body;
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          ...${JSON.stringify(payload)},
          bubbles: true,
          cancelable: true
        })
      );
      return true;
    })()`,
  );
  if (!dispatched) throw new Error(`Could not press ${key}.`);
  await delay(160);
}

export async function setTextareaValue(client, selector, value) {
  const updated = await evaluate(
    client,
    `(() => {
      const textarea = document.querySelector(${JSON.stringify(selector)});
      if (!(textarea instanceof HTMLTextAreaElement)) return false;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      )?.set;
      setter?.call(textarea, ${JSON.stringify(value)});
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
      textarea.focus();
      return true;
    })()`,
  );
  if (!updated) throw new Error(`Could not update ${selector}.`);
}

export async function setInputValue(client, selector, value) {
  const updated = await evaluate(
    client,
    `(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!(input instanceof HTMLInputElement)) return false;
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set;
      setter?.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.focus();
      return true;
    })()`,
  );
  if (!updated) throw new Error(`Could not update ${selector}.`);
}

export async function clickByText(
  client,
  selector,
  text,
  label,
  rootSelector = "document",
) {
  const clicked = await evaluate(
    client,
    `(() => {
      const root = ${JSON.stringify(rootSelector)} === "document"
        ? document
        : document.querySelector(${JSON.stringify(rootSelector)});
      if (!root) return false;
      const target = [...root.querySelectorAll(${JSON.stringify(selector)})]
        .find((element) => element.textContent?.trim().includes(${JSON.stringify(text)}));
      if (!(target instanceof HTMLElement)) return false;
      target.click();
      return true;
    })()`,
  );
  if (!clicked) throw new Error(`Could not click ${label}.`);
}
