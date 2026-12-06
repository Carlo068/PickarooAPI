# PickarooAPI Constitution

## Core Principles

### I. Shared GraphQL Contract
`schema/api.graphql` is the contract consumed by Pickaroo clients. Contract changes MUST be deliberate, generated or synchronized to affected clients, and remain backward compatible unless a migration is included.

### II. Backend-Owned Commerce and Access Rules
The backend MUST enforce store scope, roles, permissions, catalog visibility, pricing, and order rules. A client presentation or supplied role MUST NOT grant access. A cart and order MUST belong to one store.

### III. Preserve Existing Service Boundaries
Changes MUST use the existing microservices and their documented responsibilities. A new service or third-party dependency requires a concrete need, ownership, failure behavior, and operational plan.

### IV. Evidence-Based Quality
Domain rules MUST have unit coverage; contract changes MUST have contract or integration coverage; affected clients MUST compile and their relevant behavior MUST be verified. Tests MUST NOT be weakened to hide a defect.

### V. Operational Safety and Traceability
Changes MUST preserve auditability, avoid secrets and personal data in logs, and document deployment order, data migration, rollback, and known verification limits when applicable.

## Product and Technical Constraints

- MongoDB is the source of truth for commerce data; Redis is a cache/session layer, Neo4j is authoritative for RBAC, RabbitMQ carries audit/security events, and ScyllaDB stores the audit log.
- Android and web MUST use the same customer account and the shared GraphQL API. Clients MUST NOT create parallel catalog sources when production data exists in the API.
- Store catalog queries MUST enforce active store and staff visibility, apply schedule windows in UTC, and bound pagination.
- Historical order data and audit history MUST remain intact when catalog data is retired or changed.
- Production runs on Render. Local checks MUST not imply production verification; production claims require deployment and smoke-test evidence.

## Development Workflow

- Work one Jira PIC at a time in an isolated feature branch and reviewable pull request. Preserve pre-existing local changes.
- Keep commits professional, in English, authored by the user's configured Git identity, and free of Codex co-author attribution.
- Before implementation, capture user journeys, measurable acceptance criteria, architecture decisions, tasks, and a consistency review in Spec Kit artifacts.
- Report exact verification commands and outcomes. Do not mark work complete in Jira until required repositories, reviews, merges, and deploy checks are complete.

## Governance

This constitution governs implementation decisions for PickarooAPI and its shared client contract. Amendments require a version increment and an updated amendment date. Every feature plan MUST check these principles before implementation and again before merge. Exceptions require a documented reason and must not weaken backend authorization, store isolation, audit integrity, or data safety.

**Version**: 1.0.0 | **Ratified**: 2026-12-05 | **Last Amended**: 2026-12-05
