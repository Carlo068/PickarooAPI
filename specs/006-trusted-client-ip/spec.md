# Feature Specification: Trusted Client IP on Render

**Feature Branch**: `feature/PIC-157-trusted-forwarded-ip`

**Created**: 2026-12-08

**Status**: In Progress

**Input**: Jira PIC-157 — the gateway currently trusts the first value of the client-controlled `X-Forwarded-For` header, allowing rate-limit bypass and false audit attribution.

## User Scenarios & Testing

### User Story 1 - Attribute requests to the real client (Priority: P1)

Pickaroo's public API gateway derives a request's client IP from the trusted Render ingress chain. It passes one canonical address to internal subgraphs so authentication limits and audit records use the same address.

**Why this priority**: Rate limits and security audit attribution are unreliable if a caller can choose the IP address recorded by the backend.

**Independent Test**: Send a request through a simulated ingress that appends its observed client IP after a caller-supplied fake `X-Forwarded-For`; verify the gateway context selects the ingress-appended address and forwards only that canonical address.

**Acceptance Scenarios**:

1. **Given** a request behind Render with a caller-supplied fake address followed by Render's appended client address, **When** the gateway builds its request context, **Then** it selects the client address at the trusted end of the chain and ignores the fake value.
2. **Given** a request from the configured trusted proxy chain, **When** the gateway calls an internal subgraph, **Then** the subgraph receives a single canonical client IP, not the original caller-controlled chain.
3. **Given** local development without a proxy, **When** no trust-hop setting is provided, **Then** the gateway uses the socket peer address and does not trust forwarded headers.
4. **Given** an invalid proxy-hop setting, **When** the gateway starts, **Then** it fails with a clear configuration error rather than silently trusting an unsafe path.

## Edge Cases

- A caller prepends one or more forged IPs to `X-Forwarded-For`.
- The forwarding header is missing or empty; the socket peer is used.
- Proxy-hop configuration is negative, fractional, non-numeric, or outside the supported safe range.
- Local development sends a forged forwarding header while the trust-hop count is zero.
- A future change to Render's ingress path changes the number of hops; the value must remain configurable and documented.
- IPv4 and IPv6 addresses are passed as opaque values from Express without hand-written chain parsing.

## Requirements

### Functional Requirements

- **FR-001**: The API gateway MUST use Express's resolved `req.ip` rather than manually selecting an entry from the incoming `X-Forwarded-For` header.
- **FR-002**: The gateway MUST trust a numeric, configurable number of proxy hops and MUST NOT set `trust proxy` to `true`.
- **FR-003**: Production MUST default to the single Render ingress hop that appends the visitor IP; local and test environments MUST default to zero trusted hops.
- **FR-004**: `TRUST_PROXY_HOPS` MUST accept only an integer from `0` to `8` and MUST fail fast for invalid or out-of-range values.
- **FR-005**: The gateway MUST forward only the resolved client IP as the internal `X-Forwarded-For` value sent to PickarooAPI subgraphs.
- **FR-006**: Existing authorization, GraphQL schema, microservice boundaries, rate-limit storage, and audit event format MUST remain unchanged.
- **FR-007**: Focused tests MUST demonstrate that a forged left-hand header value does not override the address appended by the trusted ingress.
- **FR-008**: Deployment documentation MUST explain the production hop value and the security assumption that Render appends the visitor address at the rightmost end of the chain.

### Key Entities

- **Request context**: Per-request authorization, canonical client IP, and user agent propagated from the gateway to internal subgraphs.
- **Trusted proxy chain**: The network hops between the public client and the gateway; only the configured hops nearest the gateway are trusted.

## Success Criteria

### Measurable Outcomes

- **SC-001**: A focused gateway test proves a forged leftmost address cannot override the ingress-appended client IP.
- **SC-002**: With zero trusted hops, a supplied forwarding header never changes the address resolved from the socket.
- **SC-003**: Invalid `TRUST_PROXY_HOPS` configuration prevents startup with a clear message.
- **SC-004**: Internal subgraphs receive one normalized address, preserving existing rate-limit and audit consumers without a schema migration.

## Assumptions

- Render appends the visitor address at the rightmost end of `X-Forwarded-For`; this is documented by Render and must be rechecked if ingress topology changes.
- The public API gateway is the only internet-facing process; internal subgraphs receive requests through the gateway.
- Existing downstream code consumes the gateway-forwarded scalar address and does not need a schema or database change.
- Full system and production smoke testing remains tracked separately; this PIC includes focused security coverage and configuration/build verification.
