import { schemaRef, jsonResponse, errorResponse, requestIdHeader, accountWriteSecurity } from "../helpers.mjs";

export const systemAuthPaths = {
  "/health/live": {
    get: {
      tags: ["System"],
      operationId: "getLiveness",
      summary: "Check process liveness",
      responses: {
        200: jsonResponse(
          schemaRef("LivenessResponse"),
          "The process can serve HTTP requests.",
          {
            ok: true,
            status: "live",
            requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
            timestamp: "2026-12-10T08:00:00.000Z",
          },
        ),
      },
    },
  },
  "/health": {
    get: {
      tags: ["System"],
      operationId: "getReadiness",
      summary: "Check dependency and schema readiness",
      responses: {
        200: jsonResponse(
          schemaRef("ReadinessResponse"),
          "All required dependencies and migrations are ready.",
          {
            ok: true,
            status: "ready",
            persistence: "sqlite",
            repository: "path-contained",
            isolation: "workspace-directories",
            authentication: "cookie-session",
            mode: "demo",
            provider: {
              mode: "demo",
              provider: "demo",
              model: "demo",
              configured: false,
            },
            checks: { database: "up", schema: "current" },
            schema: { current: true, version: 11 },
            requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
            timestamp: "2026-12-10T08:00:00.000Z",
          },
        ),
        503: jsonResponse(
          schemaRef("ReadinessResponse"),
          "A dependency or migration is not ready.",
          {
            ok: false,
            status: "not_ready",
            persistence: "sqlite",
            repository: "path-contained",
            isolation: "workspace-directories",
            authentication: "cookie-session",
            mode: "demo",
            provider: {
              mode: "demo",
              provider: "demo",
              model: "demo",
              configured: false,
            },
            checks: { database: "down", schema: "stale" },
            schema: { current: false, version: 10, expected: 11 },
            requestId: "8f9f90f5-8a47-42db-bcd7-5d7d1ff34cc1",
            timestamp: "2026-12-10T08:00:00.000Z",
          },
        ),
      },
    },
  },
  "/health/ready": {
    get: {
      tags: ["System"],
      operationId: "getReadinessAlias",
      summary: "Check dependency and schema readiness",
      responses: {
        200: jsonResponse(
          schemaRef("ReadinessResponse"),
          "All required dependencies and migrations are ready.",
        ),
        503: jsonResponse(
          schemaRef("ReadinessResponse"),
          "A dependency or migration is not ready.",
        ),
      },
    },
  },
  "/openapi.json": {
    get: {
      tags: ["System"],
      operationId: "getOpenApiDocument",
      summary: "Download this OpenAPI document",
      responses: {
        200: jsonResponse(
          schemaRef("OpenApiDocument"),
          "OpenAPI 3.1 document.",
          { openapi: "3.1.0", info: { title: "Tandem API" }, paths: {} },
        ),
      },
    },
  },
  "/auth/register": {
    post: {
      tags: ["Authentication"],
      operationId: "registerAccount",
      summary: "Create the first account and establish a session",
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaRef("RegisterRequest") },
        },
      },
      responses: {
        201: jsonResponse(
          schemaRef("AuthResult"),
          "Account and session created.",
        ),
        400: errorResponse("Request validation failed."),
        409: errorResponse("The email address is already registered."),
        413: errorResponse("The JSON body exceeds the server limit."),
      },
    },
  },
  "/auth/login": {
    post: {
      tags: ["Authentication"],
      operationId: "login",
      summary: "Authenticate with email and password",
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaRef("LoginRequest") },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("AuthResult"),
          "A session was established without a second factor.",
        ),
        202: jsonResponse(
          schemaRef("MfaChallengeResponse"),
          "A password was accepted and a short-lived MFA challenge was issued.",
          {
            mfaRequired: true,
            challengeToken: "a-secret-challenge-token-returned-once",
            expiresAt: "2026-12-10T08:05:00.000Z",
          },
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("The credentials are invalid."),
      },
    },
  },
  "/auth/login/mfa": {
    post: {
      tags: ["Authentication"],
      operationId: "completeMfaLogin",
      summary: "Complete a challenged login with TOTP or a recovery code",
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaRef("LoginMfaRequest") },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("AuthResult"),
          "The MFA challenge was consumed and a session was established.",
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("The challenge or second factor is invalid."),
      },
    },
  },
  "/auth/logout": {
    post: {
      tags: ["Authentication"],
      operationId: "logout",
      summary: "Revoke the current session",
      security: [accountWriteSecurity],
      parameters: [requestIdHeader],
      responses: {
        200: jsonResponse(
          schemaRef("LogoutResponse"),
          "The current session was revoked.",
          { loggedOut: true },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("The CSRF token is missing or invalid."),
      },
    },
  },
  "/auth/session": {
    get: {
      tags: ["Authentication"],
      operationId: "getSession",
      summary: "Read the current account, session, MFA, and workspace state",
      security: [{ sessionCookie: [] }],
      parameters: [requestIdHeader],
      responses: {
        200: jsonResponse(
          schemaRef("SessionResponse"),
          "Current authenticated session state.",
        ),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/auth/reauthenticate": {
    post: {
      tags: ["Authentication"],
      operationId: "reauthenticate",
      summary: "Refresh recent-authentication status",
      security: [accountWriteSecurity],
      parameters: [requestIdHeader],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: schemaRef("ReauthenticationRequest"),
          },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("ReauthenticationResponse"),
          "The password and second factor, when configured, were verified.",
          {
            reauthenticatedAt: "2026-12-10T08:00:00.000Z",
            method: "password",
          },
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("Reauthentication failed."),
        403: errorResponse("The CSRF token is missing or invalid."),
      },
    },
  },
  "/auth/mfa": {
    get: {
      tags: ["Authentication"],
      operationId: "getMfaStatus",
      summary: "Read TOTP enrollment state",
      security: [{ sessionCookie: [] }],
      responses: {
        200: jsonResponse(schemaRef("MfaStatus"), "Current TOTP status.", {
          enabled: false,
          enabledAt: null,
          pending: false,
          pendingExpiresAt: null,
        }),
        401: errorResponse("A valid session is required."),
      },
    },
  },
  "/auth/mfa/totp/enroll": {
    post: {
      tags: ["Authentication"],
      operationId: "enrollTotp",
      summary: "Start TOTP enrollment",
      description:
        "Requires recent reauthentication. The returned secret is shown once and is encrypted before persistence.",
      security: [accountWriteSecurity],
      responses: {
        201: jsonResponse(
          schemaRef("TotpEnrollmentResponse"),
          "A pending TOTP secret and provisioning URI.",
          {
            secret: "JBSWY3DPEHPK3PXP",
            otpauthUri:
              "otpauth://totp/Tandem:owner%40example.test?secret=JBSWY3DPEHPK3PXP",
            expiresAt: "2026-12-10T08:10:00.000Z",
          },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Recent reauthentication or CSRF is required."),
      },
    },
  },
  "/auth/mfa/totp/activate": {
    post: {
      tags: ["Authentication"],
      operationId: "activateTotp",
      summary: "Activate pending TOTP and issue recovery codes",
      security: [accountWriteSecurity],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaRef("MfaCodeRequest") },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("MfaActivationResponse"),
          "TOTP is active and recovery codes are returned once.",
          {
            enabled: true,
            recoveryCodes: ["ABCDE-12345", "FGHIJ-67890"],
          },
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("The TOTP code is invalid."),
        403: errorResponse("Recent reauthentication or CSRF is required."),
        409: errorResponse("No unexpired enrollment is pending."),
      },
    },
  },
  "/auth/mfa/recovery-codes/regenerate": {
    post: {
      tags: ["Authentication"],
      operationId: "regenerateRecoveryCodes",
      summary: "Replace all TOTP recovery codes",
      security: [accountWriteSecurity],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaRef("MfaCodeRequest") },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("RecoveryCodesResponse"),
          "The previous recovery codes were invalidated.",
          { recoveryCodes: ["ABCDE-12345", "FGHIJ-67890"] },
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("The TOTP code is invalid or already used."),
        403: errorResponse("Recent reauthentication or CSRF is required."),
        409: errorResponse("TOTP is not enabled."),
      },
    },
  },
  "/auth/mfa/totp/disable": {
    post: {
      tags: ["Authentication"],
      operationId: "disableTotp",
      summary: "Disable TOTP and revoke other sessions",
      security: [accountWriteSecurity],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: schemaRef("MfaCodeRequest") },
        },
      },
      responses: {
        200: jsonResponse(
          schemaRef("MfaDisableResponse"),
          "TOTP was disabled and other sessions were revoked.",
          { enabled: false, revokedSessions: 2 },
        ),
        400: errorResponse("Request validation failed."),
        401: errorResponse("The MFA code is invalid."),
        403: errorResponse("Recent reauthentication or CSRF is required."),
      },
    },
  },
  "/auth/sessions/revoke-others": {
    post: {
      tags: ["Authentication"],
      operationId: "revokeOtherSessions",
      summary: "Revoke every session except the current session",
      security: [accountWriteSecurity],
      responses: {
        200: jsonResponse(
          schemaRef("RevokedSessionsResponse"),
          "Other sessions were revoked.",
          { revokedSessions: 2 },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Recent reauthentication or CSRF is required."),
      },
    },
  },
  "/auth/sessions/revoke-all": {
    post: {
      tags: ["Authentication"],
      operationId: "revokeAllSessions",
      summary: "Revoke every session for the account",
      security: [accountWriteSecurity],
      responses: {
        200: jsonResponse(
          schemaRef("RevokedSessionsResponse"),
          "All sessions were revoked, including the current session.",
          { revokedSessions: 3 },
        ),
        401: errorResponse("A valid session is required."),
        403: errorResponse("Recent reauthentication or CSRF is required."),
      },
    },
  },
};
