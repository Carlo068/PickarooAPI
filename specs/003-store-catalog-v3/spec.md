# Feature Specification: Store Catalog v3

**Feature Branch**: `feature/pic-29-catalog-v3`

**Created**: 2026-12-05

**Status**: In Progress

**Input**: Jira PIC-29 — `[E2.2] Catalog v3 repository`: deliver categories, groups, products and items for one shop; filter groups by schedule and order by priority/position; replace the old v1 product gist; preserve parsing of the old v2 catalog.

## User Scenarios & Testing

### User Story 1 - Browse a selected store catalog (Priority: P1)

As a customer, I select a store and browse its available products, packages and categories from the production API.

**Why this priority**: Catalog data is the foundation of shopping and must come from the same store-bound API as checkout.

**Independent Test**: Select an active store and verify its first catalog page and store content are rendered without data from another store.

**Acceptance Scenarios**:

1. **Given** an active store with catalog content, **When** a client requests its catalog, **Then** the response contains that store, its categories, products, packages and eligible storefront content.
2. **Given** an inactive or unauthorized store, **When** its catalog is requested, **Then** the API returns no catalog data and preserves existing store visibility rules.
3. **Given** more products than the page limit, **When** a client requests the next page, **Then** it receives the next products and an accurate `hasMoreProducts` value.

### User Story 2 - Find current catalog groups in order (Priority: P1)

As a customer, I see current commercial groups such as offers or best sellers in their configured order.

**Why this priority**: Groups are the requested v3 replacement for hard-coded product gists and provide scheduled merchandising.

**Independent Test**: Supply groups with active, future, and expired windows and differing priorities/positions; verify only current groups are returned in deterministic order.

**Acceptance Scenarios**:

1. **Given** a group with no start date or a start date at or before now and no end date or an end date after now, **When** the store catalog is requested, **Then** the group is eligible.
2. **Given** a future or expired group, **When** the catalog is requested, **Then** the group is omitted.
3. **Given** current groups, **When** priorities or positions differ, **Then** higher priority sorts first, then lower display position, then stable identifier.

### User Story 3 - Preserve compatibility with the prior catalog fixture (Priority: P2)

As a maintainer, I can still parse the prior v2 catalog fixture while clients move to the API contract.

**Why this priority**: Existing v2 content remains a migration/reference input, while new production catalog data must come from the API.

**Independent Test**: Parse the checked-in v2 fixture and verify its groups and scheduled fields are represented.

**Acceptance Scenarios**:

1. **Given** the checked-in v2 JSON fixture, **When** the compatibility parser reads it, **Then** every valid group is represented without falling back to a second production catalog source.

### Edge Cases

- A start timestamp equal to the request time is active; an end timestamp equal to the request time is expired.
- Invalid legacy schedule timestamps are excluded rather than displayed indefinitely.
- A page size below one or above the supported maximum is clamped; negative offsets become zero.
- A staff member may see catalog data only within the store scope granted by backend RBAC.
- Empty stores return valid empty lists and `hasMoreProducts: false`.
- Retrying or changing stores during pagination must not append data from the prior store.

## Requirements

### Functional Requirements

- **FR-001**: The backend MUST expose one store-scoped catalog request containing store, categories, scheduled groups, products, packages/items, portfolios, banners, and pagination state.
- **FR-002**: The backend MUST reject inactive stores and preserve current public and RBAC visibility rules for stores and items.
- **FR-003**: The backend MUST return only active products and packages for ordinary storefront browsing and MUST scope all results to the selected store.
- **FR-004**: The backend MUST bound product page size to 1–100 and normalize negative offsets to zero.
- **FR-005**: The backend MUST select only active commercial groups using inclusive starts and exclusive ends, ordering by priority descending, display position ascending, and stable identifier ascending.
- **FR-006**: Commercial groups MUST reuse the existing `CommercialCollection` data model; this feature MUST NOT introduce a duplicate group store.
- **FR-007**: The API contract MUST expose group priority and position and retain the existing `storefrontContent` query for other clients.
- **FR-008**: Android MUST load its selected store catalog from the shared GraphQL API, map products, packages/items and content, and request later pages as the customer scrolls.
- **FR-009**: Android MUST prevent catalog results from a previous store or page request from overwriting the currently selected store.
- **FR-010**: Android MUST retain a parser for the existing v2 JSON fixture as migration compatibility only; production browsing MUST use the shared API.
- **FR-011**: Unit tests MUST cover schedule boundaries, ordering, and v2 fixture parsing; API integration coverage MUST verify store isolation and pagination.

### Key Entities

- **Store**: Active branch/business that owns a distinct catalog.
- **Commercial collection / catalog group**: Existing store-scoped merchandising collection with a rule, product/category references, schedule, priority, and display order.
- **Product**: Sellable catalog item owned by one store and categorized by a global category.
- **Package**: Store-owned bundle of products and quantities.
- **Portfolio**: Existing presentation grouping associated with a commercial collection.
- **Home banner**: Scheduled store/global promotion that targets a collection or product.

## Success Criteria

### Measurable Outcomes

- **SC-001**: A single catalog request returns the first page and all required store content without combining records from another store.
- **SC-002**: 100% of unit-test fixtures sort groups by the specified schedule and ordering rules, including both time boundaries.
- **SC-003**: The previous v2 fixture parses successfully and yields all of its valid groups.
- **SC-004**: Android displays subsequent pages without duplicates and without mixing store results.
- **SC-005**: The shared API schema builds and Android compiles against the synchronized GraphQL contract.

## Assumptions

- Jira PIC-29 is authoritative for the requested scope; its dependency PIC-28 is already complete.
- The deployed production API uses GraphQL; the legacy REST gist is not a production source.
- Existing `CommercialCollection` fields `startsAt`, `endsAt`, `sortOrder`, and `priority` define a group; `sortOrder` maps to client `position`.
- The web storefront continues to use its existing content query and is not changed by this Android/API PIC.
- Product pagination is alphabetical by name to keep stable offset paging within a catalog snapshot; cursor pagination is outside this PIC.
