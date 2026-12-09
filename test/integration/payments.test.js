// Cuenta de pagos de la sucursal (PIC-165) con Stripe SIN configurar (la pila de pruebas
// nunca recibe STRIPE_*): el estado se consulta igual, las mutaciones responden
// SERVICE_UNAVAILABLE (PAYMENTS), quien no es el dueño recibe FORBIDDEN y el webhook que
// llega al gateway responde 503 porque mongoAPI no arranca su receptor.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ok, fails, forbidden, login, newUser, newStore, tokenOf } from './client.js';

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

test('Stripe webhook through the gateway answers 503 when mongoAPI has no webhook receiver', async () => {
  const res = await fetch(new URL('webhooks/stripe/accounts', process.env.IT_GATEWAY_URL), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' },
    body: JSON.stringify({ id: 'evt_it', object: 'v2.core.event', type: 'v2.core.account.updated' }),
  });
  assert.equal(res.status, 503);
});
