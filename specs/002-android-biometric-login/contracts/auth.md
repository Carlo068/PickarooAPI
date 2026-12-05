# Authentication Contract: Biometric sign-in

This feature does not change the shared GraphQL schema or server behavior. It consumes the existing contract:

1. Call `refreshToken(token: String!)` with the decrypted refresh token after successful biometric authorization.
2. Persist the rotated `AuthPayload.refreshToken` in the biometric-protected vault before continuing.
3. Call `me` with the returned access token as an explicit per-operation `Authorization` header to retrieve the authoritative user, role assignments, and permissions. This must take precedence over any stale persisted session header.
4. Build the local session from the API response. Never infer or grant roles from local biometric metadata.
5. On explicit sign-out, call existing `logout` best-effort and clear both session and biometric vault.

Errors:

- Invalid/expired/revoked refresh token: clear the biometric vault and use the existing password sign-in fallback.
- Network/server failure: retain ciphertext for retry; do not create a partial session.
- `me` failure after refresh rotation: keep the newly rotated token encrypted, but do not mark the user signed in.

The exact field and operation definitions remain in `PickarooAPI/schema/api.graphql`; Android's generated schema and operation files are not changed by this feature.
