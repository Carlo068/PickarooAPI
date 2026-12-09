# Tasks: Trusted Client IP on Render

**Input**: Design documents from `specs/006-trusted-client-ip/`.

**Prerequisites**: `plan.md`, `spec.md`, `research.md`, `data-model.md`, `contracts/client-ip.md`.

## Phase 1: Gateway trust configuration

**Purpose**: Derive a verified client address at the sole public ingress.

- [x] T001 Add strict `trustedProxyHops(env)` parsing to `gateway/config.js`: default production to one hop, non-production to zero, accept only integers from 0 through 8, and fail fast otherwise.
- [x] T002 Add a side-effect-free request-context helper that reads Express `req.ip` and falls back only to the socket peer; update `gateway/index.js` to configure numeric Express proxy trust before request middleware and use the helper.
- [x] T003 Keep downstream propagation canonical: verify `AuthenticatedDataSource` sends only the resolved scalar address and document why existing consumers remain compatible.

## Phase 2: Focused security verification

**Purpose**: Prove caller-supplied chain entries cannot choose the backend address.

- [x] T004 Add focused tests for defaults, explicit values, invalid values, and a simulated append-only ingress where a forged caller value is followed by the actual peer address.
- [x] T005 Run `npm test --workspace=gateway`, syntax-check the gateway entry point, and `git diff --check`; record exact outcomes. Do not run the full monorepo test suite for this PIC.

## Phase 3: Production configuration and operations

**Purpose**: Keep Render's runtime trust boundary explicit and maintainable.

- [x] T006 Add `TRUST_PROXY_HOPS=1` to the Render Blueprint and the variable with local guidance to `gateway/.env.example`.
- [x] T007 Update `README.md` with the Render ingress assumption, local default, numeric configuration, subgraph propagation, and a safe rollback/topology-change note.
- [x] T008 Review the final diff against this spec, plan, constitution, and Jira PIC-157 acceptance criteria; prepare PR and merge without Codex author/co-author attribution. PR #44 merged as `243ea7d` by `JSalim07`.
