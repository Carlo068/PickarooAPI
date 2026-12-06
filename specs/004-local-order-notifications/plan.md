# Implementation Plan: PIC-46 Local Order Notifications

**Branch**: `feature/pic-46-local-notifications` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Jira PIC-46, local customer notifications when orders become ready or delivery starts.

## Summary

Notify the signed-in customer once when their own order newly reaches `READY` or a delivery order newly reaches `IN_DELIVERY`. The Android client will poll the existing authenticated `orders(status, limit, offset)` GraphQL field, persist a compact per-account status snapshot, and post local notifications that open the matching order. No API schema, database, Render service, or push vendor change is needed.

## Technical Context

**Language/Version**: Kotlin 2.2.10; Android Gradle Plugin 9.1.0

**Primary Dependencies**: Existing Apollo Kotlin client and AndroidX; add stable `androidx.work:work-runtime-ktx:2.12.0` (official stable release; its minimum API 24 matches the app).

**Storage**: Existing authenticated backend order data; small local notification checkpoint keyed by account ID. No tokens or order details are stored in WorkManager input.

**Testing**: JUnit unit tests for transition detection, account isolation, retries, and permission decisions; Android instrumentation tests for notification channel, permission denial, and notification tap navigation; Gradle QA build and tests.

**Target Platform**: Android API 24–35; runtime notification permission on API 33+

**Project Type**: Android mobile app backed by PickarooAPI GraphQL

**Performance Goals**: Bound each background check to eligible statuses and bounded pagination; avoid polling while no customer session exists; one unique periodic job per installation.

**Constraints**: WorkManager periodic work is deferrable, has a 15-minute minimum interval, and can run later due to system scheduling. Request notification permission contextually on API 33+; denial must not block app flows. Never notify another account's orders.

**Scale/Scope**: Android customer order notifications only; reuse existing API ownership checks and status enum. No web notifications or backend push delivery.

## Constitution Check

| Gate | Result | Evidence |
|---|---|---|
| Shared GraphQL contract remains authoritative | PASS | Existing `orders(status, limit, offset)` is sufficient; no schema or codegen contract change. |
| Backend owns identity and order visibility | PASS | `orders` resolver requires auth and `ordersFilter` scopes customer results; Android sends the active session user ID, which the resolver verifies against the authenticated identity before applying own-order scope. |
| Existing service boundaries are preserved | PASS | Polling runs on Android using the shared API; no new microservice, database, or paid provider. |
| Tests cover behavior at its owning layer | PASS | Android unit and instrumentation coverage planned; no new backend rule. |
| Operational safety and privacy | PASS | No access token in work input/logs; local checkpoint keyed by authenticated user; denied permission degrades safely. |

## Project Structure

### Documentation (this feature)

```text
specs/004-local-order-notifications/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/android-notifications.md
└── tasks.md
```

### Source Code

```text
Pikaroo/
├── app/src/main/java/com/example/pikaroo/
│   ├── common/notifications/         # worker, scheduler, notification publisher, checkpoint
│   └── ui/orders/                    # contextual permission and order deep link
├── app/src/main/graphql/             # status-filtered order query
├── app/src/test/                     # transition and scheduler unit tests
└── app/src/androidTest/              # platform permission and notification navigation tests
```

**Structure Decision**: A client-only slice in the Android repository, with API contracts documented here for traceability. The API repository remains unchanged because its current authenticated order query and status filters already satisfy the feature.

## Complexity Tracking

No constitution violations.
