# Implementation Plan: Android biometric sign-in

**Branch**: `feature/pic-102-android-biometric` | **Date**: 2026-12-05 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/002-android-biometric-login/spec.md`

## Summary

Implement optional biometric re-entry for the existing shared Pickaroo account. Android will opt in after password sign-in, protect only the rotating refresh token with an Android Keystore AES-GCM key requiring a strong biometric through `BiometricPrompt.CryptoObject`, then use PickarooAPI's existing `refreshToken` and `me` operations to restore authoritative account, role, and permission data. When biometric mode is enabled, the refresh token is removed from the normal persisted session so a restart or token expiry cannot bypass the biometric gate. No backend schema, database, microservice, web, or account model change is needed.

## Technical Context

**Language/Version**: Kotlin 2.2.10, Android SDK, Jetpack Compose

**Primary Dependencies**: Existing AndroidX Activity/AppCompat and lifecycle; AndroidX Biometric 1.4.0 stable. Use `BiometricPrompt` / `CryptoObject` APIs that work with the current `AppCompatActivity`.

**Storage**: Non-exportable AES key in Android Keystore; AES-GCM ciphertext and IV in app-private preferences. Store no biometric data or password. Standard session persistence remains as-is for users who do not opt in.

**Testing**: JUnit unit tests, existing Android instrumented Compose suite, Android Keystore/CryptoObject emulator test. Use the existing Android test runner and host-space preflight.

**Target Platform**: Android minSdk 24, compileSdk 36.1, targetSdk 35. Keep the production PickarooAPI GraphQL gateway as the only authentication backend.

**Project Type**: Native Android app; implementation repository is `Pikaroo`, with this spec in the API repository to keep the cross-project planning source centralized.

**Performance Goals**: No additional network request during password login unless user opts into biometrics. Returning biometric sign-in performs one refresh and one `me` request; no request is made before the user authenticates.

**Constraints**: Strong biometrics only for cryptographic operations. Keep password sign-in available. Never persist the biometric-mode refresh token in the ordinary session store. If the access token expires while the app is active, use the existing session-expired route and require biometric or password sign-in again rather than refreshing without biometric authorization. A short 60-second Keystore authorization window is used only to store the token rotated by the same refresh transaction after a successful prompt.

**Scale/Scope**: One biometric account per app installation; Android only; no change to web, API schema, or backend services.

## Constitution Check

- **Service boundaries/shared contract**: PASS. Reuse `refreshToken` and `me`; no new service or schema change.
- **Identity and authorization**: PASS. Same email account; user, roles, and permissions come from PickarooAPI after refresh; backend remains authoritative.
- **Security/privacy**: PASS. Token is protected at rest by Android Keystore and a biometric cryptographic prompt; no password or biometric data is stored or logged.
- **Unified journeys/accessibility**: PASS. Spanish and English controls, password fallback, and screen-reader labels are included.
- **Verification**: PASS with a specific emulator dependency; unit tests can run locally, but CryptoObject behavior must also be verified on a fingerprint-enrolled AVD.

## Design Decisions

1. **Use a biometric-gated session instead of an ordinary persistent session.** When the user opts in, the standard session retains the short-lived access token and role data but removes its persisted refresh token. The encrypted vault is the only persisted refresh-token copy. On a process restart the app routes to login and requires the biometric prompt; on access-token expiry the existing global session-expired flow returns to login.
2. **Refresh then fetch identity.** PickarooAPI's `refreshToken` response contains rotated tokens. The app first stores the new refresh token back into the biometric vault, then calls `me` with the new access token, and saves the returned user/roles/permissions in the biometric-gated session.
3. **Fail closed for invalid credentials, open for network failures.** Invalid/revoked tokens or an invalidated Keystore key clear the biometric credential and leave password login available. Network failures keep the ciphertext for retry and do not create a partial session.
4. **One protected credential per installation.** Successful password login clears any prior biometric credential before optionally offering to enroll the newly authenticated account. Explicit logout clears the vault as well as the standard session.

## Project Structure

### Documentation (this feature)

```text
specs/002-android-biometric-login/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/auth.md
├── checklists/requirements.md
├── checklists/security.md
└── tasks.md
```

### Source Code (implementation in `Pikaroo` repository)

```text
Pikaroo/app/
├── build.gradle.kts
├── src/main/java/com/example/pikaroo/
│   ├── common/di/AppContainer.kt
│   ├── common/preferences/BiometricTokenVault.kt
│   ├── ui/auth/data/SessionRepository.kt
│   ├── ui/auth/data/AuthorizedCalls.kt
│   ├── ui/auth/model/AuthModel.kt
│   ├── ui/auth/view/LoginView.kt
│   ├── ui/auth/viewmodel/LoginViewModel.kt
│   ├── ui/auth/viewmodel/LogoutViewModel.kt
│   └── ui/navigation/AppNavigation.kt
└── src/test/java/com/example/pikaroo/
    ├── common/preferences/BiometricTokenVaultTest.kt
    ├── ui/auth/data/SessionRepositoryTest.kt
    └── ui/auth/viewmodel/BiometricSignInTest.kt
```

**Structure Decision**: Modify the existing Android auth, session, dependency container, and navigation paths. Keep the implementation isolated to the Android repository; this API repository stores planning artifacts only.
