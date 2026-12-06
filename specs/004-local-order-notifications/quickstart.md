# Quickstart: Validate PIC-46

## Prerequisites

- Use an Android emulator on API 33+ and one device/emulator on API 32 or lower.
- Use the QA build and deterministic mock API for state-transition tests; never create or change a production order for these checks.
- To validate real contract behavior, use an isolated QA account/order on a QA API environment, if available.

## Automated checks

From the Android repository root:

```sh
./gradlew :app:testQaUnitTest
./gradlew :app:assembleQa :app:assembleQaAndroidTest
./gradlew :app:connectedQaAndroidTest
```

## Manual acceptance scenarios

1. Fresh install on API 33+: sign in to a customer account, open the active order experience, read the explanation, and grant permission. Confirm the order-updates channel exists.
2. Make a customer-owned mock pickup order transition from a non-ready state to `READY`. Trigger an order-status synchronization and confirm one “¡Tu pedido está listo!” notification opens that order.
3. Make a customer-owned mock delivery order transition to `IN_DELIVERY`. Confirm one “Tu repartidor va en camino” notification opens that order.
4. Run synchronization again without changing statuses. Confirm no duplicate notification is posted.
5. Deny permission on API 33+. Confirm no notification appears, but the order screen continues to show current status and no crash or repeated system prompt occurs.
6. Sign out, then sign in to a different QA account. Confirm the second account does not receive or open the first account's order notification/checkpoint.
7. Simulate a failed API check; confirm the checkpoint is retained and the next successful check can still notify once.
8. On API 32 or lower, confirm there is no runtime prompt and eligible notifications work if the app's notification channel/app notifications are enabled.

## Expected timing

Foreground-triggered synchronization is best effort and normally runs soon. Background periodic work cannot run more frequently than every 15 minutes and may be delayed by system power/network scheduling. This PIC does not provide push or real-time delivery.

## Verification recorded for this implementation

- `./gradlew :app:testQaUnitTest`: passed, 378 tests, 0 failures.
- `./gradlew :app:assembleQa :app:assembleQaAndroidTest`: passed.
- On the `Pickaroo_Test_API_36_1` emulator (API 36.1), the targeted permission-screen and notification-order navigation instrumentation tests passed (2/2).
- No API 32-or-lower emulator was available for this run. Production services and production orders were not used; the Android tests use the isolated QA mock API.
