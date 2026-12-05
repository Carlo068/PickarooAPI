# Data Model: Promotion Content Management

## Shared fields and scope

All records use Mongo identifiers, createdAt/updatedAt timestamps, isActive, and a concurrency version. scopeKey is GLOBAL for global content or the normalized store ID for store content. storeId is null only for global content. Every public query resolves a selected store before merging global and store-specific records. Store-specific values override global values where keys or slots conflict.

Date windows use startsAt inclusive and endsAt exclusive, both nullable. A record is eligible when active, its store is active when store-scoped, startsAt is null or <= now, and endsAt is null or > now.

## CommercialCollection

- id, scopeKey, storeId
- slug (unique within scope), name, description
- imageUrl, imagePublicId, altTextEs, altTextEn
- rule: CURATED, CATEGORY, ACTIVE_OFFERS, BEST_SELLERS
- productIds (CURATED), categoryId (CATEGORY), lookbackDays (BEST_SELLERS, bounded 1..90)
- sortBy: CUSTOM, POPULARITY, PRICE_ASC, PRICE_DESC, NAME_ASC, DISCOUNT_DESC
- sortOrder, startsAt, endsAt, isActive
- Indexes: unique {scopeKey, slug}; {scopeKey, isActive, sortOrder}; {scopeKey, startsAt, endsAt}

Validation:
- CURATED requires 1..100 active product IDs, each compatible with the collection scope.
- CATEGORY requires an existing category.
- ACTIVE_OFFERS selects active products with an in-window positive discount.
- BEST_SELLERS includes only products purchased in DELIVERED orders during lookbackDays; canceled orders never count.
- StartsAt must precede endsAt when both exist.
- Store-scoped collections may reference only products from their store. Global curated collections may reference products from multiple active stores but results are filtered to the selected store.

## Portfolio

- id, scopeKey, storeId
- slug (unique within scope), title, description
- imageUrl, imagePublicId, altTextEs, altTextEn
- collectionId (required target), sortOrder
- startsAt, endsAt, isActive
- Indexes: unique {scopeKey, slug}; {scopeKey, isActive, sortOrder}; {scopeKey, startsAt, endsAt}

Validation:
- Target collection must exist, be active, and share scope or be global.
- At read time, portfolios whose target collection has expired or become inactive are omitted.
- No duplicate product filtering logic is stored in Portfolio.

## HomeBanner

- id, scopeKey, storeId
- slot (integer 1..5, unique within scope)
- imageUrl, imagePublicId, altTextEs, altTextEn
- targetKind: PRODUCT or COLLECTION
- productId XOR collectionId
- startsAt, endsAt, isActive
- Indexes: unique {scopeKey, slot}; {scopeKey, isActive, slot}; {scopeKey, startsAt, endsAt}

Validation:
- Exactly one destination is set.
- Product target must be active, available, and in scope; collection target must be active, current and compatible.
- Store-specific records override global records in the same slot.
- Only active and in-window records render; at most five records return.

## Media Asset

The existing provider response is extended with a stable publicId, secure URL, detected format, byte length, and dimensions. Promotional uploads are stored under the existing Pickaroo media account in a dedicated folder. Provider secrets remain server-side. Delete media only after the API verifies that no active or historical product, package, collection, portfolio or banner references that publicId.
