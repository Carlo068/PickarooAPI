# Spec Analysis: Promotion Content Management

## Constitution and requirements review

- Existing API, MongoDB, Redis, Neo4j, RabbitMQ, ScyllaDB and Cloudinary responsibilities are preserved.
- Existing GraphQL fields remain backward compatible; new fields are additive and client schemas are synchronized.
- Backend permissions and store scope are authoritative; frontend visibility is only a usability layer.
- API, web, and Android share the same store-scoped content contract, including the five banner slots and portfolio data.
- Schedule equality, invalid destinations, no active data and provider errors are specified.
- Best Seller source and date scope are defined to avoid client-side analytics.
- Image upload and media cleanup have server-side authorization and ownership checks.
- User changes in the original API/web/Android working trees remain untouched.
- No paid new service, deployment, production content writes or production configuration changes are included.

## Clarification outcome

No open clarification marker remains. Choices with multiple plausible interpretations are documented in spec assumptions and research: five is the maximum slot count, portfolios point to collections, global content needs all-store scope, and both clients display one image with a separate CTA per configured banner.

## Plan consistency

The plan maps API persistence and permissions before client codegen, then web administration/storefront and Android portfolio consumption. The task list names the affected repositories and tests. PIC-90 remains the separate owner of product/package CRUD.
