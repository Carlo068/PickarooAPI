// Cuenta de pagos de la sucursal (PIC-165) con Stripe SIN configurar (la pila de pruebas
// nunca recibe STRIPE_*): el estado se consulta igual, las mutaciones responden
// SERVICE_UNAVAILABLE (PAYMENTS), quien no es el dueño recibe FORBIDDEN y el webhook que
// llega al gateway responde 503 porque mongoAPI no arranca su receptor. PIC-166: comprar con
// tarjeta responde SERVICE_UNAVAILABLE (PAYMENTS) sin apartar stock, y el efectivo sigue igual.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok, fails, forbidden, login, newUser, newStore, newStoreUser, tokenOf, newCustomer, newProduct, stockOf } from './client.js';

const MONGO_API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'services', 'mongoAPI');
const mongoose = createRequire(path.join(MONGO_API, 'package.json'))('mongoose');

// Acceso directo a pickaroodb_it: sin Stripe la pila no crea órdenes con tarjeta, así que se
// convierte una orden en efectivo en una con tarjeta sin pagar (lo que guardaría la compra).
async function setPayment(orderId, set) {
  const conn = await mongoose.createConnection(process.env.IT_MONGO_URI, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    await conn.db.collection('orders').updateOne({ _id: new mongoose.Types.ObjectId(orderId) }, { $set: set });
  } finally {
    await conn.close();
  }
}

const STATUS = 'query($s: ID!) { storePaymentAccount(storeId: $s) { storeId connected transfersStatus payoutsStatus requirementsDue cardPaymentsEnabled syncedAt } }';
const SESSION = 'mutation($s: ID!) { createStorePaymentOnboardingSession(storeId: $s) { clientSecret publishableKey expiresAt } }';
const LINK = 'mutation($s: ID!) { createStorePaymentDashboardLink(storeId: $s) { url expiresAt } }';
const REFRESH = 'mutation($s: ID!) { refreshStorePaymentAccount(storeId: $s) { connected } }';

async function storeWithOwner() {
  const store = await newStore();
  const user = await newUser('CUSTOMER');
  await ok('mutation($s: ID!, $u: ID!) { assignStoreOwner(storeId: $s, userId: $u) { role } }', { s: store.id, u: user.id }, await tokenOf('ADMIN'));
  const { token } = await login(user.email, user.password);
  return { store, token };
}

test('payments without Stripe: owner reads the stored status, mutations answer SERVICE_UNAVAILABLE (PAYMENTS), non-owners are FORBIDDEN', async () => {
  const { store, token } = await storeWithOwner();
  const vars = { s: store.id };

  const { storePaymentAccount } = await ok(STATUS, vars, token);
  assert.deepEqual(storePaymentAccount, {
    storeId: store.id, connected: false, transfersStatus: null, payoutsStatus: null, requirementsDue: false, cardPaymentsEnabled: false, syncedAt: null,
  });
  // ADMIN (stores:manage) también consulta el estado.
  assert.equal((await ok(STATUS, vars, await tokenOf('ADMIN'))).storePaymentAccount.connected, false);

  for (const mutation of [SESSION, LINK, REFRESH]) {
    const ext = await fails('SERVICE_UNAVAILABLE', mutation, vars, token);
    assert.equal(ext.service, 'PAYMENTS');
  }

  // Onboarding y panel: ni ADMIN ni el dueño de otra sucursal.
  const other = await storeWithOwner();
  await forbidden('STORE_NOT_ASSIGNED', SESSION, vars, await tokenOf('ADMIN'));
  await forbidden('STORE_NOT_ASSIGNED', LINK, vars, await tokenOf('ADMIN'));
  await forbidden('STORE_NOT_ASSIGNED', SESSION, vars, other.token);
  await forbidden('STORE_NOT_ASSIGNED', STATUS, vars, other.token);
  // El personal de una sucursal no consulta el estado (stores:manage).
  await forbidden('PERMISSION_REQUIRED', STATUS, vars, await tokenOf('MANAGER'));
  await fails('UNAUTHENTICATED', STATUS, vars);
});

test('Stripe webhooks (accounts and payments) through the gateway answer 503 when mongoAPI has no webhook receiver', async () => {
  for (const path of ['webhooks/stripe/accounts', 'webhooks/stripe/payments']) {
    const res = await fetch(new URL(path, process.env.IT_GATEWAY_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' },
      body: JSON.stringify({ id: 'evt_it', object: 'event', type: 'checkout.session.completed' }),
    });
    assert.equal(res.status, 503, path);
  }
});

const PAY_FIELDS = 'id status paymentMethod paymentStatus paymentExpiresAt checkoutUrl';
const CREATE_ORDER = `mutation($input: CreateOrderInput!) { createOrder(input: $input) { ${PAY_FIELDS} } }`;

