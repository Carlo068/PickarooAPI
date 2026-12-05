# Research: Android biometric sign-in

## Decisions

### 1. Use AndroidX Biometric with `CryptoObject`

- **Decision**: Use the stable `androidx.biometric:biometric:1.4.0` artifact and `BiometricPrompt` with `BIOMETRIC_STRONG` plus a `Cipher` wrapped in `CryptoObject`.
- **Evidence**: Android's current [Biometric library release page](https://developer.android.com/jetpack/androidx/releases/biometric) lists 1.4.0 as stable (December 2, 2026). The [BiometricPrompt API reference](https://developer.android.com/reference/androidx/biometric/BiometricPrompt) documents activity-hosted prompts and CryptoObject authentication. The [Android biometric authentication guide](https://developer.android.com/identity/sign-in/biometric-auth) documents the Keystore cryptographic flow.
- **Compatibility**: The 1.4.0 AAR metadata requires `compileSdk` 36.1. The Android project already has API 36.1 installed and AGP 9.1.0; update `compileSdk` to 36.1 without changing `targetSdk`.

### 2. Protect only the rotating refresh token

- **Decision**: Use an Android Keystore AES-GCM key requiring strong biometric authorization and store ciphertext/IV in app-private preferences. Do not store the password, biometric sample, or raw refresh token in the vault preferences.
- **Rotation**: PickarooAPI returns a new refresh token when the existing `refreshToken` mutation succeeds. The app must encrypt and persist that new token before it considers biometric sign-in complete.
- **Authorization window**: Use a 60-second Keystore authorization validity after the CryptoObject prompt so the same authenticated operation can persist the token returned by the network exchange. The app still prompts explicitly before decrypting on every biometric sign-in. The ordinary persisted session never keeps a refresh-token copy in biometric mode.

### 3. Reuse current API and identity behavior

- **Decision**: No GraphQL schema or microservice change. Call `refreshToken(token:)`, then `me`, and build the authenticated session from returned API data.
- **Evidence**: `PickarooAPI/schema/api.graphql` defines `refreshToken` and the `me` query. `Pikaroo/app/src/main/java/com/example/pikaroo/common/network/GraphQlAuthApi.kt` already maps refresh responses; `AuthApi.me` already returns user, roles, and permissions.

### 4. Use existing session-expired navigation

- **Decision**: When an opted-in session lacks a persisted refresh token and its access token expires or is rejected, `AuthorizedCalls` clears the local access session and emits `sessionExpired`; `AppNavigation` routes to the login screen where biometrics or password can be used.
- **Evidence**: `AuthorizedCalls.sessionExpired` is already collected by `AppNavigation` and routes to login. This prevents silent refresh from bypassing the biometric gate.

## Alternatives Rejected

- Store the refresh token in the existing transparent encrypted preferences: rejected because an ordinary app session could refresh without biometric authorization.
- Store the password: rejected because a refresh token and server-owned refresh flow already exist.
- Add a separate backend biometric endpoint or device identity: rejected because the existing shared refresh contract is sufficient and avoids expanding server security surface.
- Use a third-party authentication service: rejected because it adds cost, another identity source, and is unnecessary for the existing backend contract.
