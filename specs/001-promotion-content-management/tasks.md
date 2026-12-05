# Tasks: Promotion Content Management

**Input**: Design documents in specs/001-promotion-content-management/

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/promotions.graphql.md

**Tests**: Required by the feature specification and project constitution.

**Organization**: Tasks follow the user stories, with API rules before client integration.

## Phase 1: Setup

- [x] T001 Create isolated API and web worktrees and PIC-138 branches; preserve all original working-tree changes.
- [x] T002 Read the API README, RBAC policy, client contract, and current banner/portfolio implementations.
- [x] T003 Write the feature spec, research, plan, data model and draft API contract.

## Phase 2: Foundation

- [x] T004 Add domain tests for collection scheduling, scope merge, CTA destination exclusivity, rule validation and best-seller ordering in PickarooAPI/services/mongoAPI/test/domain/promotion-content.test.js.
- [x] T005 Add upload tests for actual image signatures, byte limit and media-provider failure in PickarooAPI/services/mongoAPI/test/infrastructure/cloudinary.test.js.
- [ ] T006 Add authorization tests for store-scoped and global content in PickarooAPI/services/mongoAPI/test/domain/access.test.js.
- [x] T007 Implement pure promotion-content domain helpers in PickarooAPI/services/mongoAPI/src/domain/promotion-content.js.
- [x] T008 Add Mongoose schemas and indexes for CommercialCollection, Portfolio and HomeBanner; export them from the model index.

## Phase 3: User Story 1 - Manage promotional content (P1)

- [x] T009 Add GraphQL types, enums, inputs and bounded admin query/mutation signatures to PickarooAPI/services/mongoAPI/src/schema.graphql.
- [x] T010 Implement authorized CRUD, destination validation, schedule checks, scope checks and audit events in PickarooAPI/services/mongoAPI/src/index.js.
- [x] T011 Harden the existing media service for secure promotional uploads; retire content without deleting historical records.
- [ ] T012 Add API contract/integration tests for collection, portfolio and banner CRUD, permissions, invalid targets and expiry in PickarooAPI/services/mongoAPI/test/integration.
- [x] T013 Compose and verify the shared contract in PickarooAPI/schema/api.graphql.
- [x] T014 Add the web promotion admin operations and typed Apollo hooks in PickarooFrontend/src/graphql/operations.ts and generated client output.
- [x] T015 Implement the responsive, localized, accessible promotion manager under PickarooFrontend/src/pages/dashboard/catalog with collection, portfolio and banner forms and backend-backed pickers.
- [ ] T016 Add web UI tests for create/edit/retire, validation, unauthorized access, upload errors and unsaved form state.
- [x] T017 Implement the existing /admin/catalogo screen and mark its dashboard screen available without changing its RBAC requirement.
- [x] T017a Connect product management to the existing PIC-90 create/update/active mutations; retain backend store-scope enforcement and avoid duplicate API models.
- [x] T017b Add secured image upload/replace, preview, and safe failure handling for products and promotional content using the existing media mutation.

## Phase 4: User Story 2 - Discover active collections and banners (P1)

- [x] T018 Implement the bounded storefrontContent and collectionProducts resolvers in the API and validate active schedule/store rules.
- [ ] T019 Add API tests for resolver-level global/store precedence, offers, best sellers, pagination and stale destinations (unit tests for core rules are in place).
- [x] T020 Replace hardcoded web banner keys, CTA routing, portfolio cards and collection enum with API-driven data.
- [x] T021 Render one responsive image per banner with a separate accessible CTA; eager-load the current slide and defer the rest.
- [ ] T022 Add web storefront tests for five slots, valid destinations, scheduled/expired content, empty and retry states.
- [x] T023 Sync the composed contract into the web repo and run code generation.

## Phase 5: User Story 3 - See shared promotions in web and Android (P2)

- [x] T024 Create the Android promotion-content worktree and PIC-138 branch from the current API-backed app baseline.
- [x] T025 Sync API schema to Pikaroo and add Apollo operations for StorefrontContent and collectionProducts.
- [x] T026 Extend Android state to load portfolios and banners with loading/empty/error/retry behavior.
- [x] T027 Replace static promotional cards in Android HomeView with API-backed images and branch-scoped banner/portfolio content.
- [x] T028 Make portfolio and banner CTAs navigate to collection or product results in Android.
- [x] T029 Add Android viewmodel tests for branch-scoped products, storefront banners and portfolios, and product CTA resolution.

## Phase 6: Polish and Cross-Cutting

- [ ] T030 Review Spanish/English copy, focus states, image alternatives, responsive layouts and store permissions.
- [x] T030a Verify admin forms use backend-backed selectors for branch, category, product and CTA destination, with responsive previews.
- [ ] T031 Verify API unit/contract tests, web typecheck/test/build and Android unit/build/instrumentation checks; report exact commands and results.
- [ ] T032 Update API and client docs with content model, permissions, schedule semantics, image policy and local smoke steps (API README is updated; client local smoke steps remain).
- [ ] T033 Run Spec Kit convergence against the spec, plan and tasks; append only any verified gaps.

## Dependencies & Execution Order

- API domain rules, models, authorization and schema precede client code generation.
- Promotion CRUD can be verified before public query integration. Public web content follows the bounded storefrontContent resolver.
- Android portfolio fetching follows the shared schema and collection result query.
- Product/package CRUD is separate PIC-90. Its picker data is read-only in this feature.
- Media upload reuses the existing service; do not change provider credentials or production settings.

## Implementation Strategy

Complete the API and contract first, then one end-to-end web slice for management and public storefront content. After that, connect Android portfolios to the same store-scoped contract. Validate role boundaries and schedule edges before visual polish. Keep production deployment and content writes out of this PIC.
