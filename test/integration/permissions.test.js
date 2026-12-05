// Permisos: una operación denegada y una permitida por cada familia de
// permisos, y el alcance por sucursal del personal (README, sección 2).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ok, fails, forbidden, tokenOf, login, uid, today, newCustomer, newUser, newProduct, seedStore, createOrder, moveOrder, UPDATE_STATUS, ADDRESS,
  newDriver, acceptDelivery, ACCEPT_DELIVERY,
} from './client.js';

const permissionRequired = async (permission, query, variables, token) => {
  const ext = await forbidden('PERMISSION_REQUIRED', query, variables, token);
  assert.equal(ext.permission, permission);
};

test('users:manage: a customer cannot list users, an admin can', async () => {
  const USERS = '{ users(limit: 5) { id email } }';
  const customer = await newCustomer();
  await permissionRequired('users:manage', USERS, {}, customer.token);
  const { users } = await ok(USERS, {}, await tokenOf('ADMIN'));
  assert.ok(users.length > 0);
});

// Marketplace: las categorías son globales; crearlas exige además scope:all_stores (solo ADMIN).
test('catalog:manage + scope:all_stores: staff and a manager cannot create a category, an admin can', async () => {
  const CREATE = 'mutation($input: CategoryInput!) { createCategory(input: $input) { id name } }';
  await permissionRequired('catalog:manage', CREATE, { input: { name: `Denegada ${uid()}` } }, await tokenOf('STAFF'));
  await permissionRequired('scope:all_stores', CREATE, { input: { name: `Denegada ${uid()}` } }, await tokenOf('MANAGER'));
  const name = `Categoria IT ${uid()}`;
  const { createCategory } = await ok(CREATE, { input: { name } }, await tokenOf('ADMIN'));
  assert.equal(createCategory.name, name);
});

test('stock:manage: a delivery driver cannot set stock, staff can', async () => {
  const product = await newProduct({ stock: 10 });
  const SET = 'mutation($id: ID!, $stock: Int!) { setProductStock(id: $id, stock: $stock) { id stock } }';
  await permissionRequired('stock:manage', SET, { id: product.id, stock: 3 }, await tokenOf('DELIVERY'));
  const { setProductStock } = await ok(SET, { id: product.id, stock: 7 }, await tokenOf('STAFF'));
  assert.equal(setProductStock.stock, 7);
});

test('reports:view: staff cannot see the sales report, a manager can', async () => {
  const REPORT = 'query($from: DateTime!, $to: DateTime!) { salesReport(from: $from, to: $to) { itemId revenue } }';
  const range = { from: '2020-01-01T00:00:00.000Z', to: new Date(Date.now() + 86_400_000).toISOString() };
  await permissionRequired('reports:view', REPORT, range, await tokenOf('STAFF'));
  const { salesReport } = await ok(REPORT, range, await tokenOf('MANAGER'));
  assert.ok(Array.isArray(salesReport));
});

test('stores:manage: a manager cannot create a store, an admin can', async () => {
  const CREATE = 'mutation($input: StoreInput!) { createStore(input: $input) { id name isActive } }';
  await permissionRequired('stores:manage', CREATE, { input: { name: `Denegada ${uid()}`, address: ADDRESS } }, await tokenOf('MANAGER'));
  const name = `Sucursal IT ${uid()}`;
  const { createStore } = await ok(CREATE, { input: { name, address: ADDRESS } }, await tokenOf('ADMIN'));
  assert.equal(createStore.name, name);
  assert.equal(createStore.isActive, true);
});

