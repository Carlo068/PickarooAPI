# Implementation Plan: Trusted Client IP on Render

**Branch**: `feature/PIC-157-trusted-forwarded-ip` | **Date**: 2026-12-08 | **Spec**: [spec.md](spec.md)

**Input**: Existing Jira work item PIC-157 and the approved Pickaroo architecture.

## Summary

Configure the public Express gateway to trust a bounded numeric proxy-hop count, resolve client addresses through Express `req.ip`, and forward only that canonical value to existing GraphQL subgraphs. Render production will use one trusted ingress hop; direct local/test traffic will trust none by default. No new service, datastore, or GraphQL field is needed.

## Technical Context

**Language/Version**: JavaScript ES modules, Node.js 20.11+.

**Primary Dependencies**: Express 5, Apollo Gateway, Apollo Server, `node:test`; no new dependency.

**Storage**: None. Existing Redis rate limits and ScyllaDB audit events continue unchanged.

**Testing**: Focused `node:test` for trust-hop parsing and an Express request passed through a simulated append-only ingress; API gateway build/runtime syntax verification. Full project testing remains separately tracked.

**Target Platform**: Render Node.js Web Service and local development.

**Project Type**: Existing GraphQL gateway in a microservice backend.

**Performance Goals**: Resolve client IP once per incoming request with Express's existing proxy-addr dependency; no extra network request or service.

**Constraints**: Never trust all proxies. Production uses `TRUST_PROXY_HOPS=1`, matching Render's documented rightmost appended visitor IP. Local/test default to `0`. Invalid values fail fast. The gateway re-emits a scalar address to internal subgraphs.

**Scale/Scope**: One gateway ingress configuration and the existing request metadata propagation path.

## Constitution Check

- **Shared GraphQL Contract**: PASS — no GraphQL schema change.
- **Backend-Owned Rules**: PASS — improves trustworthy rate-limit and audit metadata without moving enforcement to clients.
- **Service Boundaries**: PASS — uses the existing gateway and subgraphs.
- **Evidence-Based Quality**: PASS — focused security tests cover forged headers and configuration failures; full regression testing stays in the deferred low-priority QA work.
- **Operational Safety**: PASS — production default and Render Blueprint are explicit; no secrets or personal data are added to logs.

## Research Summary

1. Render documents that requests reach public web services through Cloudflare and Render load balancers, and recommends reading the client address from `X-Forwarded-For` for application-level rate limiting: [Render DDoS and client IP guidance](https://render.com/articles/how-render-handles-ddos-attacks).
2. Render's current proxying example reports that Render appends the visitor address to the right of `X-Forwarded-For`; Express documents that numeric trust counts traverse from the socket peer through the header from right to left: [Render proxying guide](https://render.com/articles/how-to-proxy-analytics-through-your-own-domain), [Express behind proxies](https://expressjs.com/guide/behind-proxies/).
3. Express warns against `trust proxy=true` and against assuming equal-length network paths without verifying topology. This implementation uses one explicit, configurable hop and documents the Render ingress assumption.

## Design

- Parse `TRUST_PROXY_HOPS` in `gateway/config.js`, defaulting to 1 only for production and 0 elsewhere. Accept a bounded non-negative integer and reject invalid configuration during startup.
- Before registering request middleware, call `app.set('trust proxy', trustedProxyHops())`.
- Extract context in a side-effect-free gateway module that uses `req.ip` with the socket address only as fallback; do not parse the raw header.
- Keep `AuthenticatedDataSource` as the internal boundary and set its outgoing `X-Forwarded-For` to the resolved scalar address.
- Document the setting in `gateway/.env.example`, `render.yaml`, and the README. No user-facing GraphQL contract changes.

## Data Model

No persisted entity changes. See [data-model.md](data-model.md) for request-only metadata.

## Project Structure

### Documentation (this feature)

```text
specs/006-trusted-client-ip/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/client-ip.md
├── checklists/requirements.md
├── checklists/security.md
└── tasks.md
```

### Source Code

```text
gateway/
├── config.js                 # strict, environment-aware trust-hop parsing
├── client-context.js         # canonical per-request metadata from Express
├── index.js                  # set Express trust proxy and use shared context
├── .env.example               # local and deployment variable guidance
└── test/
    ├── config.test.js         # trust-hop configuration cases
    └── client-context.test.js # spoofed-chain behavior through simulated ingress
render.yaml                   # explicit production hop count
README.md                     # operational behavior and ingress assumption
```

## Rollout and Rollback

Deploy the API gateway change through its existing Render service. The Blueprint sets `TRUST_PROXY_HOPS=1`; the runtime default is the same if the deployed service is not Blueprint-synced. Verify with a focused staging/smoke request when a non-production API service exists. Do not expose the resolved client IP in a public endpoint or ordinary logs. If the ingress topology changes, set a reviewed numeric hop count before relying on client-IP rate limits. Rollback is a code rollback; do not change production to `trust proxy=true` or restore raw-header parsing.

## Complexity Tracking

No constitution violations or new dependencies.
