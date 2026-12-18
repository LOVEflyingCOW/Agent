# Identity and Tenancy Boundaries

## Status

Completed on 2026-12-10 as production-hardening backlog item 19.

The implemented identity slice is a local workspace identity system with
owner/viewer membership. It is not an enterprise identity provider or a
complete multi-tenant isolation proof.

## Implementation

Authentication and membership behavior is implemented in
[server/auth.mjs](../../server/auth.mjs), [server/mfa.mjs](../../server/mfa.mjs),
and the store and API layers in [server/database.mjs](../../server/database.mjs)
and [server/app.mjs](../../server/app.mjs).

The current identity path includes:

- opaque server sessions stored server-side;
- HttpOnly session cookie handling;
- CSRF validation for mutations;
- owner and viewer workspace memberships;
- workspace membership checks on every scoped request;
- TOTP MFA using RFC 6238, SHA-1, six digits, and a 30-second step;
- ten recovery codes by default;
- single-use TOTP step handling;
- challenge lockout after five failed attempts;
- recent reauthentication for sensitive actions;
- session revocation and account audit events;
- mandatory MFA encryption key in production.

The `x-workspace-id` header is a tenant resource selector. It is not a bearer
credential and cannot authorize a user without a valid session and membership.

## Accepted Limits

- Email verification and email delivery are not implemented.
- Password-reset delivery is not implemented.
- Invitation delivery and account-recovery workflows are not implemented.
- External identity providers, SSO, OIDC, SAML, and enterprise federation are
  not implemented.
- Only owner and viewer memberships exist.
- SQLite remains the single-host identity and workspace authority.
- Rate-limit and admission records are bounded by the current database and
  deployment model.
- The system does not claim isolation against a compromised host process or
  database operator.

## Alternatives Considered

| Alternative | Benefit | Cost or risk | Decision |
| --- | --- | --- | --- |
| Browser-stored bearer token | Simple client integration | Higher exposure and revocation complexity | Rejected |
| External IdP for the first slice | Familiar enterprise login | Redirects, provider configuration, recovery, and account-linking complexity | Deferred |
| JWT-only sessions | Stateless verification | Harder immediate revocation and no central server-session record | Rejected |
| Opaque server sessions with CSRF and local MFA | Revocable, auditable, and implementable in the current server | Still requires later recovery and federation work | Chosen |

## Defects Learned

- A workspace identifier was initially easy to mistake for an authorization
  credential. Membership verification is the authority.
- Viewer controls must be hidden or disabled in the client while the server
  remains the final decision point.
- TOTP enrollment needs encryption at rest and a production key requirement.
- A TOTP code can be replayed within its time step unless it is recorded as
  consumed.
- Recovery codes need one-time semantics and challenge failure limits.
- Session revocation must invalidate the server-side session, not only clear
  the browser cookie.

## Verified Evidence

Identity coverage is exercised by the API and MFA tests, including the RFC
TOTP vector, encryption integrity, challenge lockout, recovery-code login,
single-use steps, reauthentication, session revocation, and account audit
events. Aggregate evidence:

```text
npm.cmd run verify
Server static checks passed
Backend: 165 discovered, 156 passed, 0 failed, 9 environment-gated tests skipped
Frontend: 5 files, 26 tests passed
Production build passed
```

The browser E2E also uses the production HTTP server for registration, session
restoration, workspace access, and workflow actions.

## Mocked Evidence

Email delivery, external IdPs, and password-reset delivery are not mocked
features because they are not implemented. Test fixtures exercise local
identity state without claiming an external identity provider exists.

## Blocked or Unverified Evidence

- No email verification or password-reset delivery test exists.
- No enterprise SSO or federation test exists.
- No multi-host identity consistency or database failover test exists.
- No full tenant-isolation audit or penetration test is recorded.

## Explicit Non-Claims

- This is not enterprise identity.
- This is not full multi-tenant SaaS isolation.
- MFA support is not a substitute for account recovery and email ownership
  verification.
- A passing local test does not prove protection against a compromised host or
  operator.
