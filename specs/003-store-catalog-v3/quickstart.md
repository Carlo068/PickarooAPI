# Quickstart: Store Catalog v3

## API

```graphql
query StoreCatalog($storeId: ID!, $limit: Int!, $offset: Int!) {
  storeCatalog(storeId: $storeId, limit: $limit, offset: $offset) {
    store { id name }
    categories { id name }
    groups { id name priority position startsAt endsAt }
    products { id name price effectivePrice stock store { id name } }
    packages { id name price store { id name } items { productId quantity } }
    portfolios { id name collectionId }
    banners { id slot imageUrl collectionId productId }
    hasMoreProducts
  }
}
```

Use an active store ID and page with `limit: 48`, increasing `offset` by the number of returned products while `hasMoreProducts` is true.

## Checks

- `npm run schema:build`
- `npm run schema:check`
- `node --test services/mongoAPI/test/domain/promotion-content.test.js services/mongoAPI/test/domain/error-guard.test.js`
- `IT_REQUIRE=1 npm run test:integration` (requires local Compose services)
- From Pikaroo: `ANDROID_HOME=/Users/justin/Library/Android/sdk ./gradlew testDebugUnitTest`
