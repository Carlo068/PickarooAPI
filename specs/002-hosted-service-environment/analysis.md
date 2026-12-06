# Spec Analysis: Shared Hosted-Service Environment

## Requirements and plan review

- One root `.env` is used by the three service processes; environment variables from Render/shell keep precedence.
- Full URLs take precedence over component fields; optional blank Blueprint values do not mask legacy names.
- Existing `NEO4J_USER`, `SCYLLADB_*`, and per-service `.env` patterns remain compatible.
- ScyllaDB auto-detection uses a short-lived probe with a round-robin policy, then uses the discovered data center with the normal policy.
- Integration tests continue to receive isolated test credentials and do not load root configuration.
- No GraphQL contract change, database migration, hosted service addition, production setting change, or deploy is required.

## Clarifications

- Full URLs win over host fields, matching the supplied root `.env` keys.
- MongoDB's database/user/password fields supplement a complete URI; no separate MongoDB host field was requested.
- The Scylla probe queries `system.local` through the supplied TLS/auth settings. If that query fails, the existing retry loop reports the service as unavailable rather than guessing a data center.
- The Render service currently has auto-deploy enabled for `main`; merging this PR would deploy production. The goal forbids production changes, so the PR must remain unmerged until that constraint is resolved.

## Implementation readiness

No code decision blocks the local implementation. The delivery gate is the explicit production-deploy restriction, not a code or test dependency.