test('owner scope: ADMIN assigns one owner; owner manages only their stores and staff', async () => {
  const admin = await tokenOf('ADMIN');
  const store = (await ok('mutation($input: StoreInput!) { createStore(input: $input) { id name } }', {
    input: { name: `Sucursal OWNER IT ${uid()}`, address: ADDRESS },
  }, admin)).createStore;
  const outsideStore = (await ok('mutation($input: StoreInput!) { createStore(input: $input) { id name } }', {
    input: { name: `Sucursal externa IT ${uid()}`, address: ADDRESS },
  }, admin)).createStore;
  const owner = await newUser('CUSTOMER');
  const ownerBefore = await login(owner.email, owner.password);

  const { assignStoreOwner } = await ok('mutation($s: ID!, $u: ID!) { assignStoreOwner(storeId: $s, userId: $u) { role stores { id } } }', {
    s: store.id, u: owner.id,
  }, admin);
  assert.equal(assignStoreOwner.role, 'OWNER');
  assert.deepEqual(assignStoreOwner.stores.map(s => s.id), [store.id]);
  await fails('UNAUTHENTICATED', '{ me { id } }', {}, ownerBefore.token);

  const ownerSession = await login(owner.email, owner.password);
  assert.equal(ownerSession.access.role, 'OWNER');
  assert.deepEqual(ownerSession.access.stores.map(s => s.id), [store.id]);
  const storeList = await ok('{ stores(activeOnly: false) { id } }', {}, ownerSession.token);
  assert.deepEqual(storeList.stores.map(s => s.id), [store.id]);
  await fails('STAFF_ACCOUNT_UNAVAILABLE', 'mutation($email: String!, $s: ID!, $r: UserRole!) { assignStoreStaffByEmail(email: $email, storeId: $s, role: $r) { role } }', {
    email: `missing-${uid()}@example.test`, s: store.id, r: 'STAFF',
  }, ownerSession.token);

  const staff = await newUser('CUSTOMER');
  const assigned = await ok('mutation($email: String!, $s: ID!, $r: UserRole!) { assignStoreStaffByEmail(email: $email, storeId: $s, role: $r) { role stores { id } } }', {
    email: staff.email.toUpperCase(), s: store.id, r: 'MANAGER',
  }, ownerSession.token);
  assert.equal(assigned.assignStoreStaffByEmail.role, 'MANAGER');
  const { storeStaff } = await ok('query($s: ID!) { storeStaff(storeId: $s) { id role } }', { s: store.id }, ownerSession.token);
  assert.equal(storeStaff.find(user => user.id === staff.id)?.role, 'MANAGER');

  await forbidden('STORE_NOT_ASSIGNED', 'mutation($id: ID!, $input: StoreUpdateInput!) { updateStore(id: $id, input: $input) { id } }', {
    id: outsideStore.id, input: { phone: '6140000000' },
  }, ownerSession.token);
  await forbidden('STORE_NOT_ASSIGNED', 'query($s: ID!) { storeStaff(storeId: $s) { id } }', { s: outsideStore.id }, ownerSession.token);
  assert.equal((await ok('query($id: ID!) { store(id: $id) { id } }', { id: outsideStore.id }, ownerSession.token)).store, null);

  const removed = await ok('mutation($u: ID!, $s: ID!) { removeStoreStaff(userId: $u, storeId: $s) { role stores { id } } }', {
    u: staff.id, s: store.id,
  }, ownerSession.token);
  assert.equal(removed.removeStoreStaff.role, 'CUSTOMER');
  const { storeStaff: emptyStaff } = await ok('query($s: ID!) { storeStaff(storeId: $s) { id } }', { s: store.id }, ownerSession.token);
  assert.deepEqual(emptyStaff, []);

  const replacementOwner = await newUser('CUSTOMER');
  await ok('mutation($s: ID!, $u: ID!) { assignStoreOwner(storeId: $s, userId: $u) { role } }', {
    s: store.id, u: replacementOwner.id,
  }, admin);
  assert.equal((await login(owner.email, owner.password)).access.role, 'CUSTOMER');
  assert.equal((await login(replacementOwner.email, replacementOwner.password)).access.role, 'OWNER');
});

test('audit:view: a manager cannot read the audit log, an admin can', async () => {
  const AUDIT = 'query($day: String) { auditEvents(category: SECURITY, day: $day, limit: 5) { id type } }';
  await permissionRequired('audit:view', AUDIT, { day: today() }, await tokenOf('MANAGER'));
  const { auditEvents } = await ok(AUDIT, { day: today() }, await tokenOf('ADMIN'));
  assert.ok(Array.isArray(auditEvents));
});

