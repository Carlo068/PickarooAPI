# Tasks: Shared Hosted-Service Environment

**Input**: Design documents in `specs/002-hosted-service-environment/`

**Prerequisites**: `spec.md`, `plan.md`, and Jira PIC-121.

## Phase 1 - Define and load the shared environment

- [x] T001 Confirm PIC-121 acceptance details and inspect root/service environment-loading behavior without reading secret values.
- [x] T002 Add a root dotenv loader and apply it to supervisor, workspace start/dev, and migration commands.
- [x] T003 Add unit tests that prove root-file loading, shell-variable precedence, and optional absence in Render.

## Phase 2 - Add hosted-service aliases

- [x] T004 Add pure MongoDB, Neo4j, Redis, and RabbitMQ environment resolvers with full-URL precedence.
- [x] T005 Use the resolvers in API, migration, audit authentication, and event producer/consumer connections.
- [x] T006 Add `SCYLLA_*` aliases and safe data-center detection before constructing the standard ScyllaDB clients.
- [x] T007 Add unit coverage for aliases, TLS, URL escaping, and detected data center.

## Phase 3 - Document and isolate

- [x] T008 Add root `.env.example` with placeholders and update per-service examples and README.
- [x] T009 Add compatible optional Render Blueprint keys without changing the live Render service.
- [x] T010 Assert the integration child environment never points dotenv at the root `.env` and strips service credentials.

## Phase 4 - Verification and delivery

- [x] T011 Run workspace and repository tests, schema check, RBAC check, YAML parse, and workspace preloader checks.
- [ ] T012 Run integration harness only if existing local Docker dependencies are available; do not start Docker or modify production. (Not run: the Docker daemon is unavailable.)
- [ ] T013 Review diff, commit as Justin, open one PIC-121 PR; do not merge while the production auto-deploy restriction is in effect.
- [ ] T014 Update Jira with PR, merge and test evidence; keep PIC-121 open until delivery gates are satisfied.
