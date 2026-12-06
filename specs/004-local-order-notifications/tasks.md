# Tasks: PIC-46 Local Order Notifications

**Input**: Design documents from `specs/004-local-order-notifications/`

**Prerequisites**: `plan.md`, `spec.md`, `research.md`, `data-model.md`, `contracts/android-notifications.md`, and `quickstart.md`

**Tests**: Included because the active Pickaroo goal requires unit and UI verification for affected flows.

**Organization**: Tasks are grouped by user story; this feature is implemented in the Android repo. PickarooAPI remains unchanged.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can be done independently from other tasks in the same phase.
- **[Story]**: Maps to a user story in `spec.md`.
- Every task includes exact Android repo file paths.

## Phase 1: Setup

**Purpose**: Add only the background-work dependency needed by this client feature.

- [x] T001 Add stable WorkManager 2.12.0 plus its test artifact to `gradle/libs.versions.toml` and `app/build.gradle.kts`.

---

## Phase 2: Foundational

**Purpose**: Build the authenticated order query, account-scoped checkpoint, and dependencies used by all notification stories.

- [x] T002 [P] Add a status-filtered paginated GraphQL operation in `app/src/main/graphql/com/example/pikaroo/orders/OrderNotifications.graphql`, reusing the existing `OrderDetails` fragment without changing the schema.
- [x] T003 Create a notification-specific repository contract, mock adapter, and API-backed implementation in `app/src/main/java/com/example/pikaroo/ui/orders/data/OrderNotificationsRepository.kt`; pass the authenticated session user ID (verified by the resolver), query only eligible statuses, page with the API's 100-item cap, and map `CustomerOrder.id`, `CustomerOrder.number`, `CustomerOrder.mode`, `CustomerOrder.status`, and `CustomerOrder.user.id` as defined in `data-model.md` §Customer Order.
- [x] T004 Define account-scoped notification checkpoint and transition policy in `app/src/main/java/com/example/pikaroo/common/notifications/OrderNotificationState.kt`, citing `data-model.md` sections `Customer Order` and `Order status snapshot`.
- [x] T005 Add an encrypted, injectable checkpoint store in `app/src/main/java/com/example/pikaroo/common/notifications/OrderNotificationCheckpointStore.kt`, implementing the account namespace and atomic last-successful snapshot rule from `data-model.md` section `Order status snapshot`.
- [x] T006 Wire the authenticated notification repository through `app/src/main/java/com/example/pikaroo/common/di/AppContainer.kt`; create the checkpoint from Android Keystore in `app/src/main/java/com/example/pikaroo/common/notifications/CustomerOrderNotificationWorker.kt`; schedule only on customer entry in `app/src/main/java/com/example/pikaroo/ui/navigation/TabsScaffold.kt` without changing authentication storage behavior.

**Checkpoint**: The Android client can fetch only the eligible order states through the existing authenticated session and can persist per-account state without placing tokens in worker input.

---

## Phase 3: User Story 1 - Know when pickup is ready (Priority: P1) 🎯 MVP

**Goal**: Notify once when the signed-in customer's order newly becomes `READY` and open the matching order.

**Independent Test**: A fresh baseline produces no alert; the next successful snapshot with a newly ready pickup order posts one alert; repeating the same snapshot does not post again; tapping opens that order.

### Tests for User Story 1

- [x] T007 [P] [US1] Add policy and sync-engine unit tests for first-run baseline, new `READY`, duplicate suppression, API failure retaining the prior snapshot, and account isolation in `app/src/test/java/com/example/pikaroo/common/notifications/OrderNotificationPolicyTest.kt`.
- [x] T008 [P] [US1] Add scheduler tests for unique periodic work, network constraints, 15-minute interval, one-time work, plus failed API checkpoint preservation in `app/src/test/java/com/example/pikaroo/common/notifications/CustomerOrderNotificationSchedulerTest.kt` and `OrderNotificationPolicyTest.kt`.

### Implementation for User Story 1

- [x] T009 [US1] Implement the pure transition policy and bounded snapshot comparison in `app/src/main/java/com/example/pikaroo/common/notifications/OrderNotificationState.kt`, using the canonical fields in `data-model.md` sections `Customer Order` and `Order status snapshot`.
- [x] T010 [US1] Implement a network-constrained `CoroutineWorker` and unique periodic/one-time scheduler in `app/src/main/java/com/example/pikaroo/common/notifications/CustomerOrderNotificationWorker.kt` and `app/src/main/java/com/example/pikaroo/common/notifications/CustomerOrderNotificationScheduler.kt`; read the active session at execution time and no-op without a customer role or during biometric-gated background sessions.
- [x] T011 [US1] Create the order-update channel and post a privacy-limited `READY` notification with an immutable pending intent in `app/src/main/java/com/example/pikaroo/common/notifications/OrderNotificationPublisher.kt`, with English and Spanish strings in `app/src/main/res/values/strings.xml` and `app/src/main/res/values-es/strings.xml`.
- [x] T012 [US1] Trigger prompt and periodic order checks from the authenticated customer entry flow in `app/src/main/java/com/example/pikaroo/ui/navigation/TabsScaffold.kt`, preserving existing navigation, canceling on logout, and avoiding execution for sessions without a customer role.

