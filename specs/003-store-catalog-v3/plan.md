# Implementation Plan: Store Catalog v3

**Branch**: `feature/pic-29-catalog-v3` | **Date**: 2026-12-05 | **Spec**: [spec.md](spec.md)

**Input**: Jira PIC-29 and [feature specification](spec.md)

## Summary

Replace catalog gist usage with a single store-scoped GraphQL catalog query. Reuse commercial collections as groups, filter and sort them by existing schedule/priority/order fields, and page products. Update Android Apollo mapping and scroll pagination while preserving the checked-in v2 fixture parser as migration compatibility.

## Technical Context

**Language/Version**: Node.js ES modules (production Node 20+); Kotlin/JVM (Android)

**Primary Dependencies**: Apollo Server Federation, Mongoose, Apollo Kotlin, Jetpack Compose, Gson

**Storage**: Existing MongoDB models; no new datastore or service

**Testing**: Node `node:test`, API integration harness, Android Gradle unit tests

**Target Platform**: Render-hosted GraphQL API and Android application

**Project Type**: API plus Android client

**Performance Goals**: One aggregate request for initial catalog content; at most 100 products per request; page on scroll

**Constraints**: Enforce active-store and RBAC visibility; keep API schema canonical; keep current web query backward compatible; do not expose inaccessible store content.

**Scale/Scope**: One selected store per query and product pages up to 100 rows

## Constitution Check

- Shared contract: PASS — update `services/mongoAPI/src/schema.graphql`, generate `schema/api.graphql`, sync Android Apollo schema.
- Backend authorization and store scope: PASS — verify `storeVisible` and `storeFilterOf` before returning rows.
- Existing service boundaries: PASS — MongoDB and GraphQL only; no service or external dependency added.
- Evidence-based quality: PASS — unit, integration, schema, and Android unit coverage listed below.
- Operational safety: PASS — additive schema and defaulted `priority`; no data migration required.

## Project Structure

```text
PickarooAPI/
├── services/mongoAPI/src/schema.graphql
├── services/mongoAPI/src/index.js
├── services/mongoAPI/src/domain/promotion-content.js
├── services/mongoAPI/src/infrastructure/models/commercial-collection.js
├── services/mongoAPI/test/domain/promotion-content.test.js
├── test/integration/catalog.test.js
├── schema/api.graphql
└── specs/003-store-catalog-v3/

Pikaroo/
├── app/src/main/graphql/schema.graphqls
├── app/src/main/graphql/com/example/pikaroo/catalog/StoreCatalog.graphql
├── app/src/main/java/com/example/pikaroo/ui/products/
└── app/src/test/java/com/example/pikaroo/ui/products/CatalogGroupMapperTest.kt
```

**Structure Decision**: Keep API domain and GraphQL changes in PickarooAPI and Apollo query/state/UI mapping in Pikaroo. No web source changes are required because its existing storefront query remains intact.

## Design

### Data Model

`CommercialCollection` remains the persisted source for a group. Add integer `priority` defaulting to zero; expose `position` as an API view over `sortOrder`. Schedule fields remain dates. Product pages use `storeId`, `isActive`, alphabetic `name`, `offset`, and bounded `limit`.

### API Contract

`Query.storeCatalog(storeId, limit, offset): StoreCatalog!` returns the store, categories used by active products, currently eligible groups, a page of products, up to 100 packages, current portfolios and banners, and `hasMoreProducts`. `Query.storefrontContent` remains unchanged externally.

### Ordering and Visibility

Groups satisfy `isActive`, `startsAt == null || startsAt <= now`, and `endsAt == null || endsAt > now`. Sort priority descending, position ascending, then ID. The resolver checks active store and `storeVisible`; product and package filters use `storeFilterOf` for the selected store.

### Android State

The repository returns a `StoreCatalogDto`; the ViewModel requests the first page and later pages. The UI triggers loading near the end of the visible list and shows loading/retry state. A response for a no-longer-selected store is discarded. Legacy v2 JSON parsing is tested independently and is not used for normal API-backed browsing.

## Risks

- Offset paging can shift if names change between requests; acceptable for this bounded PIC, but a stable cursor may be needed at larger scale.
- Packages are returned as a bounded first set of 100; pagination for unusually large package inventories remains a follow-up if observed.
- Full local API integration verification requires MongoDB and other Compose dependencies; current environment may not have them running.

## Quickstart

1. In PickarooAPI run `npm run schema:build` and `npm run schema:check`.
2. Run the targeted domain tests and `IT_REQUIRE=1 npm run test:integration` with local Compose services available.
3. In Pikaroo run `ANDROID_HOME=/Users/justin/Library/Android/sdk ./gradlew testDebugUnitTest`.
4. Verify API query paging/order using the integration fixture and verify Android's selected-store page flow.
