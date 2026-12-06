# Tasks: Store Catalog v3

**Input**: Design documents from `specs/003-store-catalog-v3/`

**Prerequisites**: `plan.md`, `spec.md`, `research.md`, `data-model.md`, and `contracts/`

## Phase 1: Contract and backend (US1, US2)

- [x] T001 Add priority to the existing commercial collection and expose a group API view in `services/mongoAPI/src/infrastructure/models/commercial-collection.js` and `services/mongoAPI/src/schema.graphql`.
- [x] T002 Implement active schedule filtering and deterministic priority/position ordering in `services/mongoAPI/src/domain/promotion-content.js`.
- [x] T003 Add the store-scoped aggregate catalog resolver with page bounds and store visibility in `services/mongoAPI/src/index.js`.
- [x] T004 Preserve the existing storefront content resolver while sharing its current-content selection logic in `services/mongoAPI/src/index.js`.
- [x] T005 Regenerate the shared contract in `schema/api.graphql` using `npm run schema:build`.

## Phase 2: Android client (US1, US3)

- [x] T006 Add and synchronize the Apollo `StoreCatalog` query in `app/src/main/graphql/schema.graphqls` and `app/src/main/graphql/com/example/pikaroo/catalog/StoreCatalog.graphql` (Pikaroo repository).
- [x] T007 Map groups, products, packages/items, categories, portfolios, and banners in `app/src/main/java/com/example/pikaroo/ui/products/data/RemoteProductsRepository.kt` (Pikaroo repository).
- [x] T008 Replace the legacy gist in the selected-store flow and request product pages as the grid approaches its end in the Android ViewModel and Compose view.
- [x] T009 Preserve and parse the prior v2 catalog fixture through `CatalogGroupMapper`.
- [x] T010 Ensure store-change and stale-page responses cannot leave prior-store products, content, or errors in the selected-store state.

## Phase 3: Verification and delivery

- [x] T011 Add API unit coverage for scheduled filtering and group ordering in `services/mongoAPI/test/domain/promotion-content.test.js`.
- [x] T012 Add Android tests for group schedule/order and legacy fixture parsing in `app/src/test/java/com/example/pikaroo/ui/products/CatalogGroupMapperTest.kt`.
- [x] T013 Add API integration coverage for group windows, priority, store isolation, and page state in `test/integration/catalog.test.js`.
- [ ] T014 Run API integration test with isolated Compose services; record result.
- [x] T015 Run Android unit tests and shared schema validation; record results.
- [ ] T016 Review both repository diffs, commit with Justin's configured identity, open individual PRs, merge each, and verify the Render API deployment.
