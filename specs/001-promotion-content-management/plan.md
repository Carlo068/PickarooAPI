# Implementation Plan: Promotion Content Management

**Branch**: feature/PIC-138-promotion-content | **Date**: 2026-12-04 | **Spec**: specs/001-promotion-content-management/spec.md

**Input**: Feature specification for admin-managed products, collections, portfolios, and five banner slots shared by web and Android.

## Summary

Add store-aware promotion and portfolio models and safe GraphQL operations to the existing API. The API remains the authorization authority, reuses the current media provider, and exposes one bounded StorefrontContent query. Replace hardcoded web promotion data, add an admin campaign editor under the existing catalog route, and have Android render API-backed portfolios and open their collection results. Keep product/package CRUD within PIC-90.

## Technical Context

**Language/Version**: Node.js 20+ / JavaScript ES modules; TypeScript 6 and React 19; Kotlin/Jetpack Compose.

**Primary Dependencies**: Existing Apollo Federation gateway, Mongoose, Cloudinary SDK, React Apollo Client, Android Apollo Kotlin and existing image rendering components.

**Storage**: Existing MongoDB collections, Cloudinary media account and the existing Redis/Neo4j/RabbitMQ/ScyllaDB services. No new database or external service.

**Testing**: Node built-in test runner, Vitest/Testing Library, Gradle unit and Android UI tests already present in each repository.

**Target Platform**: Existing Render API, PickarooFrontend, and Android app.

**Project Type**: Existing full-stack web, API and mobile application.

**Performance Goals**: The home content is retrieved in one bounded API operation; no request per banner or portfolio. The query returns at most five banners, twelve collections and twelve portfolios. Collection product pages return at most 24 products. Only the current banner image is eagerly loaded; other banner and portfolio images are deferred.

**Constraints**: Preserve backward-compatible GraphQL fields; do not change production data or deployment; retain store scope and RBAC; media uploads are at most 5 MiB and use real content verification; no additional paid service.

**Scale/Scope**: Up to five banner slots per scope, twelve visible portfolios and collections per page, and paginated product results. Administrative lists remain bounded and searchable.

## Constitution Check

- **Service boundaries and shared contract**: Pass. Extend the existing mongoAPI subgraph, regenerate schema/api.graphql, and sync web/Android schemas.
- **Identity and authorization**: Pass. Use the current session permissions and store scope. Client visibility is not an authorization check.
- **Store and pricing invariants**: Pass. Collections and destinations filter to one selected store; orders and prices are read from the existing API.
- **Secure integrations**: Pass with hardening. Reuse Cloudinary and verify bytes, size, store scope and supported type before upload.
- **Accessible unified journeys**: Pass. Web admin/storefront and Android portfolios support Spanish/English and loading/empty/error/retry states.
- **Verify at the owning layer**: Pass. Unit/domain/API contract and client UI checks cover the changed rules.
- **Production boundaries**: Pass. No live migration, seed write, deployment, or production configuration change is part of this plan.

## Project Structure

Documentation for this feature is stored in this directory. Implementation spans:

- PickarooAPI: services/mongoAPI/src/domain/promotion-content.js; services/mongoAPI/src/infrastructure/models/{commercial-collection,portfolio,home-banner}.js; services/mongoAPI/src/infrastructure/models/index.js; services/mongoAPI/src/infrastructure/cloudinary.js; services/mongoAPI/src/schema.graphql; services/mongoAPI/src/index.js; services/mongoAPI/test/domain and test/integration; schema/api.graphql.
- PickarooFrontend: schema/api.graphql; src/graphql/operations.ts and generated src/gql; src/components/Storefront.tsx; src/catalog; src/pages/dashboard; src/dashboard/screens.ts; src/i18n/{en,es}.json; related tests.
- Pikaroo: app/src/main/graphql operations and schema; generated Apollo Kotlin types; app/src/main/java/com/example/pikaroo/ui/products and ui/home; corresponding unit and UI tests.

**Structure Decision**: Keep the established three-repository architecture. Backend owns data, filtering, authorization, validation, schedules and media authorization. Web owns administrative and promotional presentation. Android consumes the same portfolio contract and does not implement a second portfolio data source.

## Data and compatibility

The model additions are additive. Existing Product, Package, Order and Store documents are not rewritten. New optional GraphQL query fields do not alter existing query semantics. Retiring content uses isActive=false; physical deletion is not allowed while a reference exists. Store scope uses one canonical scopeKey (GLOBAL or store ID) to enforce unique slug/slot indexes.

## Implementation phases

1. Define and test pure scheduling, collection filtering, store resolution and destination validation.
2. Add Mongoose models, GraphQL inputs/outputs, API authorization and audit events.
3. Add bounded StorefrontContent and collection-product queries, compose the shared schema and test it.
4. Implement the web admin manager and replace client-defined banners/collections/portfolios.
5. Sync the Android schema and replace local portfolio examples with API data and collection navigation.
6. Validate permission, schedule, responsive, localization and failure states; update repository docs.

## Rollback

The release is additive. Rollback the API and clients together by reverting their PIC-138 commits. New campaign documents may remain safely stored but will be ignored by the previous clients. No destructive migration is required. Do not delete uploaded media automatically during rollback.
