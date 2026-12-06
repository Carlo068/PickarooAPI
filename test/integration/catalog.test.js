// Catálogo: precio efectivo con descuentos y stock derivado de los paquetes
// (README, secciones 4 y 5).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ok, tokenOf, newProduct, newPackage, seedStore, PRODUCT_FIELDS } from './client.js';

const SEED_PRODUCTS = [
  'Arrachera marinada', 'Chorizo argentino', 'Costilla de cerdo', 'Bistec de res', 'Pechuga de pollo', 'Limón con sal',
  'Plátano', 'Cebolla blanca', 'Nopales limpios', 'Tortillas de maíz', 'Carbón 3 kg',
];

test('products list the seed catalog with effectivePrice (15% on Plátano)', async () => {
  const centro = await seedStore();
  const { products } = await ok(`query($s: ID) { products(storeId: $s, limit: 100) { ${PRODUCT_FIELDS} } }`, { s: centro.id });
  assert.ok(products.every(p => p.store.id === centro.id));
  const byName = new Map(products.map(p => [p.name, p]));
  for (const name of SEED_PRODUCTS) assert.ok(byName.has(name), `missing seed product ${name}`);

  const platano = byName.get('Plátano');
  assert.equal(platano.price, 19.9);
  assert.equal(platano.activeDiscountPercent, 15);
  assert.ok(Math.abs(platano.effectivePrice - 19.9 * 0.85) < 0.006, `effectivePrice ${platano.effectivePrice}`);
  const arrachera = byName.get('Arrachera marinada');
  assert.equal(arrachera.activeDiscountPercent, 0);
  assert.equal(arrachera.effectivePrice, arrachera.price);
});

test('storeCatalog returns one store-scoped page with scheduled, priority-ordered groups', async () => {
  const store = await seedStore();
  const product = await newProduct({ storeId: store.id });
  const admin = await tokenOf('ADMIN');
  const now = Date.now();
  const createGroup = async (name, priority, sortOrder, startsAt, endsAt) => {
    const { createCommercialCollection } = await ok(
      `mutation($input: CommercialCollectionInput!) { createCommercialCollection(input: $input) { id } }`,
      { input: {
        name, slug: `catalog-v3-${name.toLowerCase().replaceAll(' ', '-')}-${now}-${sortOrder}`,
        storeId: store.id, rule: 'CURATED', productIds: [product.id],
        imageUrl: 'https://example.test/catalog.webp', imageAlt: name,
        priority, sortOrder, startsAt, endsAt,
      } }, admin,
    );
    return createCommercialCollection.id;
  };
  const currentStart = new Date(now - 60_000).toISOString();
  const currentEnd = new Date(now + 60_000).toISOString();
  const lowerPosition = await createGroup('Group lower position', 30, 2, currentStart, currentEnd);
  const higherPosition = await createGroup('Group higher position', 30, 8, currentStart, currentEnd);
  const higherPriority = await createGroup('Group higher priority', 60, 50, null, null);
  const future = await createGroup('Group future', 100, 0, new Date(now + 60_000).toISOString(), null);
  const expired = await createGroup('Group expired', 100, 1, null, new Date(now).toISOString());

  const { storeCatalog } = await ok(`query($s: ID!, $limit: Int!, $offset: Int!) {
    storeCatalog(storeId: $s, limit: $limit, offset: $offset) {
      store { id name }
      categories { id name }
      groups { id name priority position startsAt endsAt productIds }
      products { id name store { id } }
      packages { id }
      portfolios { id }
      banners { id slot }
      hasMoreProducts
    }
  }`, { s: store.id, limit: 100, offset: 0 });

  assert.equal(storeCatalog.store.id, store.id);
  assert.ok(storeCatalog.categories.length > 0);
  assert.ok(storeCatalog.products.every(item => item.store.id === store.id));
  assert.equal(storeCatalog.hasMoreProducts, false);
  const groupIds = storeCatalog.groups.map(group => group.id);
  assert.ok(groupIds.includes(higherPriority));
  assert.ok(groupIds.includes(lowerPosition));
  assert.ok(groupIds.includes(higherPosition));
  assert.ok(!groupIds.includes(future));
  assert.ok(!groupIds.includes(expired));
  assert.ok(groupIds.indexOf(higherPriority) < groupIds.indexOf(lowerPosition));
  assert.ok(groupIds.indexOf(lowerPosition) < groupIds.indexOf(higherPosition));

  const { storefrontContent } = await ok(`query($s: ID!) {
    storefrontContent(storeId: $s) { collections { id sortOrder priority } }
  }`, { s: store.id });
  const legacyOrder = storefrontContent.collections.map(item => item.id);
  assert.ok(legacyOrder.indexOf(lowerPosition) < legacyOrder.indexOf(higherPosition));
  assert.ok(legacyOrder.indexOf(higherPosition) < legacyOrder.indexOf(higherPriority));

  const firstPage = await ok(`query($s: ID!) { storeCatalog(storeId: $s, limit: 1) { products { id } hasMoreProducts } }`, { s: store.id });
  assert.equal(firstPage.storeCatalog.products.length, 1);
  assert.equal(firstPage.storeCatalog.hasMoreProducts, true);
});