test('orders:prepare: a delivery driver cannot confirm an order, staff can', async () => {
  const customer = await newCustomer();
  const product = await newProduct();
  const order = await createOrder(customer, { items: [{ productId: product.id, quantity: 1 }] });
  const ext = await forbidden('ORDER_STATUS_CHANGE_DENIED', UPDATE_STATUS, { id: order.id, status: 'CONFIRMED' }, await tokenOf('DELIVERY'));
  assert.equal(ext.status, 'CONFIRMED');
  await moveOrder(order.id, ['CONFIRMED'], await tokenOf('STAFF'));
});

// PIC-76: el repartidor primero acepta la orden; después solo él la saca a reparto
// (el personal de mostrador recibe NOT_ASSIGNED_DRIVER, ya no ORDER_STATUS_CHANGE_DENIED).
test('orders:deliver: staff cannot accept or send out a delivery, the driver who accepted it can', async () => {
  const customer = await newCustomer();
  const product = await newProduct();
  const order = await createOrder(customer, { mode: 'DELIVERY', items: [{ productId: product.id, quantity: 1 }] });
  const staff = await tokenOf('STAFF');
  await moveOrder(order.id, ['CONFIRMED', 'PREPARING', 'READY'], staff);
  await permissionRequired('orders:deliver', ACCEPT_DELIVERY, { id: order.id }, staff);
  const driver = await newDriver();
  await acceptDelivery(order.id, driver.token);
  await forbidden('NOT_ASSIGNED_DRIVER', UPDATE_STATUS, { id: order.id, status: 'IN_DELIVERY' }, staff);
  await moveOrder(order.id, ['IN_DELIVERY', 'DELIVERED'], driver.token);
});

test('store scope: staff of another store cannot see or move orders of CARNYFRUT Centro', async () => {
  const admin = await tokenOf('ADMIN');
  const { createStore: norte } = await ok('mutation($input: StoreInput!) { createStore(input: $input) { id name } }', {
    input: { name: `Sucursal Norte IT ${uid()}`, address: ADDRESS },
  }, admin);
  const staff = await newUser('STAFF');
  const { assignUserToStore } = await ok('mutation($u: ID!, $s: ID!) { assignUserToStore(userId: $u, storeId: $s) { role stores { id } } }', { u: staff.id, s: norte.id }, admin);
  assert.deepEqual(assignUserToStore.stores.map(s => s.id), [norte.id]);
  const { token, access } = await login(staff.email, staff.password);
  assert.deepEqual(access.stores.map(s => s.id), [norte.id]);

  const centro = await seedStore();
  const customer = await newCustomer();
  const product = await newProduct();
  const inCentro = await createOrder(customer, { items: [{ productId: product.id, quantity: 1 }] });
  // Marketplace: la sucursal de la orden es la de sus artículos.
  const fromNorte = await newProduct({ storeId: norte.id });
  const inNorte = await createOrder(customer, { items: [{ productId: fromNorte.id, quantity: 1 }], storeId: norte.id });

  await forbidden('ORDER_STATUS_CHANGE_DENIED', UPDATE_STATUS, { id: inCentro.id, status: 'CONFIRMED' }, token);
  await forbidden('ORDER_VIEW_DENIED', 'query($id: ID!) { order(id: $id) { id } }', { id: inCentro.id }, token);
  const ext = await forbidden('STORE_NOT_ASSIGNED', 'query($s: ID) { orders(storeId: $s) { id } }', { s: centro.id }, token);
  assert.equal(ext.storeId, centro.id);

  // Lo de su sucursal sí: la ve en su listado y la puede confirmar.
  const { orders } = await ok('{ orders(limit: 100) { id store { id } } }', {}, token);
  assert.ok(orders.some(o => o.id === inNorte.id));
  assert.ok(orders.every(o => o.store.id === norte.id));
  await moveOrder(inNorte.id, ['CONFIRMED'], token);
  // El personal de Centro, en cambio, no ve la de Norte.
  await forbidden('ORDER_VIEW_DENIED', 'query($id: ID!) { order(id: $id) { id } }', { id: inNorte.id }, await tokenOf('STAFF'));
});
