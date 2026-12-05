# Data Model: Android biometric sign-in

## BiometricCredential

Stored in Android app-private preferences:

- `ciphertext`: authenticated AES-GCM encryption of the refresh token.
- `iv`: AES-GCM initialization vector required to decrypt the ciphertext.
- `enabled`: Boolean indicating that the user opted in and ciphertext is available.

Encryption key:

- Non-exportable AES key held in Android Keystore.
- Requires a strong biometric authorization through a `BiometricPrompt.CryptoObject`.
- Invalidated if biometric enrollment changes; an invalid key causes the vault to be cleared and password fallback shown.

No plaintext refresh token, password, biometric sample, or role grant is stored in vault preferences.

## AuthenticatedSession

The existing session data contains access token, refresh token, user, roles, permissions, and selected role mode. In biometric mode:

- The persisted session contains access token, user, roles, permissions, and selected mode.
- The persisted `refreshToken` field is removed; the in-memory session also exposes no refresh token to ordinary automatic-refresh code.
- In the active process, the repository retains the rotated token in a private revocation-only cache so explicit sign-out can revoke it. The normal session model exposes an empty refresh-token field in biometric mode.
- The only persisted refresh-token copy is `BiometricCredential.ciphertext`.
- After biometric refresh and `me`, session identity and permissions come from the API response.

## Lifecycle

`password login → optional enrollment → persist protected refresh credential → access-only session → app restart/access expiry → biometric prompt → decrypt → refresh rotation → re-encrypt rotated token → me → access-only session`.

Explicit sign-out removes both local session and biometric credential. A failed network exchange does not create a session; a revoked credential is removed.
