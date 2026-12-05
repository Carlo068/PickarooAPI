# Quickstart: Promotion Content Management

## Local verification

1. Start the existing PickarooAPI services with the documented local configuration.
2. Run the backend unit tests and shared schema checks from PickarooAPI.
3. Run the PickarooFrontend typecheck, test suite and production build.
4. Run the Pikaroo unit tests and Android build; run relevant connected tests on an available emulator.
5. Sync schema/api.graphql to each client and regenerate web and Android GraphQL clients after schema changes.
6. Open the web admin as a user with catalog:manage and at least one assigned store. Verify a denied user cannot call the API mutation directly.
7. Create an in-window collection, a portfolio pointing at it, and banners for each valid destination type. Confirm the storefront filters products and all five slots remain deterministic.
8. Open the same store in Android. Confirm the portfolio title/image is fetched from the API and opens its collection's products.
9. Test before-start, active, expired, deactivated, empty, error, retry and cross-store cases with local fixtures.
10. Do not deploy or write production content during local verification.
