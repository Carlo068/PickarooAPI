# Implementation Plan: Shared Hosted-Service Environment

## Technical Context

- **Repository**: PickarooAPI; Node.js workspaces for `gateway`, `services/mongoAPI`, and `services/auditAPI`.
- **Current pattern**: Each service loads its own `.env`; Render injects process variables. mongoAPI and the audit worker consume Redis/RabbitMQ URLs; ScyllaDB uses `cassandra-driver`.
- **Constraints**: Preserve local service `.env` compatibility and every existing microservice. Do not copy the local secret-bearing `.env`, change Render, or deploy.
- **Dependencies**: `dotenv` is already used by every workspace; declare it at the root for the shared preloader.

## Design

1. Load the repository-root `.env` once in the production supervisor and through a Node preloader in each workspace npm command. Dotenv's default no-override behavior preserves shell and Render values.
2. Centralize pure builders for MongoDB, Neo4j, Redis and RabbitMQ connection values. Prefer full URLs; encode component credentials and the RabbitMQ vhost.
3. Extend ScyllaDB options with the `SCYLLA_*` aliases. For a configured hosted endpoint without a data center, use one temporary RoundRobin client to query `system.local`, close it, then create the normal data-center-aware client.
4. Keep integration subprocesses on their explicit test environment and point `DOTENV_CONFIG_PATH` to a nonexistent file.
5. Add a root `.env.example`, update Render Blueprint placeholders and README guidance, and retain the per-service examples as backward-compatible alternatives.

## Verification

- Run workspace unit suites and repository-level tests, schema check and RBAC check.
- Test environment builders with synthetic credentials only; never print or commit the local `.env`.
- Validate the Render YAML and workspace preloader commands without starting services or changing Render.
- Run the integration harness only if its local Docker dependencies are already available; it must not use the root `.env`.

## Rollback

Revert the PIC-121 commit. Existing variable names and per-service `.env` loading remain supported, so reverting only this feature restores the previous startup behavior. No migration or production data change is involved.
