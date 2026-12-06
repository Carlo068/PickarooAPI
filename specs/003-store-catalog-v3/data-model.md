# Data Model: Store Catalog v3

No new persisted entity is introduced.

## CommercialCollection / CatalogGroup

Persisted fields: `storeId`, `name`, `slug`, `rule`, optional category/product references, image/alt text, `priority` (integer; default 0), `sortOrder` (integer; nonnegative; client-facing alias `position`), `startsAt`, `endsAt`, and `isActive`.

Eligibility at request time: active flag; start absent or at/before request time; end absent or strictly after request time. Global collections may be merged with selected-store collections by slug; a store-specific record replaces the global record with the same slug.

## StoreCatalog response

- `store`: selected active and visible store.
- `categories`: categories referenced by active products in the selected store.
- `groups`: eligible commercial collections represented by `CatalogGroup`.
- `products`: one alphabetically ordered page of active products in that store.
- `packages`: at most 100 active packages in that store, with item/product relations.
- `portfolios`: eligible portfolios related to selected storefront collections.
- `banners`: eligible banners targeting visible products or current collections.
- `hasMoreProducts`: whether one additional product exists beyond the returned page.

## Invariants

- Catalog products and packages are store-scoped; categories are global.
- Staff visibility is checked by backend RBAC, not inferred from requested IDs.
- MongoDB remains the source of truth; no new cache invalidation or migration is needed for the defaulted priority field.
