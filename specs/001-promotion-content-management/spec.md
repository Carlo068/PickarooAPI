# Feature Specification: Promotion Content Management

**Feature Branch**: `feature/PIC-138-promotion-content`

**Created**: 2026-12-04

**Status**: Implemented locally; verification in progress

**Input**: User request for professional Pickaroo product, collection, portfolio and five-slot banner management with product/collection calls to action, consistent across web and Android storefronts.

## User Scenarios & Testing

### User Story 1 - Manage promotional content (Priority: P1)

As an authorized store manager or administrator, I can create, edit, order, schedule, activate, deactivate and retire commercial collections, portfolios and homepage banners so shoppers see accurate and current store content.

**Why this priority**: Store content is currently hardcoded in clients and cannot be maintained safely by store staff.

**Independent Test**: Sign in with an authorized role, create a scheduled collection and a banner that targets it, refresh the admin page, and verify both saved values and permission enforcement.

**Acceptance Scenarios**:

1. **Given** an authorized manager for one store, **When** they create or edit content for that store, **Then** the saved content remains scoped to that store and is visible only to shoppers browsing that store.
2. **Given** a manager who is not assigned to a selected store, **When** they attempt to read or change that store's content, **Then** the service rejects the operation and changes nothing.
3. **Given** an administrator with all-store scope, **When** they create global content, **Then** the content is available to all eligible stores without creating duplicate store records.
4. **Given** content referenced by orders or audit history, **When** an administrator retires it, **Then** it becomes unavailable for new shopping while the historical record remains intact.

### User Story 2 - Discover active collections and banners (Priority: P1)

As a shopper, I can discover active collections such as Offers, Best Sellers and seasonal campaigns and follow a banner button to a valid product or collection.

**Why this priority**: The homepage's five banners and collection filters currently encode targets in client code; stale or expired promotions can send shoppers to the wrong place.

**Independent Test**: Configure five banner slots and collections with different dates and store scopes; browse each store and confirm that only eligible content appears and every button opens its configured destination.

**Acceptance Scenarios**:

1. **Given** a scheduled collection whose start time is in the future, **When** a shopper loads the store, **Then** the collection is not shown until its start time.
2. **Given** an expired or inactive collection, **When** a shopper loads the store, **Then** it is omitted from navigation and results.
3. **Given** a banner with a valid product destination, **When** a shopper presses its call-to-action button, **Then** they reach that available product in the correct store.
4. **Given** a banner with a valid collection destination, **When** a shopper presses its call-to-action button on web or Android, **Then** the collection results are filtered and ordered by the collection's current rules.
5. **Given** a banner slot, **When** either storefront renders it, **Then** it shows one responsive image and one separate accessible call-to-action control.
6. **Given** a missing, inactive or cross-store destination, **When** content is saved or published, **Then** the service rejects it or retires it safely and the storefront never exposes a broken destination.

### User Story 3 - See shared portfolios in both clients (Priority: P2)

As a shopper on web or Android, I can browse the same active, store-eligible portfolios and open the products or collection each portfolio represents.

**Why this priority**: Android currently displays local demonstration cards while the web also hardcodes portfolio cards; both clients need one source of truth.

**Independent Test**: Create or update a portfolio in admin, then load the same store in the web and Android clients and compare its identity, label, image and destination.

**Acceptance Scenarios**:

1. **Given** an active portfolio for a store, **When** either client loads that store, **Then** both clients show the same portfolio data from the shared service.
2. **Given** no portfolios are active, **When** either client opens the portfolio area, **Then** it shows a designed empty state and remains usable.
3. **Given** a portfolio request fails, **When** the shopper chooses retry, **Then** the client requests the data again without crashing or showing stale mock content as live data.

### Edge Cases

- Start and end times use UTC; equality at the start is active and equality at the end is expired.
- A store-specific collection can be combined with a global collection without duplicates; store-specific content takes precedence if both use the same slug.
- Best-seller selection has no eligible sales, or only canceled orders, in the selected period.
- An image upload is empty, oversized, mislabeled, unsupported or rejected by the media provider.
- All banner slots are empty, inactive or expired; the site presents a coherent fallback and no broken image or navigation.
- A product or collection destination becomes inactive after a banner is saved.
- Two administrators edit the same item concurrently; a stale edit receives a recoverable conflict rather than overwriting newer content.
- A manager tries to create global content or content for a store outside their assignment.

## Requirements

### Functional Requirements

