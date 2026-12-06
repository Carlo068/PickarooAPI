# Data Model: Pickaroo Password Recovery

## Existing Entity: Pickaroo User

The current MongoDB user remains the sole identity record for web and Android.

| Field | Type | Constraint / lifecycle |
|---|---|---|
| `passwordResetTokenHash` | optional string, hidden from normal projections | Exactly 64 lowercase hexadecimal characters (SHA-256 digest); set only with expiry; unset on successful redemption or new request replacement |
| `passwordResetExpiresAt` | optional date, hidden from normal projections | Set only with the digest; 30-minute lifetime; must be in the future to redeem |

The existing password hash remains protected and uses the current scrypt format. Reset does not change email, verification, role, branch assignments, or account status.

## Transient Redis State

| Key | Value | Lifetime / purpose |
|---|---|---|
| `auth-reset-rate:ip:<digest>` | request count | Rate-limit by source IP; expires with its configured window |
| `auth-reset-rate:email:<digest>` | request count | Rate-limit by normalized-email digest without retaining an email in the key |
| `auth-reset-rate:token:<digest>` | redemption count | Bound token-redemption attempts without storing the raw token |
| `auth-reset-pending:<userId>` | random operation nonce | Short-lived NX gate; blocks protected session checks, new login, and refresh while sessions are revoked and password is changed |

## Lifecycle

1. Normalize email; apply IP and email-digest limits; query an eligible account.
2. If eligible, replace the stored token digest and expiry, then send the raw token only through the email adapter. Regardless of lookup or delivery outcome, return the same public confirmation.
3. On redemption, validate token shape and rate limit by token digest; find the matching unexpired token.
4. Acquire the account reset gate, recheck the token, revoke all existing access sessions and refresh families, then atomically match the current token and expiry while setting the new password hash and unsetting reset fields.
5. Release the reset gate in all completion paths. A failed MongoDB update leaves the token available for retry; already-revoked sessions remain revoked.
