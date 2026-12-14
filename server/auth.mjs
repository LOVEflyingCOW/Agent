import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import { ApiError } from "./database.mjs";

const scryptParameters = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const sessionCookie = "tandem_session";
const csrfCookie = "tandem_csrf";

/**
 * @param {string | Buffer} password
 * @param {Buffer} salt
 * @param {number} keyLength
 * @param {import("node:crypto").ScryptOptions} options
 * @returns {Promise<Buffer>}
 */
function scrypt(password, salt, keyLength, options) {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

export const registerSchema = z.object({
  displayName: z.string().trim().min(2).max(80),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(12).max(128),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(128),
});

export const loginMfaSchema = z.object({
  challengeToken: z.string().trim().min(32).max(512),
  code: z.string().trim().min(6).max(32),
});

export const reauthenticationSchema = z.object({
  password: z.string().min(1).max(128),
  code: z.string().trim().min(6).max(32).optional(),
});

export const mfaCodeSchema = z.object({
  code: z.string().trim().min(6).max(32),
});

export const workspaceCreateSchema = z.object({
  id: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/)
    .optional(),
  name: z.string().trim().min(1).max(120).default("Workspace"),
  state: z.unknown(),
});

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64, scryptParameters);
  return [
    "scrypt",
    scryptParameters.N,
    scryptParameters.r,
    scryptParameters.p,
    salt.toString("base64url"),
    Buffer.from(derived).toString("base64url"),
  ].join("$");
}

export async function verifyPassword(password, encoded) {
  const parts = typeof encoded === "string" ? encoded.split("$") : [];
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltValue, hashValue] = parts;
  const parameters = {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: scryptParameters.maxmem,
  };
  if (
    !Number.isInteger(parameters.N) ||
    !Number.isInteger(parameters.r) ||
    !Number.isInteger(parameters.p)
  ) {
    return false;
  }

  let expected;
  let actual;
  try {
    expected = Buffer.from(hashValue, "base64url");
    actual = Buffer.from(
      await scrypt(password, Buffer.from(saltValue, "base64url"), expected.length, parameters),
    );
  } catch {
    return false;
  }
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function createSessionTokens() {
  return {
    sessionToken: randomBytes(32).toString("base64url"),
    csrfToken: randomBytes(24).toString("base64url"),
  };
}

export function hashToken(token) {
  return createHash("sha256").update(String(token), "utf8").digest("hex");
}

export function createSessionExpiry(env = process.env) {
  const hours = clampNumber(env.TANDEM_SESSION_HOURS, 1, 24 * 30, 24 * 7);
  return new Date(Date.now() + hours * 60 * 60 * 1000);
}

export function setAuthCookies(res, tokens, expiry, env = process.env) {
  const secure = cookieSecure(env);
  const maxAge = Math.max(1, Math.floor((expiry.getTime() - Date.now()) / 1000));
  res.append(
    "Set-Cookie",
    serializeCookie(sessionCookie, tokens.sessionToken, {
      httpOnly: true,
      secure,
      sameSite: "Strict",
      path: "/",
      maxAge,
    }),
  );
  res.append(
    "Set-Cookie",
    serializeCookie(csrfCookie, tokens.csrfToken, {
      httpOnly: false,
      secure,
      sameSite: "Strict",
      path: "/",
      maxAge,
    }),
  );
}

export function clearAuthCookies(res, env = process.env) {
  const secure = cookieSecure(env);
  for (const name of [sessionCookie, csrfCookie]) {
    res.append(
      "Set-Cookie",
      serializeCookie(name, "", {
        httpOnly: name === sessionCookie,
        secure,
        sameSite: "Strict",
        path: "/",
        maxAge: 0,
      }),
    );
  }
}

export function readSessionToken(req) {
  return parseCookies(req.headers.cookie)[sessionCookie] || "";
}

export function readCsrfToken(req) {
  return req.get("x-csrf-token") || "";
}

export function requireSession(workspaceStore, publicPaths) {
  return (req, _res, next) => {
    if (isPublicApiPath(normalizeApiPath(req.path), publicPaths)) {
      next();
      return;
    }
    const token = readSessionToken(req);
    if (!token) {
      next(new ApiError(401, "Authentication is required."));
      return;
    }
    const session = workspaceStore.getSession(hashToken(token));
    if (!session) {
      next(new ApiError(401, "The session is invalid or has expired."));
      return;
    }
    req.auth = {
      sessionHash: hashToken(token),
      user: {
        id: session.userId,
        email: session.email,
        displayName: session.displayName,
      },
      session: {
        id: session.id,
        csrfHash: session.csrfHash,
        expiresAt: session.expiresAt,
        mfaVerifiedAt: session.mfaVerifiedAt || null,
        reauthenticatedAt: session.reauthenticatedAt || null,
      },
    };
    next();
  };
}