- **FR-001**: The system MUST let authorized staff create, edit, order, schedule, activate, deactivate and retire commercial collections, portfolios and homepage banners.
- **FR-001a**: The authorized web admin workflow MUST also provide create, edit, activate/deactivate and retire operations for products and packages, including their names and image references, by connecting to the existing catalog API operations; it MUST not duplicate catalog persistence or bypass PIC-90's store-scoped rules.
- **FR-002**: Every content record MUST have a stable identity and a unique slug within its applicable store scope.
- **FR-003**: A commercial collection MUST support curated products, a category filter, active offers, and best sellers; it MUST support a defined product ordering, presentation image, optional store scope, start time and expiration time.
- **FR-004**: The service MUST evaluate collection dates in UTC and include only active, in-window content in shopper results.
- **FR-005**: The service MUST compute best sellers from completed, non-canceled orders for the selected store and period, with bounded result size and deterministic tie-breaking.
- **FR-006**: The service MUST expose active portfolios through shared data so web and Android display the same portfolio records; it MUST not treat local demo fixtures as production content.
- **FR-007**: The web and Android storefronts MUST support the same five ordered banner slots. Each rendered banner MUST contain a single promotional image and a separate accessible call-to-action button targeting exactly one existing product or collection.
- **FR-008**: Banner targets MUST be validated on save and at read time for activity and store compatibility; arbitrary external URLs MUST not be accepted.
- **FR-009**: The system MUST use the existing server-side media integration for promotional and catalog images, keep provider credentials server-side, validate actual file type and size, and return an optimized secure image reference.
- **FR-009a**: Authorized staff MUST be able to upload or replace product, collection, portfolio and banner images from the admin interface through the API media mutation; content forms MUST show previews and useful upload/validation failures.
- **FR-010**: Administrative mutations MUST enforce backend RBAC and store scope even if the client is bypassed. Global content MUST require all-store authority.
- **FR-011**: Retiring content MUST preserve records referenced by order history or audit events.
- **FR-012**: Admin forms MUST use backend-backed pickers for stores, categories, products, filters and destinations, include search for long lists, and present clear validation and save errors.
- **FR-013**: Web and Android MUST provide loading, empty, error and retry states for shared portfolios; the public web MUST also handle missing/expired banner content without broken navigation.
- **FR-014**: Content changes MUST invalidate relevant read caches so shoppers do not keep stale campaigns past a short bounded interval.
- **FR-015**: The feature MUST retain Spanish and English labels and accessible image alternatives, controls and focus behavior.
- **FR-016**: The solution MUST preserve the existing gateway, MongoDB, Redis, Neo4j RBAC, RabbitMQ, ScyllaDB, Cloudinary and GraphQL architecture; it MUST NOT require paid new services or GraphOS.

### Key Entities

- **Commercial Collection**: A named, ordered, optionally store-scoped campaign with a filtering rule, optional product/category references, presentation image, availability window and active state.
- **Portfolio**: A named, ordered, optionally store-scoped shopper grouping with description, image, available destination and active state.
- **Homepage Banner**: One of five ordered display slots with one image, accessible action label, exactly one validated product or collection destination, optional store scope, availability window and active state.
- **Media Asset**: A server-approved image reference with provider identifier, secure URL, verified content type, size and ownership/scope metadata.
- **Storefront Content**: The active collections, portfolios and banner records applicable to one store and one instant in time.

## Success Criteria

### Measurable Outcomes

- **SC-001**: A staff member with correct permissions can create or update one collection and one banner through admin without typing a product, store or destination identifier manually.
- **SC-001a**: A staff member with correct store scope can create or update a product/package name and image through the same catalog administration area using existing catalog mutations and server-side media upload.
- **SC-002**: At any tested instant, shoppers see no collection or banner before its start, after its end, or outside its store scope.
- **SC-003**: All five banner slots can be configured and reordered; each visible banner displays exactly one image and its button reaches the configured product or collection.
- **SC-004**: The portfolio name, image and destination returned for a store match across web and Android for the same service response.
- **SC-005**: Unsupported, mislabeled or oversized uploads and unauthorized cross-store writes are rejected without persisting a content record.
- **SC-006**: Opening the storefront requires no per-banner request; off-screen promotional images are deferred and long product lists remain bounded/paginated.
- **SC-007**: The affected contract, backend, web and Android checks pass locally, with separate evidence for each client and no production deployment implied.

## Assumptions

- Five banner slots is a maximum and stable layout, not a requirement to show a blank slot. Only configured, active, in-window banners render; if none are eligible, the existing homepage fallback remains usable.
- Both clients show the same store-specific banner data. Android adds a compact banner region to its current home and routes product and collection CTAs into its product view.
- Portfolios do not exist in the current production API. This feature adds the missing data model rather than duplicating a nonexistent backend structure.
- Product and package persistence and backend mutations retain their existing PIC-90 ownership. This feature must complete the web administration workflow by connecting those existing operations to the catalog screen, and must reuse the same secured media integration for product images.
- The existing Cloudinary-backed media module is reused; no storage vendor or paid dependency is added.
- Managers may manage content only within assigned stores. Global campaigns and global portfolios require the existing all-store administrative permission.
- Products with historical order references and retired content are deactivated rather than physically deleted.
