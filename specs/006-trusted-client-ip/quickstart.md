# Quickstart: Trusted Client IP

## Local

Direct local requests should not trust forwarded headers:

```sh
TRUST_PROXY_HOPS=0 npm run dev:gateway
```

Omitting the variable outside production also defaults to zero.

## Render

The Blueprint declares `TRUST_PROXY_HOPS=1` for `pickaroo-api`. Render appends the visitor IP at the right of `X-Forwarded-For`; Express trusts only the hop nearest the application and resolves `req.ip` from that chain. If Render changes its proxy topology, confirm the observed chain and update the numeric setting in the Blueprint before rollout.

## Focused verification

```sh
npm test --workspace=gateway
node --check gateway/index.js
git diff --check
```

These are focused checks for this security boundary, not a claim that the full application test plan has completed.
