# GraphQL Contract Draft

The canonical contract remains the composed PickarooAPI schema. Names below are a design draft and must be validated with schema composition before code generation.

## Output types

- CommercialCollection: id, store, slug, name, description, imageUrl, imagePublicId, altTextEs, altTextEn, rule, sortBy, sortOrder, startsAt, endsAt, isActive.
- Portfolio: id, store, slug, title, description, imageUrl, imagePublicId, altTextEs, altTextEn, collection, sortOrder, startsAt, endsAt, isActive.
- HomeBanner: id, store, slot, imageUrl, imagePublicId, altTextEs, altTextEn, product, collection, startsAt, endsAt, isActive.
- StorefrontContent: banners, collections, portfolios.
- Storefront collection result pages return products and a bounded total/hasMore indicator.

## Queries

- storefrontContent(storeId: ID!): StorefrontContent! returns up to five eligible, merged banner slots plus active collections and portfolios.
- commercialCollections(storeId: ID, activeOnly: Boolean, limit: Int, offset: Int): [CommercialCollection!]! is for authorized management lists.
- portfolios(storeId: ID, activeOnly: Boolean, limit: Int, offset: Int): [Portfolio!]! is for authorized management lists; public app content comes from storefrontContent.
- collectionProducts(collectionId: ID!, storeId: ID!, limit: Int, offset: Int): ProductPage! filters product results using current collection rules.

## Mutations

- uploadPromotionImage(storeId: ID, dataUrl: String!): UploadedImage!; nullable storeId means global content and requires scope:all_stores.
- createCommercialCollection(input: CommercialCollectionInput!): CommercialCollection!
- updateCommercialCollection(id: ID!, input: CommercialCollectionUpdateInput!): CommercialCollection!
- setCommercialCollectionActive(id: ID!, active: Boolean!): CommercialCollection!
- createPortfolio(input: PortfolioInput!): Portfolio!
- updatePortfolio(id: ID!, input: PortfolioUpdateInput!): Portfolio!
- setPortfolioActive(id: ID!, active: Boolean!): Portfolio!
- createHomeBanner(input: HomeBannerInput!): HomeBanner!
- updateHomeBanner(id: ID!, input: HomeBannerUpdateInput!): HomeBanner!
- setHomeBannerActive(id: ID!, active: Boolean!): HomeBanner!

Every mutation checks session permission, store scope, target validity, input bounds and optimistic concurrency. Existing uploadCatalogImage remains unchanged for current clients.
