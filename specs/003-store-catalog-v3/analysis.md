# Cross-Artifact Analysis: Store Catalog v3

**Date**: 2026-12-05
**Inputs**: `spec.md`, `plan.md`, `research.md`, `data-model.md`, `contracts/store-catalog.graphql.md`, `tasks.md`, and the PickarooAPI constitution.

## Clarification Review

No material clarification is required. Jira PIC-29 defines the catalog contents, schedule fields, ordering fields, compatibility criterion, and PIC-28 dependency. The README and current models settle the production API, existing commercial collection model, store boundary, and RBAC behavior. The spec records the bounded pagination and package-cap assumptions explicitly.

## Coverage and Consistency

| Requirement | Planned coverage | Current evidence | Result |
|---|---|---|---|
| FR-001 aggregate store catalog | API resolver/schema; Android Apollo query | Resolver and query present; API integration test added | Implemented; integration run pending |
| FR-002 store/RBAC visibility | Existing `storeVisible` and `storeFilterOf` | Resolver checks store visibility and filters product/package queries | Implemented |
| FR-003 store-scoped active inventory | Store filters | Product/package filters use the selected store and active-only mode | Implemented |
| FR-004 bounded page | API limit/offset and extra row | Resolver reads at most limit + 1 | Implemented; integration assertion pending |
| FR-005 schedule and deterministic group order | Shared domain function | API and Android tests cover schedule and ordering | Implemented; Android unit suite passed |
| FR-006 reuse current collection model | Mongoose commercial collection | `CatalogGroup` maps `CommercialCollection` | Implemented |
| FR-007 additive schema and compatibility | Shared schema plus existing query | Existing `storefrontContent` remains in SDL and resolver | Implemented |
| FR-008 API-backed Android catalog/paging | Repository, ViewModel, Compose view | Apollo query and scroll pagination added | Implemented; Android unit suite passed |
| FR-009 stale store responses | ViewModel state guards | Store switch clears data; success/error responses from old pages are discarded; tests added | Implemented; Android unit suite passed |
| FR-010 legacy fixture compatibility | `CatalogGroupMapper` | v2 fixture test passes as part of Android unit suite | Implemented |
| FR-011 test coverage | API, Android unit and integration tests | 15 targeted API unit tests and Android unit suite pass; integration requires local services | Partial verification |

## Findings and Actions

- **HIGH, environment verification**: the required API integration suite could not run because MongoDB is unavailable at `localhost:27017` and the local Docker daemon is not running. The repository's GitHub Actions workflow starts the isolated Compose services and runs `npm run test:integration`; use that required PR check as the integration gate before merge.
- **MEDIUM, compatibility**: extracting storefront content into a shared helper initially changed collection ordering. This was corrected so `storefrontContent` retains its legacy `sortOrder` behavior, while `storeCatalog` sorts groups by priority and then position. The integration test asserts both contracts.
- **LOW, documentation drift**: local Pickaroo commerce guidance references `docs/MATRIZ-RBAC.md`, which does not exist in this branch. This feature used the actual resolver helpers and README architecture. Repairing that unrelated documentation file is outside PIC-29.

## Constitution Check

- Shared GraphQL contract remains backward compatible and is generated from the API SDL.
- Store visibility and item ownership remain enforced in the backend.
- No new database, microservice, or production dependency is introduced.
- Tests cover schedule/order, legacy parsing, Android pagination, and store changes; integration awaits the isolated CI environment.
- No production or customer data was used by local checks.

## Checklist Result

The requirements checklist is complete: scope, boundaries, terminology, schedule semantics, measurable evidence, and cross-client responsibilities are unambiguous and consistent. Implementation readiness is limited only by the unavailable local integration services and pending PR checks.
