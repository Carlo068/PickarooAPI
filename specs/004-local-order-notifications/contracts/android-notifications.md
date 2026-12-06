# Android Notification Contract: PIC-46

## Existing API contract reused

- Operation: authenticated GraphQL `orders(userId: sessionUserId, status, limit, offset)` with the existing `OrderDetails` selection.
- Status values polled: `READY` and `IN_DELIVERY`.
- Pagination: offsets in increments of 100 until an empty/short page; the API caps each page at 100.
- Ownership: the client supplies the active session user ID; PickarooAPI permits that filter only when it matches the verified identity, then scopes results to that customer. This also prevents an account with administrative permissions from receiving all-store results. Client role or UI state grants no authorization.
- No schema, migration, deployment, or API service change is part of PIC-46.

## Local notification behavior

| API state | Fulfillment | Title | Body | Tap destination |
|---|---|---|---|---|
| newly `READY` | pickup or delivery | ES: `¡Tu pedido está listo!`; EN: `Your order is ready!` | ES: `El pedido {number} está listo para recoger o recibir.`; EN: `Order {number} is ready for pickup or delivery.` | That order's detail screen |
| newly `IN_DELIVERY` | delivery | ES: `Tu repartidor va en camino`; EN: `Your driver is on the way` | ES: `El pedido {number} va en camino.`; EN: `Order {number} is on its way to you.` | That order's detail screen |

- Notification channel: customer order updates; created before posting.
- Small icon: existing Pickaroo monochrome notification-compatible resource.
- Runtime permission: required/requested for API 33+; denied state suppresses notifications but preserves in-app tracking.
- Deep link: immutable `PendingIntent`; on open, validate the current signed-in session and fetch the order again from PickarooAPI.
- Delivery timing: best effort. A foreground check may run promptly; periodic background checks use WorkManager's minimum 15-minute interval and can be delayed by Android.
- Do not place item descriptions, delivery address, user email, or store/customer personal data in notification title/body.
