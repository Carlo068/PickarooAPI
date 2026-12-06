# Research: Pickaroo Password Recovery

## Decisions

### Reuse the current account and email boundary

- **Decision**: Implement request and redemption in the existing Mongo-backed auth subgraph. Send through `sendTransactionalEmail` and construct the recovery URL from `CUSTOMER_WEB_URL`.
- **Rationale**: The existing API already owns the user record, password hashing, Resend configuration, customer email origin, and email-verification flow. A separate service would add deployment and failure modes without a demonstrated need.
- **Alternatives considered**: A new recovery microservice was rejected because it would split credential ownership and duplicate the existing transactional-email boundary.

### Store an opaque one-time credential as a digest

- **Decision**: Generate 32 random bytes, encode as base64url, persist only a SHA-256 digest and a 30-minute expiry in dedicated password-reset fields, and compare through an atomic MongoDB conditional update when redeeming.
- **Rationale**: A database read cannot reveal a usable reset link. A conditional update provides single-use semantics under concurrent redemptions. Separate fields prevent reuse of email-verification tokens for a different security purpose.
- **Alternatives considered**: Plaintext token storage was rejected; reusing email-verification fields was rejected because it could make one credential satisfy two distinct actions.

### Preserve privacy while limiting abuse

- **Decision**: Return a constant generic result for all validly shaped request emails. Apply Redis limits of 3 requests per hour by IP and normalized-email digest; limit redemption to 10 attempts per hour by IP and 5 per hour by token digest. Do not include email or token values in keys or logs.
- **Rationale**: This matches the existing API's account-enumeration protection and uses its existing Redis-backed auth throttling pattern.
- **Alternatives considered**: Returning “email not found” or including account state was rejected because it enables enumeration. Adding a new limiter service was rejected because Redis is already the shared limiter/session store.

### Revoke existing sessions without a login race

- **Decision**: Before revoking, set a short-lived per-user Redis reset gate with NX semantics. While it exists, authenticated session checks deny the account and login/refresh refuse to issue sessions. Revoke the account's refresh families and JWT sessions using `revokeUserSessions`, then conditionally update the password and consume the token in MongoDB. Always release the gate in `finally`; give the gate a bounded TTL as crash recovery.
- **Rationale**: The current session registry supports full revocation, but MongoDB and Redis do not share a transaction. The gate prevents a login or refresh from creating a fresh session between revocation and password persistence. If revocation fails, leave the password and token unchanged; if the Mongo update fails after revocation, the user may retry the still-valid link after the gate clears.
- **Alternatives considered**: Updating Mongo first and revoking later was rejected because a Redis failure would leave old sessions active. Reusing the account-inactive marker was rejected because password recovery is not account deactivation and needs its own bounded lifecycle.

### Keep email delivery response generic and independent of account lookup

- **Decision**: Keep response status, shape, and copy identical for unknown, inactive, unverified, and eligible addresses. Catch provider failures and log only a fixed non-sensitive delivery warning. The email includes Spanish and English instructions, the 30-minute expiry, and a link to the configured trusted web origin.
- **Rationale**: The public result must not expose account lookup or Resend details. Bilingual content avoids needing a language preference on the account record.
- **Alternatives considered**: Logging provider response bodies or token-bearing URLs was rejected due to secret exposure. A new mail queue was not selected for this feature because the existing integration currently sends transactional verification synchronously and queue reliability is not a prerequisite in the current architecture.

## Open Risks

- Response wording and HTTP/GraphQL error mapping must remain generic even when rate-limited or when delivery is unavailable.
- Reset links contain a one-time credential in the URL fragment (`#token=…`), which browsers do not send in HTTP requests or Referer headers. The web route must read it once, remove it from browser history promptly, set a no-referrer policy, and avoid analytics until the URL is scrubbed. Android app links must retain a safe web fallback.
- Redis and MongoDB cannot commit atomically; the short-lived reset gate and retryable token are required for safe partial failure.
