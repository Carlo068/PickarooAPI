# Store Catalog GraphQL Contract

```graphql
type CatalogGroup {
  id: ID!
  name: String!
  slug: String!
  description: String
  storeId: ID
  rule: CollectionRule!
  categoryId: ID
  productIds: [ID!]!
  imageUrl: String!
  imageAlt: String!
  priority: Int!
  position: Int!
  startsAt: DateTime
  endsAt: DateTime
}

type StoreCatalog {
  store: Store!
  categories: [Category!]!
  groups: [CatalogGroup!]!
  products: [Product!]!
  packages: [Package!]!
  portfolios: [Portfolio!]!
  banners: [HomeBanner!]!
  hasMoreProducts: Boolean!
}

type Query {
  storeCatalog(storeId: ID!, limit: Int = 48, offset: Int = 0): StoreCatalog!
}
```

**Visibility**: active store required; backend applies `storeVisible` and `storeFilterOf` rules. No role is accepted from the client.

**Ordering**: group priority descending, position ascending, identifier ascending. Products and packages are alphabetically ordered by name. `storefrontContent(storeId)` remains available.

**Pagination**: limit is clamped to 1–100; offset is clamped to zero or greater. `hasMoreProducts` is determined by reading at most one extra product.
