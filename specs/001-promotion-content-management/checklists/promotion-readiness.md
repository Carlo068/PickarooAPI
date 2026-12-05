# Promotion Readiness Checklist: Promotion Content Management

**Purpose**: Review the security, storefront data rules and client-ready states before implementation is complete
**Created**: 2026-12-04
**Feature**: [spec.md](../spec.md)

## Permissions and store scope

- [ ] Every management query/mutation enforces backend permission.
- [ ] Managers cannot read or write content outside assigned stores.
- [ ] Global content requires all-store scope and has deterministic store override behavior.

## Dates, targets and filtering

- [ ] UTC window boundaries are inclusive at start and exclusive at end.
- [ ] Product and collection targets are validated both when saved and when rendered.
- [ ] Best Sellers counts delivered orders only and is bounded by store and time range.
- [ ] Five banner slots remain unique within each scope.

## Images and performance

- [ ] Actual bytes, MIME, maximum size and transformation are checked server-side.
- [ ] Only referenced images can remain active; deletion cannot remove an asset still in use.
- [ ] Storefront fetches promotions in one bounded request and paginates products.
- [ ] Off-screen banner and portfolio images are deferred.

## Client experience

- [ ] Web uses exactly one image and one separate CTA per banner.
- [ ] Web and Android show the same API-backed portfolios for a store.
- [ ] Both clients provide loading, empty, error and retry states.
- [ ] Spanish/English, alt text, focus and narrow/wide layouts are verified.
