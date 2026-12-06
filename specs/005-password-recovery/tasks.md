# Tasks: Pickaroo Password Recovery

**Input**: Design documents from `specs/005-password-recovery/`

**Prerequisites**: `plan.md`, `spec.md`, `research.md`, `data-model.md`, and `contracts/password-recovery.graphql`

**Tests**: Required by the feature specification; add tests before the corresponding implementation and confirm they fail for the missing behavior.

**Organization**: Tasks are grouped by user story and ordered by dependency. The API contract and server ship before the client PRs.

## Format: `[ID] [P?] [Story?] Description`

- **[P]**: Parallelizable task in different files with no incomplete dependency.
- **[Story]**: User-story traceability label.
- Paths are relative to the repository named in the task.

## Phase 1: Setup

**Purpose**: Create isolated, remote-main worktrees for every affected repository without disturbing existing local copies.

- [x] T001 Create `feature/pic-141-password-recovery` worktrees from each repository's current `origin/main` for `PickarooAPI`, `PickarooFrontend`, and `Pikaroo`; leave pre-existing dirty worktrees untouched.

## Phase 2: Foundational

**Purpose**: Define and validate the shared API contract and persistent reset state before the request and redemption stories.

- [x] T002 Add failing GraphQL contract tests for `requestPasswordRecovery` and `resetPassword` in `services/mongoAPI/test/domain/password-recovery-contract.test.js` and verify the public request result shape does not encode account lookup status.
- [x] T003 Add hidden `passwordResetTokenHash` and `passwordResetExpiresAt` fields to `services/mongoAPI/src/infrastructure/models/user.js`; cite `data-model.md` and `PickarooUser.passwordResetTokenHash` plus `PickarooUser.passwordResetExpiresAt`.
- [x] T004 Add the two mutation operations and `PasswordRecoveryRequestResult` to `services/mongoAPI/src/schema.graphql`, matching `contracts/password-recovery.graphql`, then regenerate `schema/api.graphql` with the supported schema build script.

## Phase 3: User Story 1 - Request recovery without leaking account existence (Priority: P1)

**Goal**: The user can request a reset message for the existing shared account and receives a neutral confirmation.

**Independent Test**: With stubbed email delivery, compare known, unknown, inactive, and unverified account responses and confirm only eligible accounts receive a message.

### Tests for User Story 1

- [x] T005 [P] [US1] Add API tests for normalized email, identical responses, delivery to existing active accounts including unverified ones, no delivery to inactive/unknown accounts, provider failure, IP/email rate limits, and token replacement in `services/mongoAPI/test/infrastructure/password-recovery-resolvers.test.js`.

### Implementation for User Story 1

- [x] T006 [US1] Implement request token generation, SHA-256 storage, 30-minute expiry, IP/email-digest throttling, and a generic response in `services/mongoAPI/src/infrastructure/password-recovery-resolvers.js`; cite `data-model.md` and both `PickarooUser.passwordResetTokenHash` and `PickarooUser.passwordResetExpiresAt`.
- [x] T007 [P] [US1] Add a bilingual branded recovery email builder using the configured `CUSTOMER_WEB_URL` in `services/mongoAPI/src/infrastructure/password-reset-email-template.js` and cover token escaping/link origin in `services/mongoAPI/test/infrastructure/password-reset-email-template.test.js`.
- [x] T008 [US1] Record a safe password-recovery-request event in the existing audit/security event path without storing a raw token, password, or account-existence result in `services/mongoAPI/src/infrastructure/password-recovery-resolvers.js` and `services/mongoAPI/src/infrastructure/security-events.js`.

## Phase 4: User Story 2 - Redeem once and revoke previous sessions (Priority: P1)

**Goal**: A valid recovery link changes the same account password once and invalidates every old session.

**Independent Test**: Redeem a controlled token; confirm one success, concurrent/replay/expired failures, and rejection of old access and refresh credentials.

### Tests for User Story 2

- [x] T009 [P] [US2] Add tests for expiry, replay, concurrent redemption, token/IP limits in FR-014, Redis failure, session-gate behavior, and old-session rejection in `services/mongoAPI/test/infrastructure/password-recovery-resolvers.test.js` and `services/mongoAPI/test/infrastructure/session-access.test.js`.

### Implementation for User Story 2

