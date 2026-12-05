# Research: Promotion Content Management

## Current codebase evidence

- PickarooAPI has Product and Package imageUrl fields, and a server-side Cloudinary upload mutation guarded by catalog:manage and store scope. The uploader caps payloads at 5 MiB and allows JPEG, PNG, WebP and GIF; the current validator primarily trusts the data URL media label, so actual byte-signature validation is a required hardening step.
- The GraphQL contract and generated client schemas are built from the API subgraph. The web and Android clients must sync to the composed shared contract after API changes.
- The API has catalog authorization helpers for a store and catalog audit events. Managers are assigned to stores; ADMIN has all-store scope.
- The web storefront contains five fixed banner entries, fixed CTA routing and fixed portfolio cards. Commercial collections are a small client-side enum.
- The Android home showed local example portfolios. Android products already load through a repository with an API implementation, so the shared storefront query can serve banners and portfolios together.
- Web admin routes are driven by the API menu. The existing admin catalog route requires catalog:manage and currently falls back to ComingSoon.

## Decisions

1. Keep the existing Cloudinary integration and server-side credentials. Add a promotion-image upload entry point that reuses the same uploader, folder policy, transformations, size limits and verified content checks. Do not add a storage vendor or GraphOS.
2. All promotional records carry either a storeId or global scope. A manager can manage only assigned-store records. Global records require scope:all_stores. The scope key is deterministic so unique slugs and banner slots can be enforced for global and store-specific content.
3. Use CommercialCollection for filtering and ordering, separate from Portfolio. Collections support curated products, a category, active offers and best sellers. Best sellers use delivered orders only, a bounded lookback window and deterministic tie-breaking.
4. A Portfolio is a curated merchandising card with its own name, description and image that points to one active CommercialCollection. This gives both clients a shared presentation record without duplicating product-filter rules.
5. Keep five banner slots per scope, numbered 1 through 5. A more specific store banner overrides a global banner in the same slot. The public resolver returns at most five eligible records. A banner has exactly one destination kind: one product or one collection, never a free-form URL.
6. All schedule comparisons use UTC. Start is inclusive; end is exclusive. Invalid, inactive or cross-store destinations fail validation and are omitted if they become invalid after save.
7. Use soft-retirement through isActive. Order and audit references remain available. Mongoose timestamps and optimistic concurrency protect saved content.
8. Fetch StorefrontContent in one bounded query for the selected store. Use indexes on scope, activity, time window and sort order; paginate product results. Existing API reads are uncached, so edits become visible without a new Redis cache invalidation mechanism.
9. Keep admin campaign management under the existing /admin/catalogo menu and its catalog:manage backend authorization. PIC-90 separately implements product and package CRUD; this feature provides backend-backed product pickers and campaign CRUD.
10. Web and Android both display configured banner slots with one image and a separate CTA; Android uses a compact horizontal banner region and routes to the product or collection view.

## Risks and mitigations

- Global plus store-specific overrides could produce duplicate campaigns. Resolve by slot and collection slug with store-specific content taking precedence.
- Order aggregation for Best Sellers could become expensive. Bound the period and result count, require store filtering where available, and avoid loading full order histories into clients.
- Provider failures can interrupt image upload. Return a stable, non-secret error and preserve the user's unsaved form state for retry.
- New GraphQL fields affect generated clients. Compose and sync the shared schema before client codegen; keep existing fields unchanged.