test('card orders without Stripe: SERVICE_UNAVAILABLE (PAYMENTS) without holding stock; cash orders read CASH / NOT_REQUIRED', async () => {
  const store = await newStore();
  const product = await newProduct({ storeId: store.id, price: 120, stock: 5 });
  const customer = await newCustomer();
  const input = { userId: customer.id, mode: 'PICKUP', items: [{ productId: product.id, quantity: 1 }] };

  const { store: { acceptsCardPayments } } = await ok('query($id: ID!) { store(id: $id) { acceptsCardPayments } }', { id: store.id });
  assert.equal(acceptsCardPayments, false);

  for (const cardFlow of ['HOSTED_CHECKOUT', 'PAYMENT_SHEET']) {
    const ext = await fails('SERVICE_UNAVAILABLE', CREATE_ORDER, { input: { ...input, paymentMethod: 'CARD', cardFlow } }, customer.token);
    assert.equal(ext.service, 'PAYMENTS');
  }
  assert.equal(await stockOf(product.id), 5);

  const { createOrder } = await ok(CREATE_ORDER, { input }, customer.token);
  assert.deepEqual(
    [createOrder.status, createOrder.paymentMethod, createOrder.paymentStatus, createOrder.paymentExpiresAt, createOrder.checkoutUrl],
    ['PENDING', 'CASH', 'NOT_REQUIRED', null, null],
  );
  // PaymentSheet de una orden en efectivo: no espera pago.
  await fails('ORDER_NOT_AWAITING_PAYMENT', 'mutation($id: ID!) { createOrderPaymentSheet(orderId: $id) { clientSecret } }', { id: createOrder.id }, customer.token);
});

test('unpaid card orders (REQUIRES_PAYMENT, ABANDONED) are visible and movable only by their customer; once authorized the store sees them', async () => {
  const store = await newStore();
  const product = await newProduct({ storeId: store.id, price: 80, stock: 4 });
  const customer = await newCustomer();
  const staff = await newStoreUser('STAFF', store.id);
  const admin = await tokenOf('ADMIN');
  const input = { userId: customer.id, mode: 'PICKUP', items: [{ productId: product.id, quantity: 1 }] };
  const { createOrder: order } = await ok(CREATE_ORDER, { input }, customer.token);
  assert.equal(await stockOf(product.id), 3);
  // Plazo lejano: el barrido de la pila no la toca durante la prueba.
  await setPayment(order.id, {
    paymentMethod: 'CARD', paymentStatus: 'REQUIRES_PAYMENT',
    payment: { flow: 'HOSTED_CHECKOUT', livemode: false, amountCents: 8000, destination: 'acct_it', expiresAt: new Date(Date.now() + 3_600_000), fromCart: false },
  });

  const ORDER = `query($id: ID!) { order(id: $id) { ${PAY_FIELDS} } }`;
  const LIST = 'query($s: ID) { orders(storeId: $s, limit: 100) { id } }';
  const listed = async token => (await ok(LIST, { s: store.id }, token)).orders.map(o => o.id);

  assert.equal((await ok(ORDER, { id: order.id }, customer.token)).order.paymentStatus, 'REQUIRES_PAYMENT');
  for (const token of [staff.token, admin]) {
    assert.ok(!(await listed(token)).includes(order.id));
    await forbidden('ORDER_VIEW_DENIED', ORDER, { id: order.id }, token);
  }
  await forbidden('ORDER_STATUS_CHANGE_DENIED', 'mutation($id: ID!) { updateOrderStatus(id: $id, status: CONFIRMED) { id } }', { id: order.id }, staff.token);
  await fails('FORBIDDEN', 'mutation($id: ID!) { cancelOrder(id: $id) { id } }', { id: order.id }, admin);

  // Autorizada: la sucursal ya la ve.
  await setPayment(order.id, { paymentStatus: 'AUTHORIZED' });
  assert.ok((await listed(staff.token)).includes(order.id));
  assert.equal((await ok(ORDER, { id: order.id }, staff.token)).order.paymentStatus, 'AUTHORIZED');

  // Sin pagar, el cliente la cancela (sin Stripe no hay sesión que vencer): ABANDONED, stock repuesto y oculta otra vez.
  await setPayment(order.id, { paymentStatus: 'REQUIRES_PAYMENT' });
  const { cancelOrder } = await ok(`mutation($id: ID!) { cancelOrder(id: $id) { ${PAY_FIELDS} } }`, { id: order.id }, customer.token);
  assert.deepEqual([cancelOrder.status, cancelOrder.paymentStatus], ['CANCELLED', 'ABANDONED']);
  assert.equal(await stockOf(product.id), 4);
  assert.ok(!(await listed(staff.token)).includes(order.id));
  await forbidden('ORDER_VIEW_DENIED', ORDER, { id: order.id }, admin);
});