test('effectivePrice applies the best current discount and ignores future ones', async () => {
  const product = await newProduct({ price: 250 });
  const ADD = `mutation($id: ID!, $input: DiscountInput!) { addProductDiscount(productId: $id, input: $input) { ${PRODUCT_FIELDS} discounts { percent isCurrent } } }`;
  const admin = await tokenOf('ADMIN');
  await ok(ADD, { id: product.id, input: { percent: 10, label: 'IT 10' } }, admin);
  await ok(ADD, { id: product.id, input: { percent: 20, label: 'IT 20' } }, admin);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  const { addProductDiscount } = await ok(ADD, { id: product.id, input: { percent: 50, label: 'IT futuro', startsAt: tomorrow } }, admin);
  assert.deepEqual(addProductDiscount.discounts.map(d => [d.percent, d.isCurrent]), [[10, true], [20, true], [50, false]]);

  // product(id) lee del caché de Redis: la copia se invalidó al agregar el descuento.
  const { product: read } = await ok(`query($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`, { id: product.id });
  assert.equal(read.activeDiscountPercent, 20);
  assert.equal(read.effectivePrice, 200);
});

test('the seed package availableStock is the scarcest of its products', async () => {
  const { packages } = await ok('{ packages { name price availableStock items { quantity product { stock isActive } } } }');
  const familiar = packages.find(p => p.name === 'Paquete Carne Asada Familiar (6 personas)');
  assert.ok(familiar, 'missing the seed package');
  assert.equal(familiar.items.length, 8);
  const expected = Math.min(...familiar.items.map(i => Math.floor(i.product.stock / i.quantity)));
  assert.equal(familiar.availableStock, expected);
});

test('a package availableStock follows its products stock and active flag', async () => {
  const a = await newProduct({ stock: 10 });
  const b = await newProduct({ stock: 3 });
  const pkg = await newPackage([{ productId: a.id, quantity: 2 }, { productId: b.id, quantity: 1 }]);
  assert.equal(pkg.availableStock, 3); // min(10 / 2, 3 / 1)

  const PKG = 'query($id: ID!) { package(id: $id) { availableStock } }';
  await ok('mutation($id: ID!) { setProductStock(id: $id, stock: 30) { id } }', { id: b.id }, await tokenOf('STAFF'));
  assert.equal((await ok(PKG, { id: pkg.id })).package.availableStock, 5);

  await ok('mutation($id: ID!) { setProductActive(id: $id, active: false) { id } }', { id: a.id }, await tokenOf('ADMIN'));
  assert.equal((await ok(PKG, { id: pkg.id })).package.availableStock, 0);
});
