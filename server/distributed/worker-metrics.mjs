import { createHash } from "node:crypto";
import { createServer } from "node:http";

export function createWorkerMetricsServer({
  metrics,
  token,
  service = "tandem-worker",
}) {
  if (!metrics?.render || typeof metrics.render !== "function") {
    throw new Error("The worker metrics server requires a metrics renderer.");
  }
  const expectedToken = String(token || "");
  return createServer((request, response) => {
    const pathname = new URL(request.url || "/", "http://localhost").pathname;
    if (pathname === "/metrics") {
      if (!expectedToken) {
        jsonResponse(response, 404, { error: "Not found." });
        return;
      }
      if (!tokenMatches(request, expectedToken)) {
        response.setHeader("WWW-Authenticate", "Bearer");
        jsonResponse(response, 401, {
          error: "A valid metrics bearer token is required.",
        });
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(metrics.render());
      return;
    }
    if (pathname === "/healthz" || pathname === "/livez") {
      jsonResponse(response, 200, { status: "ok", service });
      return;
    }
    jsonResponse(response, 404, { error: "Not found." });
  });
}

function jsonResponse(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function tokenMatches(request, expected) {
  const header = String(request.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const supplied = match ? match[1].trim() : "";
  if (!supplied) return false;
  const suppliedHash = createHash("sha256").update(supplied).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return suppliedHash.equals(expectedHash);
}
