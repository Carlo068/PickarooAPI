# Proxy Trust Review Checklist

This checklist reviews the security requirements, not implementation status.

## Trust boundary

- [x] CHK009 Only the configured number of hops nearest the gateway is trusted.
- [x] CHK010 `trust proxy=true` and leftmost-header selection are forbidden.
- [x] CHK011 A trusted Render ingress address is normalized before forwarding to subgraphs.
- [x] CHK012 Invalid or excessive hop configuration fails closed during startup.

## Privacy and operations

- [x] CHK013 The public API does not expose the resolved IP or raw header.
- [x] CHK014 Existing session, rate-limit, and audit storage remain unchanged.
- [x] CHK015 The Render topology assumption and safe update procedure are documented.