- [x] T010 [US2] Add a bounded per-user password-reset gate to `services/mongoAPI/src/infrastructure/session-access.js` and `services/mongoAPI/src/auth.js`; deny protected session checks, login, and refresh while the gate is held, without altering role or store access.
- [x] T011 [US2] Implement token-shape/expiry checks, gate acquisition, session-family revocation through `revokeUserSessions`, and one atomic MongoDB password-hash update plus token consumption in `services/mongoAPI/src/infrastructure/password-recovery-resolvers.js`.
- [x] T012 [US2] Add safe audit events for successful recovery and failed redemption in `services/mongoAPI/src/infrastructure/password-recovery-resolvers.js` and `services/mongoAPI/src/infrastructure/security-events.js`; assert logs and event payloads contain no raw token or password.

## Phase 5: User Story 3 - Complete recovery in web and Android (Priority: P2)

**Goal**: The same recovery journey is available in Spanish and English on both clients, with the web link as a safe Android fallback.

**Independent Test**: Request and redeem a link from web and Android, then sign in on both with the new password; exercise loading, invalid, expired, throttled, and network-error states.

### Tests for User Story 3

- [ ] T013 [P] [US3] Add web tests for neutral request confirmation, fragment-token URL scrubbing/no-referrer, password confirmation, expiry, and localization in `PickarooFrontend/src/pages/LoginPage.test.tsx` and the reset-route tests.
- [ ] T014 [P] [US3] Add Android ViewModel/UI tests for generic confirmation, request failures, link redemption, validation, expiry, and Spanish/English copy in `Pikaroo/app/src/test/java/com/example/pikaroo/ui/auth/`.

### Implementation for User Story 3

- [ ] T015 [US3] Replace the inert recovery click target with a request form and add the browser reset route using the shared GraphQL operations in `PickarooFrontend/src/pages/LoginPage.tsx`, `PickarooFrontend/src/App.tsx`, and a focused recovery page/module; scrub the URL fragment token before analytics/history and set a no-referrer policy.
- [ ] T016 [US3] Add request/reset GraphQL operations, ViewModel state/actions, and accessible localized recovery screens in `Pikaroo/app/src/main/graphql/com/example/pikaroo/auth/Authentication.graphql`, `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/viewmodel/LoginViewModel.kt`, and dedicated files under `Pikaroo/app/src/main/java/com/example/pikaroo/ui/auth/`.
- [ ] T017 [US3] Wire Android verified app-link handling with a web fallback for the configured customer recovery route in `Pikaroo/app/src/main/AndroidManifest.xml` and `Pikaroo/app/src/main/java/com/example/pikaroo/ui/navigation/AppNavigation.kt`.

## Phase 6: Polish and cross-cutting verification

**Purpose**: Confirm contracts, clients, documentation, and deployment order agree before merge.

- [ ] T018 [P] Update `PickarooAPI/README.md`, `PickarooFrontend` configuration docs, and `Pikaroo` documentation with the recovery link origin, privacy behavior, and API-before-client rollout order; do not add secret values.
- [ ] T019 Run API focused tests plus `npm test --workspace=services/mongoAPI` and `npm run schema:check`, web focused tests and production build, and Android focused tests/build; record exact outcomes in the PIC-141 PRs.
- [ ] T020 Verify `npm run schema:check`, GraphQL generated client operations, app-link manifest behavior, and failure/privacy states across the three repositories; resolve discrepancies before opening the client PRs.
- [ ] T021 After API, web, and Android PRs merge in dependency order, verify Render API/web deploys and run one explicitly authorized smoke test with a dedicated test account and inbox; do not reset or email the production admin account.

## Dependencies

- T001 → all repository work.
- T002–T004 → T005–T012 and client contract generation.
- T005–T008 → request flow API PR.
- T009–T012 → reset/revocation API PR; depends on T010's gate.
- API PR merge and schema availability → T013–T017 client PRs.
- T018–T020 → each repository PR before merge.
- T021 → all three PRs merged and Render deploys live.

## Parallel Opportunities

- T007 can be implemented alongside T005 once the email contract is agreed.
- T013 and T014 test authoring can proceed independently after the API contract is stable.
- Web and Android UI work can proceed in separate worktrees after the API PR merges.
- API tests and client tests can run in parallel after their respective implementation is complete.

## Implementation Strategy

### MVP First

1. Complete the API contract, request email, redemption, reset gate, and session revocation (US1 and US2).
2. Merge the API PR and confirm its deployed contract.
3. Implement and merge the web recovery route, then Android recovery and app-link fallback.
4. Verify the shared account flow in both clients using an isolated test account.

### Incremental Delivery

1. Add and verify the API request operation with enumeration-safe behavior.
2. Add and verify one-time reset, session revocation, and race/failure handling.
3. Deliver web recovery, then Android recovery against the same API contract.
4. Deploy API before clients and record production evidence without changing existing customer/admin credentials.
