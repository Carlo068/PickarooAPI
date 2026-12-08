# Data Model: Trusted Client IP

No database entity, GraphQL type, Redis key, or audit schema changes are required.

## Request-only metadata

| Field | Source | Lifetime | Consumers |
| --- | --- | --- | --- |
| `authorization` | Incoming request authorization header | One request | Pickaroo subgraph authentication |
| `clientIp` | Express `req.ip` after configured proxy trust | One request | Rate limits and security/audit metadata |
| `userAgent` | Incoming request user-agent header | One request | Existing security audit metadata |

The gateway serializes `clientIp` as a single address in the internal `X-Forwarded-For` header. Raw caller-supplied chain values are not passed to subgraphs.
