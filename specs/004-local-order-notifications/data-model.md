# Data Model: PIC-46 Local Order Notifications

## Existing backend entity

### Customer Order

| Field | Source | Rule |
|---|---|---|
| `id` | PickarooAPI order | Used for deduplication and notification deep link. |
| `number` | PickarooAPI order | Displayed as limited identifying context in notification. |
| `mode` | PickarooAPI order | Only `DELIVERY` may produce the `IN_DELIVERY` message. |
| `status` | PickarooAPI order | Existing enum: `PENDING`, `CONFIRMED`, `PREPARING`, `READY`, `IN_DELIVERY`, `DELIVERED`, `CANCELLED`. |
| `user.id` | PickarooAPI order | Returned by the authenticated query; must match the session account before local notification is posted. |

## Local checkpoint

### Order status snapshot

- **Key**: account ID, used as the namespace; never a caller-supplied account ID.
- **Value**: last successfully observed mapping of eligible `orderId` to status (`READY` or `IN_DELIVERY`).
- **Purpose**: notify on a state present now but absent or different in the previous successful snapshot.
- **Validation**: only API response records owned by the current session account are considered; delivery status is additionally limited to delivery-mode orders.
- **Update rule**: replace atomically only after both status pages complete successfully; preserve the previous snapshot if either request fails.
- **Privacy**: no password, access token, refresh token, addresses, item descriptions, or email is persisted in this checkpoint or WorkManager input.
- **Account change**: select the new account's own key; a missing key seeds a baseline and emits no historical notification.

## Transition rules

| Previous successful observation | Current observation | Action |
|---|---|---|
| No checkpoint (first run) | Eligible state exists | Save as baseline; do not notify. |
| Any / absent | Newly `READY` | Notify once: “¡Tu pedido está listo!”. |
| Any prior eligible state or no eligible state recorded after baseline | `IN_DELIVERY` for a delivery order | Notify once: “Tu repartidor va en camino”. |
| Same eligible status | Same eligible status | No notification. |
| Eligible status | Not eligible / order absent | No notification; update current snapshot after complete success. |
| Any | Query failure | Retry later; retain prior snapshot and show no notification. |
