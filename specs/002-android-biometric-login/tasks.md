# Tasks: Android biometric sign-in

**Input**: Design documents from `/specs/002-android-biometric-login/`

**Prerequisites**: `plan.md`, `spec.md`, `research.md`, `data-model.md`, `contracts/auth.md`

**Tests**: Required by the feature specification and the Pickaroo project constitution.

**Organization**: Tasks are ordered by the two user stories. Paths below are relative to the separate `Pikaroo` Android repository unless noted.

## Phase 1: Setup

**Purpose**: Add the supported biometric library without changing the production backend contract.

- [x] T001 [P] Add `androidx.biometric:biometric:1.4.0` and update `compileSdk` to 36.1 in `Pikaroo/app/build.gradle.kts`; keep targetSdk unchanged.

## Phase 2: Foundational session and vault

**Purpose**: Provide the secure token primitive and a session representation that cannot silently bypass it.

- [x] T002 [P] [US1] Add unit tests in `Pikaroo/app/src/test/java/com/example/pikaroo/common/preferences/BiometricTokenVaultTest.kt` for encrypted payload encoding, unavailable-key fallback, rotation, removal, and no plaintext token persistence using injectable crypto/key-store seams.
- [x] T003 [P] [US1] Add tests in `Pikaroo/app/src/test/java/com/example/pikaroo/ui/auth/data/SessionRepositoryTest.kt` for access-only biometric sessions, absent persisted refresh tokens, and normal-session backward compatibility.
- [x] T004 [US1] Implement `Pikaroo/app/src/main/java/com/example/pikaroo/common/preferences/BiometricTokenVault.kt` with strong-biometric Keystore AES-GCM, an authenticated `Cipher` preparation API, encrypted refresh-token persistence, and clear/invalidated-key behavior.
- [x] T005 [US1] Extend `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/data/SessionRepository.kt` to persist biometric-gated sessions without a refresh token while retaining existing normal login behavior.
- [x] T006 [US1] Wire the vault into `Pikaroo/app/src/main/java/com/example/pikaroo/common/di/AppContainer.kt` and `Pikaroo/app/src/main/java/com/example/pikaroo/PikarooApp.kt`.

## Phase 3: User Story 1 - Return with biometrics (Priority: P1)

**Goal**: Authenticate the existing account through the backend after successful biometric decryption, and keep the rotated refresh token protected.

**Independent Test**: Enroll a token in the vault, relaunch, complete the biometric CryptoObject prompt, and verify refresh rotation, API-derived roles, and session restoration; cancellation and invalid refresh must fall back safely.

- [x] T007 [P] [US1] Add unit tests in `Pikaroo/app/src/test/java/com/example/pikaroo/ui/auth/data/BiometricSignInCoordinatorTest.kt` for success, token rotation, `me` failure, revoked token, network failure, and no partial session.
- [x] T008 [US1] Add biometric refresh orchestration to `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/viewmodel/LoginViewModel.kt`: decrypt only after prompt success, call `AuthApi.refresh`, persist the rotated token, call `AuthApi.me`, and create an access-only session using API roles/permissions.
- [x] T009 [US1] Update `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/view/LoginView.kt` with a localized biometric login action, `BiometricPrompt.CryptoObject`, cancel/failure handling, and accessible password fallback.
- [x] T010 [US1] Update `Pikaroo/app/src/main/java/com/example/pikaroo/ui/navigation/AppNavigation.kt` so biometric-enabled installations start at login even when access-session data remains persisted.
- [x] T011 [US1] Update `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/data/AuthorizedCalls.kt` so access expiry or unauthorized responses with no ordinary refresh token emit the existing `sessionExpired` event and never refresh silently.
- [ ] T012 [US1] Add an instrumented test in `Pikaroo/app/src/androidTest/java/com/example/pikaroo/ui/auth/BiometricSignInTest.kt` for the enrolled-biometric CryptoObject flow and safe cancellation.

## Phase 4: User Story 2 - Opt into biometric sign-in (Priority: P2)

**Goal**: Let a newly password-authenticated user explicitly enable or skip biometric sign-in.

**Independent Test**: Complete password login, accept or decline the opt-in, then verify the vault/session state and destination in each case.

- [x] T013 [US2] Add opt-in state and start/complete/skip events to `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/model/AuthModel.kt` and `LoginViewModel.kt`; clear any previous account's biometric vault after successful password login.
- [x] T014 [US2] Add a localized opt-in dialog in `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/view/LoginView.kt`; on successful CryptoObject encryption, save the refresh token to the vault, remove its ordinary persisted copy, and continue the authenticated session.
- [x] T015 [US2] Add Spanish and English resource strings for opt-in, sign-in, cancellation, unsupported biometrics, retry, and password fallback under `Pikaroo/app/src/main/res/values*/strings.xml`.
- [x] T016 [US2] Update `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/viewmodel/LogoutViewModel.kt` to clear biometric credentials during explicit sign-out; preserve best-effort server revocation.
- [ ] T017 [US2] Add tests proving skip/cancel preserves ordinary login, successful opt-in removes the stored refresh copy, and password login replaces the prior biometric account.

## Phase 5: Polish and validation

**Purpose**: Verify requirements, security, localization, and stable test execution.

- [x] T018 [P] Review token and biometric flows for accidental logging, account switching, stale rotated credentials, and unsupported/invalidated Keystore keys; add or correct tests.
- [ ] T019 Run Android unit tests and debug/test compilation from `Pikaroo`; run the focused biometric and complete relevant instrumented suites on an enrolled AVD when the disk preflight allows it.
- [x] T020 Update `Pikaroo/docs/PLAN.md` and the API feature docs with the final biometric behavior, lifecycle, limitations, and exact verification evidence.

## Dependencies & Execution Order

- T001 precedes implementation compilation.
- T002 and T003 are written before T004/T005 and validate the foundation.
- T004-T006 establish the vault and access-only session before US1/US2.
- US1 tasks T007-T012 are completed before US2; US2 builds on password login and the same vault/session APIs.
- T018-T020 run after implementation.
- No task changes the backend contract, customer account model, roles, or deployment configuration.
