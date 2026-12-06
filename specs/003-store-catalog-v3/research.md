# Research: Store Catalog v3

## Decisions

### Reuse commercial collections for groups

- **Decision**: `CatalogGroup` is a GraphQL view over existing `CommercialCollection` records; no MongoDB collection is added.
- **Rationale**: Commercial collections already store merchandising rules, product/category references, store scope, image, and schedule. A duplicate group model would fragment admin-authored content.
- **Alternative rejected**: Add a dedicated catalog-groups collection. It duplicates existing concepts and would require synchronization.

### Add priority while retaining sort order

- **Decision**: Add integer `priority` with default `0`; map `sortOrder` to the external `position` field.
- **Rationale**: Existing catalog v2 expresses priority and position separately, while the current commercial collection supports only presentation order.
- **Alternative rejected**: Overload `sortOrder` as priority. That cannot express both merchandising importance and within-priority sequence.

### Aggregate store catalog in GraphQL

- **Decision**: Expose a store-scoped query and retain `storefrontContent` unchanged.
- **Rationale**: Android can load core catalog content with one query; existing web callers remain compatible.
- **Alternative rejected**: Restore legacy REST `/shops/{id}/catalog`. Production's shared API contract is GraphQL.

### Bound product pages and packages

- **Decision**: Product limit 1–100, normalized nonnegative offset, stable name/ID order; packages limited to 100.
- **Rationale**: Avoid returning an unbounded product list while keeping deterministic existing alphabetical behavior.
- **Alternative rejected**: Fetch all catalog records and paginate only in Android; this increases transfer and memory.

### Preserve v2 parser only for compatibility

- **Decision**: Retain and unit-test JSON fixture parsing, but load production Android data through Apollo.
- **Rationale**: The Jira acceptance criterion requires old v2 parsing; the current product direction requires API-backed catalog data.
- **Alternative rejected**: Keep the JSON fixture as production source; it would diverge from real store inventory.

## Verified Existing Constraints

- `PickarooAPI/README.md` defines GraphQL as the client-facing shared API, MongoDB as commerce source of truth, Neo4j as RBAC authority, and store-specific products/packages.
- Resolver helpers `storeVisible` and `storeFilterOf` already enforce active-store visibility and item scope.
- Existing `storefrontContent` serves eligible banners, collections, and portfolios; it must remain available.
- Jira PIC-29 requires scheduled group filter/order tests and parsing the old v2 file; dependency PIC-28 is complete.
- `docs/MATRIZ-RBAC.md` is referenced by local guidance but absent on this branch; the actual resolver access helpers and README are the authoritative evidence used here.
