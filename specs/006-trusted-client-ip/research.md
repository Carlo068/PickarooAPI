# Research: Trusted Client IP on Render

## Decisions

### Use Express `req.ip` with one explicit Render hop

- **Decision**: Configure Express with a numeric hop count and use `req.ip`; production defaults to one trusted hop and non-production to zero.
- **Evidence**: Render describes its public ingress and says it appends the visitor address at the right of `X-Forwarded-For`. Express numeric trust walks from the socket peer and parses the header right to left.
- **Why**: The gateway can ignore caller-supplied values to the left of Render's appended value while retaining a configurable setting if the ingress changes.
- **Rejected**: Reading the leftmost value manually trusts a caller-controlled field. `trust proxy=true` trusts every hop and is explicitly warned against by Express. Trusting `CF-Connecting-IP` would introduce reliance on a separate header/provider-specific behavior instead of the ticket's verified Render forwarding chain.

### Normalize once at the public gateway

- **Decision**: Resolve the address at the gateway and forward it as one scalar `X-Forwarded-For` value to subgraphs.
- **Evidence**: Only the gateway is internet-facing; `AuthenticatedDataSource` already carries request metadata to the Mongo and audit subgraphs. Downstream event code reads the first forwarded address, which is safe when the gateway supplies one canonical value.
- **Why**: One trust boundary prevents different services from resolving the same chain differently and needs no GraphQL or persisted-data migration.

### Bound and validate configuration

- **Decision**: Allow integer hops from 0 through 8; reject all other non-empty values during startup.
- **Why**: Zero is useful for direct local/test traffic. A small upper bound prevents an accidental large-hop setting from trusting caller-controlled chain entries.

## References

- [Render: How Render handles DDoS attacks](https://render.com/articles/how-render-handles-ddos-attacks)
- [Render: How to proxy analytics through your own domain](https://render.com/articles/how-to-proxy-analytics-through-your-own-domain)
- [Express: Express behind proxies](https://expressjs.com/guide/behind-proxies/)

## Clarification Outcome

No unresolved product decisions remain. The Jira issue specifies the Render ingress, numeric trust-hop configuration, downstream propagation, test scope, and documentation requirement.