**Checkpoint**: The READY message is delivered once after a successful observed transition and does not depend on real-time scheduling.

---

## Phase 4: User Story 2 - Know when delivery is underway (Priority: P2)

**Goal**: Notify once when a customer-owned delivery order newly reaches `IN_DELIVERY`.

**Independent Test**: A delivery order newly entering `IN_DELIVERY` posts one message; pickup orders and unrelated accounts do not; repeats do not duplicate it.

### Tests for User Story 2

- [x] T013 [P] [US2] Add unit tests for `IN_DELIVERY` copy, fulfillment filtering, transition detection, and repeat suppression in `app/src/test/java/com/example/pikaroo/common/notifications/OrderNotificationPolicyTest.kt`.

### Implementation for User Story 2

- [x] T014 [US2] Add the localized “Tu repartidor va en camino” / “Your driver is on the way” notification branch in `app/src/main/java/com/example/pikaroo/common/notifications/OrderNotificationPublisher.kt` and `app/src/main/res/values/strings.xml` plus `app/src/main/res/values-es/strings.xml`.

**Checkpoint**: Ready and in-delivery alerts share the same account ownership, baseline, deduplication, and retry policy.

---

## Phase 5: User Story 3 - Control notification access (Priority: P3)

**Goal**: Explain and request Android 13+ notification access in context, while keeping the app useful when denied.

**Independent Test**: On API 33+, denial suppresses alerts without blocking order status, crashing, or repeatedly prompting; app behavior remains compatible with API 24–32.

### Tests for User Story 3

- [x] T015 [P] [US3] Add permission-unavailable/re-entry instrumentation coverage for the customer orders screen in `app/src/androidTest/java/com/example/pikaroo/ui/orders/OrderNotificationPermissionTest.kt`.
- [x] T016 [P] [US3] Add notification tap/navigation instrumentation coverage for the matching order route in `app/src/androidTest/java/com/example/pikaroo/ui/orders/OrdersFlowTest.kt`.

### Implementation for User Story 3

- [x] T017 [US3] Add a contextual, one-time permission rationale and settings fallback to `app/src/main/java/com/example/pikaroo/ui/orders/view/OrdersView.kt`; preserve in-app order tracking if denied.
- [x] T018 [US3] Route notification taps through the app's existing order detail navigation in `app/src/main/java/com/example/pikaroo/ui/navigation/AppNavigation.kt` and validate/fetch the order using the active session.
- [x] T019 [US3] Confirm the existing `POST_NOTIFICATIONS` manifest declaration in `app/src/main/AndroidManifest.xml` remains present and no notification permission is requested below API 33.

**Checkpoint**: Permission denial is a supported state, and opening a notification cannot bypass backend ownership checks.

---

## Phase 6: Polish & Cross-Cutting Concerns

**Purpose**: Validate the integrated order-notification slice and record evidence.

- [x] T020 [P] Update PIC-46 validation instructions in Android `docs/PLAN.md`; `docs/QR-DEMO.md` has no notification flow to update.
- [x] T021 Run targeted unit tests, Android instrumentation tests on the available API 36.1 emulator, and QA build tasks from the Android worktree; record exact commands and results in the PR description.
- [x] T022 Compare the implementation with `specs/004-local-order-notifications/quickstart.md` and record environment-only verification limits before merge.

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: No dependencies.
- **Foundational (Phase 2)**: Depends on setup; blocks all user stories.
- **US1 (Phase 3)**: Depends on the foundation.
- **US2 (Phase 4)**: Depends on US1's worker and publisher; adds the second eligible state.
- **US3 (Phase 5)**: Depends on the publisher and customer order screen from US1; navigation and permissions can then be validated.
- **Polish (Phase 6)**: Depends on all three user stories.

### Parallel Opportunities

- T002 can be implemented independently from T004/T005 after setup.
- T007 and T008 can be authored in parallel after the notification types and repository contracts are fixed.
- T015 and T016 can be authored in parallel after the screen and deep-link contract is agreed.
- Translation edits to Spanish/English must be coordinated with the publisher tasks because they touch the same string resources.

## Implementation Strategy

1. Complete setup and foundational API/checkpoint contracts.
2. Deliver the READY notification as the P1 MVP and verify it independently.
3. Add the delivery transition using the same pipeline.
4. Complete permission-denial and notification-navigation coverage.
5. Run targeted validation and report actual background timing limits; do not claim production smoke tests from local-only evidence.
