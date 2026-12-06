# Feature Specification: Shared Hosted-Service Environment

**Feature Branch**: `feature/pic-121-hosted-env`

**Created**: 2026-12-05

**Status**: Implementation and local verification in progress

**Input**: PIC-121 — support the hosted-service environment names, share one repository-root `.env`, preserve prior names, update Render and examples, and isolate integration tests from the root file.

## User Scenarios & Testing

### User Story 1 - Configure the local API once (Priority: P1)

As a developer, I can configure the API, audit service, and gateway from one root `.env` so the three processes use the same service credentials and endpoints.

**Independent Test**: Start each process through its supported npm command with a temporary root `.env`; verify the root values are available and an already-set shell value is not replaced.

**Acceptance Scenarios**:

1. **Given** a root `.env`, **When** `npm start` or `npm run dev` starts the three services, **Then** all processes inherit its values.
2. **Given** Render has already injected a variable, **When** the root `.env` is loaded, **Then** the injected value remains authoritative.
3. **Given** the root `.env` is absent, **When** Render starts the service, **Then** startup continues with the supplied process environment.

### User Story 2 - Use hosted-service variable names safely (Priority: P1)

As an operator, I can configure MongoDB, Redis, Neo4j, RabbitMQ, and ScyllaDB using full URLs or the supported hosted-service fields without breaking older deployments.

**Independent Test**: Exercise each connection builder with URL precedence, field-based configuration, reserved characters in credentials, and legacy environment names.

**Acceptance Scenarios**:

1. **Given** both a full URL and component fields, **When** configuration is resolved, **Then** the complete URL takes precedence.
2. **Given** only host fields, **When** Redis or RabbitMQ configuration is resolved, **Then** the proper TLS scheme, port and encoded credentials/vhost are used.
3. **Given** legacy `NEO4J_USER` or `SCYLLADB_*` settings, **When** the service starts, **Then** those values still work.
4. **Given** a hosted ScyllaDB endpoint without a data-center value, **When** auditAPI starts, **Then** it detects the coordinator's local data center before creating the normal client.

### User Story 3 - Keep integration tests isolated (Priority: P1)

As a developer, I can run the integration harness without it loading the repository-root `.env` or using hosted credentials.

**Independent Test**: Assert the harness supplies a nonexistent `DOTENV_CONFIG_PATH` and excludes service credentials from child-process environments.

## Requirements

- **FR-001**: The root `.env` MUST be loaded by `npm start`, `npm run dev`, and workspace `start`, `dev`, and `migrate` commands.
- **FR-002**: Existing process-environment values MUST take precedence over root `.env` values.
- **FR-003**: MongoDB MUST accept URI plus optional database/user/password fields; Neo4j MUST prefer `NEO4J_USERNAME` and continue accepting `NEO4J_USER`.
- **FR-004**: Redis and RabbitMQ MUST accept a full URL or their documented host fields; a full URL MUST win when both forms are set.
- **FR-005**: ScyllaDB MUST accept `SCYLLA_HOST`, `SCYLLA_PORT`, `SCYLLA_USERNAME`, `SCYLLA_PASSWORD`, `SCYLLA_KEYSPACE`, and `SCYLLA_TLS`, preserve `SCYLLADB_*`, and detect the local data center when an endpoint is configured without one.
- **FR-006**: `render.yaml` and the root `.env.example` MUST document the supported configuration without containing real credentials.
- **FR-007**: The integration harness MUST NOT read the root `.env` or inherit hosted-service credentials from the caller's environment.
- **FR-008**: No Render service settings, environment values, databases, or live production state are changed by this feature.

## Assumptions

- `MONGODB_URI`, `REDIS_URL`, and `RABBITMQ_URL` are preferred when provided; component variables are alternatives.
- Root `.env` is local-only and remains git-ignored; Render continues to inject its values through its environment.
- Existing `SCYLLADB_*` names and per-service `.env` files remain available for older direct-start workflows.
- An endpoint that omits a ScyllaDB data center can answer `SELECT data_center FROM system.local` before the steady-state client starts.

## Success Criteria

- **SC-001**: All three services and migration scripts can load one root `.env` without overriding shell/Render values.
- **SC-002**: New and legacy variable names resolve to the expected connection options in unit tests.
- **SC-003**: Hosted ScyllaDB configuration can resolve its data center without hard-coding `datacenter1`.
- **SC-004**: The integration child environment cannot load the root `.env`.
- **SC-005**: The Render Blueprint and examples contain placeholders only, and no live Render changes occur.
