# Research: PIC-46 Local Order Notifications

## Decisions

### Background scheduling

- **Decision**: Use WorkManager unique periodic work as the durable fallback and enqueue one-time work when an authenticated customer enters the app/order flow so the first check can happen sooner.
- **Rationale**: Android recommends WorkManager for persistent deferrable work. Periodic work cannot repeat more frequently than every 15 minutes, and actual runs can be delayed by constraints and system optimizations. Product copy and acceptance must promise eventual best-effort delivery, not real-time alerts.
- **Alternatives considered**: A tight foreground polling loop is wasteful and stops when the app is backgrounded. Push delivery needs backend event fan-out and a push provider, outside this PIC and unnecessary for the present criteria.
- **Source**: [Android Developers: Define work requests](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work); [Android Developers: Background tasks overview](https://developer.android.com/develop/background-work/background-tasks).

### Notification permission and presentation

- **Decision**: Keep `POST_NOTIFICATIONS` declared; request it on Android 13+ after an in-context explanation in the customer order experience. Create a dedicated order-updates channel on Android 8+. If denied, retain in-app order status and offer a route to system settings without repeatedly prompting.
- **Rationale**: Android 13 adds runtime notification access. Channels let users control notification categories. Denial must be a normal state, not an app error.
- **Alternatives considered**: Prompting on cold launch has no contextual value. Requesting on every screen would be intrusive and ineffective after denial.
- **Sources**: [Android Developers: Notification runtime permission](https://developer.android.com/develop/ui/compose/notifications/notification-permission); [Android Developers: Create a notification](https://developer.android.com/develop/ui/views/notifications/build-notification).

### Order data and ownership

- **Decision**: Use the existing authenticated GraphQL `orders` field with `status`, `limit`, and `offset`. Poll only `READY` and `IN_DELIVERY`, page each result set, and pass only the active session user ID; backend `ordersFilter` verifies it against the authenticated identity and scopes the query to that account, including for multi-role users.
- **Rationale**: The API already enforces identity, allows status filtering, and limits one request to 100 rows. Status-specific queries avoid downloading all historical orders. A successful first poll seeds a baseline; later snapshots produce only newly observed eligible states. Failed polls do not advance the checkpoint.
- **Alternatives considered**: Adding a new API schema field or sending a client-selected user id duplicates existing API behavior and risks weakening ownership. Downloading all order history increases transfer and background cost.
- **Source**: PickarooAPI `services/mongoAPI/src/schema.graphql` and `services/mongoAPI/src/index.js` on the feature base.

### Duplicate prevention and account isolation

- **Decision**: Persist the last successful set of eligible order IDs and statuses in protected app preferences, namespaced by authenticated account ID. Compare the next successful set before notifying; do not update state after a failed or partial request.
- **Rationale**: Repeated WorkManager retries must not duplicate alerts. A switch or logout cannot reuse another customer's snapshot. Work input contains neither token nor PII; the Apollo interceptor reads the current session at request time.
- **Alternatives considered**: WorkManager input data is immutable per schedule and unsuitable for rotating credentials or account switches. Process memory is lost across process death.

### Notification navigation

- **Decision**: Use an immutable activity `PendingIntent` with the order ID and the app's normal back stack. On tap, navigate to the order detail route, then fetch the order through the authenticated API.
- **Rationale**: The API remains authoritative at tap time, and a stale/foreign order link cannot grant access. Android recommends constructing a proper back stack for notification entry.
- **Source**: [Android Developers: Start an Activity from a Notification](https://developer.android.com/develop/ui/views/notifications/navigation).

## Dependency choice

- **Decision**: Use stable AndroidX WorkManager `2.12.0` through Gradle version catalog.
- **Rationale**: It is the current stable AndroidX release as of 2026-12-06, requires minSdk 24 (matching this app), and supports Kotlin/coroutines through the KTX artifact.
- **Source**: [Android Developers: WorkManager releases](https://developer.android.com/jetpack/androidx/releases/work).
