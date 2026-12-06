# Implementation Plan: Pickaroo Password Recovery

**Branch**: `feature/pic-141-password-recovery` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/005-password-recovery/spec.md`

## Summary

Add one-time password recovery to the existing Pickaroo identity, using the current API email and session infrastructure. The API will return a uniform request result, rate-limit by source IP and hashed normalized email, store only a hashed short-lived token, send through Resend using the configured customer web origin, atomically consume the token with the password update, and revoke prior sessions while a short-lived Redis gate blocks concurrent login/refresh. Web and Android will expose matching recovery screens and redeem the same API contract; no new account, service, or third-party package is introduced.

## Technical Context

**Language/Version**: Node.js 20.11+ for the API; Kotlin/Jetpack Compose for Android; TypeScript/React for web.

**Primary Dependencies**: Existing Apollo GraphQL subgraph, Mongoose, Redis client, Resend adapter, Android Apollo client, web Apollo client/router. No new dependency planned.

**Storage**: Existing MongoDB User document for token hash/expiry; existing Redis session and refresh-family store plus a short-lived per-user reset gate.

**Testing**: Existing Node `node:test` domain/integration suites and schema checks; Android unit/UI tests and Gradle build; web unit/UI tests and production build.

**Target Platform**: Existing Render API and static web deployment; Android app on supported Android versions.

**Project Type**: Federated GraphQL backend plus React web client and native Android app.

**Performance Goals**: Recovery requests and redemption must remain within the existing GraphQL and Resend adapter timeouts; throttled requests are bounded by Redis operations. Public status, response shape, and copy do not vary with account lookup or email-provider results.

**Constraints**: Do not disclose account existence through response status/body; never log passwords or reset tokens; support the existing Resend environment variables; ensure the same new password works in both clients; do not alter roles, branch assignments, or account identity.

**Scale/Scope**: One shared recovery flow for every eligible Pickaroo account and both client platforms; no migration of existing password hashes or accounts.

## Constitution Check

* Shared GraphQL contract: PASS — add the operation to the Mongo subgraph and regenerate the composed client schema.
* Backend-owned access and credential rules: PASS — API validates eligibility, token, policy, throttles, and revokes sessions; clients only present the flow.
* Preserve service boundaries: PASS — reuse MongoDB, Redis, RabbitMQ audit events, and the existing Resend adapter; no new service.
* Evidence-based quality: PASS — add API domain/contract tests and affected web/Android checks; retain all existing checks.
* Operational safety and traceability: PASS — do not log token/password; emit safe audit events; document environment, rollout, and rollback.

## Project Structure

### Documentation (this feature)

```text
specs/005-password-recovery/
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/password-recovery.graphql
├── checklists/requirements.md
└── tasks.md
```

### Source Code (repository root)

```text
services/mongoAPI/src/
├── auth.js                                 # gate login, refresh, and existing sessions during reset
├── index.js                                # request/redeem resolvers and safe audit events
├── schema.graphql                          # subgraph operations
└── infrastructure/
    ├── models/user.js                      # token hash and expiry fields
    ├── session-access.js                   # reject sessions while reset gate is held
    └── password-reset-email-template.js    # bilingual branded email/link
schema/api.graphql                          # regenerated public contract
services/mongoAPI/test/                     # token, throttling, privacy, race, and revocation coverage

PickarooFrontend (separate feature worktree/PR): login recovery entry, request screen, reset route, localization.
Pikaroo (separate feature worktree/PR): Android recovery request and reset-deep-link screens.
```

**Structure Decision**: Keep credential reset in the current Mongo-backed auth subgraph, share its public GraphQL contract across clients, and deliver web and Android UI in linked branches for this same Jira PIC. Use the existing Resend and Redis integrations.

## Complexity Tracking

No constitution violations or additional service/dependency are planned.
