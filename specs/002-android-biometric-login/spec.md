# Feature Specification: Android biometric sign-in

**Feature Branch**: `feature/pic-102-android-biometric`

**Created**: 2026-12-05

**Status**: In Progress

**Input**: Jira PIC-102: offer biometric sign-in after a successful password login; protect the rotating refresh token with an Android Keystore key and a biometric cryptographic prompt; on a later sign-in, authenticate, decrypt, call the existing refresh-token operation, and restore the same account without storing a password.

## User Scenarios & Testing

### User Story 1 - Sign in again with biometrics (Priority: P1)

A returning Pickaroo user who previously opted into biometric sign-in can authenticate with an enrolled fingerprint or strong face biometric. Pickaroo uses the protected refresh token with the existing shared API and restores the same account and permitted role modes.

**Why this priority**: It is the primary value of the feature and must preserve the single backend identity used by web and Android.

**Independent Test**: Enable biometrics after a password login, restart the app, authenticate in the system prompt, and verify that the backend refreshes the session and the user reaches the correct role home.

**Acceptance Scenarios**:

1. **Given** an opted-in user with a valid biometric credential and network access, **When** the user authenticates, **Then** the app decrypts the stored refresh token, calls the existing `refreshToken` operation, saves the rotated token securely, and restores the same user and roles.
2. **Given** a user who has not opted in, **When** the app starts, **Then** the current password sign-in flow behaves as it does today.
3. **Given** the biometric prompt is canceled or authentication fails, **When** the prompt closes, **Then** the user can continue with password sign-in and no session is created from the failed attempt.

---

### User Story 2 - Opt into biometric sign-in (Priority: P2)

After a successful password sign-in, a user with supported, enrolled strong biometrics can choose to enable biometric sign-in or skip it. The choice never stores the password.

**Why this priority**: Users must grant explicit consent before the app protects and later uses their refresh token for biometric sign-in.

**Independent Test**: Complete a password login, accept or skip the opt-in, then inspect application storage and verify that only the accepted path creates a biometric-protected refresh credential.

**Acceptance Scenarios**:

1. **Given** a successful password login on a device with eligible enrolled biometrics, **When** the user accepts the opt-in and completes the system prompt, **Then** the refresh token is stored in a form that requires biometric authorization for cryptographic use.
2. **Given** the opt-in is shown, **When** the user skips or cancels it, **Then** the password session continues and biometric sign-in remains disabled.
3. **Given** the device has no supported hardware or enrolled strong biometric, **When** the user signs in, **Then** the app omits the biometric option and password sign-in remains available.

### Edge Cases

- The backend rejects an expired, revoked, or rotated refresh token: discard the unusable biometric credential and return the user to password sign-in with a safe message.
- Biometric enrollment changes and invalidates the Keystore key: discard the unusable credential and fall back to password sign-in.
- The network is unavailable after biometric authentication: do not mark the user signed in; retain the credential only if its encrypted state remains valid and offer password/retry paths.
- The user signs out: revoke the backend refresh token best-effort and remove the local biometric credential so it cannot silently sign in again.
- The backend rotates a refresh token: replace the protected credential atomically; never leave a stale refresh token as the only biometric credential.
- Password-based sign-in with a different account replaces or removes the existing device biometric credential so one account cannot unexpectedly sign back in.

## Requirements

### Functional Requirements

- **FR-001**: The app MUST offer biometric sign-in only after a successful password sign-in and explicit user opt-in.
- **FR-002**: The app MUST use the existing PickarooAPI account and `refreshToken` operation; it MUST NOT create a second account, use a client-specific identity, or change backend roles.
- **FR-003**: The app MUST protect the refresh token with an Android Keystore key requiring biometric authorization through a cryptographic prompt; the password MUST NOT be stored.
- **FR-004**: The app MUST require a successful biometric authorization before decrypting and using the protected refresh token.
- **FR-005**: On successful refresh, the app MUST persist the newly rotated refresh token in the protected form before treating biometric sign-in as complete.
- **FR-006**: Biometric sign-in MUST restore the backend user, role assignments, and permissions from the API response rather than trusting locally supplied role values.
- **FR-007**: The app MUST keep password login available when the user declines, cancels, cannot use biometrics, or encounters a recoverable biometric/API error.
- **FR-008**: A failed, expired, revoked, or invalidated biometric credential MUST be removed before fallback so the app does not repeatedly attempt an unusable secret.
- **FR-009**: The app MUST prevent a persisted ordinary session from bypassing biometric authorization after the user has opted in.
- **FR-010**: Sign-out MUST clear the biometric credential locally in addition to the normal local session cleanup.
- **FR-011**: Biometric and fallback controls MUST be localized in Spanish and English and remain accessible by touch, screen reader, and keyboard navigation where applicable.
- **FR-012**: No biometric data, password, access token, or refresh token may be written to logs or analytics.

### Key Entities

- **Biometric credential**: An encrypted refresh token plus the metadata required to find its ciphertext and associated account; the encryption key remains non-exportable in Android Keystore.
- **Authenticated session**: The API-issued access token, refresh token, user, role assignments, and permissions for one shared Pickaroo account.

## Success Criteria

### Measurable Outcomes

- **SC-001**: 100% of opted-in biometric sign-ins require a successful system biometric prompt before the protected refresh token is decrypted.
- **SC-002**: 100% of successful token rotations replace the biometric-protected refresh token; no stale value remains as the active credential.
- **SC-003**: A declined, canceled, unavailable, or failed biometric flow always leaves password sign-in usable without creating a partial authenticated session.
- **SC-004**: Unit and instrumented tests cover opt-in, successful refresh, token rotation, cancellation, invalid credentials, unavailable biometrics, and sign-out cleanup.
- **SC-005**: The same backend user and role assignments are restored; no duplicate account or client-side role grant is introduced.

## Assumptions

- PickarooAPI already exposes the shared GraphQL `refreshToken` operation and rotates refresh tokens; this feature does not require a schema change.
- The Android app supports Spanish and English and uses the same account and role model as web.
- Biometric sign-in requires an eligible strong biometric supported by Android Keystore cryptographic operations; weaker modalities fall back to password.
- Ordinary persisted session data must not provide a path around the biometric gate once the user opts in.
- A valid network connection is required to exchange the refresh token for a new backend session.
