# Internal Request Metadata Contract

No public GraphQL operation or schema change.

## Gateway to subgraphs

- `authorization`: forwarded unchanged when present.
- `x-forwarded-for`: exactly one canonical IP resolved by Express at the public gateway; never the untrusted original chain.
- `user-agent`: forwarded unchanged when present.

The trust policy is a numeric hop count from `TRUST_PROXY_HOPS`. Production defaults to `1`, matching Render's appended visitor address; local/test defaults to `0`. Values outside integer range `0..8` fail startup. Downstream services must continue treating the gateway as their ingress and must not parse a client-provided chain themselves.