export function requireCsrf(req, _res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    next();
    return;
  }
  const normalizedPath = normalizeApiPath(req.path);
  if (
    normalizedPath === "/auth/login" ||
    normalizedPath === "/auth/login/mfa" ||
    normalizedPath === "/auth/register"
  ) {
    next();
    return;
  }
  const supplied = readCsrfToken(req);
  if (!supplied || !req.auth) {
    next(new ApiError(403, "A valid CSRF token is required."));
    return;
  }
  const suppliedHash = Buffer.from(hashToken(supplied), "hex");
  const expectedHash = Buffer.from(req.auth.session.csrfHash, "hex");
  if (
    suppliedHash.length !== expectedHash.length ||
    !timingSafeEqual(suppliedHash, expectedHash)
  ) {
    next(new ApiError(403, "The CSRF token is invalid."));
    return;
  }
  next();
}

export function requireRecentReauthentication(env = process.env) {
  const maxAgeSeconds = clampNumber(
    env.TANDEM_REAUTH_WINDOW_SECONDS,
    60,
    3_600,
    600,
  );
  return (req, _res, next) => {
    const reauthenticatedAt = Date.parse(
      req.auth?.session?.reauthenticatedAt || "",
    );
    if (
      Number.isFinite(reauthenticatedAt) &&
      Date.now() - reauthenticatedAt <= maxAgeSeconds * 1000
    ) {
      next();
      return;
    }
    next(
      new ApiError(
        403,
        "Recent re-authentication is required for this identity operation.",
        {
          reason: "reauthentication_required",
          maxAgeSeconds,
        },
      ),
    );
  };
}

export function requireWorkspaceAccess(workspaceStore) {
  return (req, _res, next) => {
    const workspaceId = String(req.get("x-workspace-id") || "");
    if (!workspaceId) {
      next();
      return;
    }
    try {
      const membership = workspaceStore.getWorkspaceMembership(
        workspaceId,
        req.auth?.user?.id,
      );
      if (!membership) {
        next(new ApiError(404, "Workspace not found."));
        return;
      }
      req.workspaceAccess = membership;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function workspaceAuthHeaders(req) {
  const sessionToken = readSessionToken(req);
  const csrfToken = readCsrfToken(req);
  return {
    ...(sessionToken ? { Cookie: `${sessionCookie}=${sessionToken}` } : {}),
    ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
    "x-workspace-id": String(req.get("x-workspace-id") || ""),
  };
}

export function requireOwner(req, _res, next) {
  if (req.workspaceAccess?.role !== "owner") {
    next(new ApiError(403, "Workspace owner access is required."));
    return;
  }
  next();
}

export function requestMetadata(req) {
  return {
    userAgent: String(req.get("user-agent") || "").slice(0, 500),
    ipAddress: String(req.ip || req.socket?.remoteAddress || "").slice(0, 120),
    requestId: req.requestId,
  };
}

export function setNoStore(res) {
  res.setHeader("Cache-Control", "no-store");
}

function isPublicApiPath(pathname, publicPaths) {
  return publicPaths.some(
    (candidate) =>
      pathname === candidate ||
      (candidate.endsWith("/*") && pathname.startsWith(candidate.slice(0, -1))),
  );
}

function normalizeApiPath(pathname) {
  const normalized = String(pathname || "");
  if (normalized === "/api/v1") return "/";
  if (normalized.startsWith("/api/v1/")) return normalized.slice(7);
  if (normalized === "/api") return "/";
  if (normalized.startsWith("/api/")) return normalized.slice(4);
  return normalized;
}

function parseCookies(header) {
  if (typeof header !== "string" || !header) return {};
  const cookies = {};
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    const rawValue = part.slice(separator + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

function serializeCookie(name, value, options) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
  parts.push(`Path=${options.path || "/"}`);
  parts.push(`SameSite=${options.sameSite || "Strict"}`);
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

function cookieSecure(env) {
  const configured = String(env.TANDEM_COOKIE_SECURE || "").toLowerCase();
  if (configured === "true" || configured === "1") return true;
  if (configured === "false" || configured === "0") return false;
  return env.NODE_ENV === "production";
}

function clampNumber(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
