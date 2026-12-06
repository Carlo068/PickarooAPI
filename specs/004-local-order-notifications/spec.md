# Feature Specification: Local order status notifications

**Feature Branch**: `feature/pic-46-local-notifications`

**Created**: 2026-12-06

**Status**: Draft

**Input**: Jira PIC-46: Notify a signed-in customer when an order is ready for pickup or a delivery driver is on the way; request Android notification permission and degrade gracefully when denied.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Know when pickup is ready (Priority: P1)

As a customer with an active order, I want to be notified when it is ready so I know when to collect it.

**Why this priority**: The ready-for-pickup transition is the primary notification promised by PIC-46 and supports the core pickup journey.

**Independent Test**: Change an order belonging to the signed-in customer from a non-ready state to ready; confirm one notification appears and opens that order.

**Acceptance Scenarios**:

1. **Given** the customer is signed in, notification permission is granted, and their order has not been ready, **When** its status becomes `READY`, **Then** the customer receives “¡Tu pedido está listo!” (or “Your order is ready!” in English) with only the order number as identifying context.
2. **Given** the ready notification is shown, **When** the customer taps it, **Then** the app opens the matching order details.
3. **Given** an order was already `READY` before monitoring began, **When** monitoring first checks it, **Then** the app does not report the old transition as a new event.

---

### User Story 2 - Know when delivery is underway (Priority: P2)

As a customer awaiting delivery, I want to know when my driver starts the trip so I can prepare to receive the order.

**Why this priority**: This is the second status update named in PIC-46 and gives customers useful delivery context.

**Independent Test**: Change a customer-owned delivery order to `IN_DELIVERY`; confirm one notification appears and opens that order.

**Acceptance Scenarios**:

1. **Given** the customer is signed in, notification permission is granted, and their delivery order has not been in delivery, **When** its status becomes `IN_DELIVERY`, **Then** the customer receives “Tu repartidor va en camino” (or “Your driver is on the way” in English).
2. **Given** the in-delivery notification is shown, **When** the customer taps it, **Then** the app opens the matching order details.
3. **Given** a pickup order or an order belonging to another account, **When** its state changes, **Then** no notification is shown to this customer.

---

### User Story 3 - Control notification access (Priority: P3)

As a customer, I want the app to request notification access clearly and remain usable if I decline.

**Why this priority**: Permission is required for visible notifications on recent Android versions, but it must not block order tracking or account use.

**Independent Test**: On Android 13 or later, deny notification access and confirm the app remains usable and does not repeatedly interrupt the customer.

**Acceptance Scenarios**:

1. **Given** notification permission has not been requested on Android 13 or later, **When** the customer reaches the relevant order experience, **Then** the app explains why it is asking and presents the system permission request.
2. **Given** the customer denies notification permission, **When** order statuses change, **Then** no notification is posted, the app does not crash, and order status remains available in the app.
3. **Given** notification permission is later granted in system settings, **When** the customer returns to the app, **Then** subsequent eligible status changes can be notified.

### Edge Cases

- A network outage delays status detection; monitoring retries later without losing the customer's current session or showing a false status.
- Repeated checks of the same order state do not produce duplicate notifications.
- A status change that moves away from `READY` or `IN_DELIVERY` does not produce either message.
- Signing out or switching accounts stops notifications for the prior account and prevents its order data from being shown under the next account.
- Multiple eligible orders are distinguishable in notifications and each eligible order transition is delivered at most once.
- Notification access is revoked while monitoring is scheduled; the app continues safely and the order screen remains the source of current status.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The system MUST notify a signed-in customer when one of their orders newly reaches `READY` and notification access is available.
- **FR-002**: The system MUST notify a signed-in customer when one of their delivery orders newly reaches `IN_DELIVERY` and notification access is available.
- **FR-003**: Each eligible order-state transition MUST produce at most one notification, even when status checks are repeated or retried.
- **FR-004**: A notification MUST identify its order and open the corresponding order details when selected.
- **FR-005**: The system MUST request notification access on Android 13 or later with user-facing context before showing the platform prompt.
- **FR-006**: Declining or revoking notification access MUST NOT block sign-in, browsing, orders, or in-app status updates, and MUST NOT cause a crash.
- **FR-007**: Monitoring MUST apply only to the currently authenticated customer's orders and stop or reset safely when that authenticated account changes.
- **FR-008**: A status already present when monitoring starts MUST NOT be treated as a newly observed transition.
- **FR-009**: Temporary network or service failures MUST be retried without exposing credentials or order data in logs or notifications for another account.
- **FR-010**: Notifications MUST use the app's current Spanish or English language and MUST NOT include item descriptions, delivery addresses, or email addresses.

### Key Entities

- **Customer order**: An order owned by the authenticated customer, with its store, order identifier, fulfillment mode, and current status.
- **Observed order transition**: A newly observed eligible status for a specific customer order, used to avoid notifying repeatedly about the same state.
- **Notification permission**: The customer's operating-system-controlled choice to allow or deny visible notifications.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Each newly observed eligible transition produces exactly one notification when permission is granted.
- **SC-002**: No notification is generated for another customer's orders or for an ineligible order/status combination.
- **SC-003**: With permission denied, all tested order, login, and browsing flows remain usable without a crash or repeated permission prompt.
- **SC-004**: Tapping either notification opens the corresponding order rather than an unrelated or generic screen.
- **SC-005**: A temporary failed check recovers on a later successful check without duplicate notifications.
- **SC-006**: Notification content uses the selected app language and exposes no order detail beyond its number and eligible status message.

## Assumptions

- The existing shared PickarooAPI account and customer-owned order query remain the source of truth; no new account, notification backend, or push vendor is introduced for this local-notification slice.
- PIC-46 uses best-effort background status checks, so delivery is eventual and may be delayed by Android background scheduling or network availability.
- The app already has an order details destination and the backend contract exposes customer-owned order status, as described by the existing PIC-44 order timeline work.
- The request is limited to local notifications for the two status transitions listed in PIC-46; marketing notifications and staff/driver notifications are out of scope.
