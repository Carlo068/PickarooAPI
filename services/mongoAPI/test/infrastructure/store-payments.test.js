// Cuenta de pagos de la sucursal (src/infrastructure/store-payments.js) con un Stripe y
// modelos falsos: autorización, una sola cuenta por sucursal (repetida y simultánea), el
// registro pendiente según el tipo de error, cambio de propietario, sesión incrustada, liga
// al panel, refresco y Stripe sin configurar. Sin red ni bases.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError } from '../../src/domain/errors.js';
import { PERMISSIONS } from '../../src/domain/access.js';
import { createStorePayments } from '../../src/infrastructure/store-payments.js';
import { withRedisLeaseLock } from '../../src/infrastructure/redis-lease-lock.js';

const STORE = '64b000000000000000000001';
const OTHER_STORE = '64b000000000000000000002';
const OWNER_ID = '64b0000000000000000000a1';
const NEW_OWNER_ID = '64b0000000000000000000a2';
const CONFIG = { configured: true, livemode: false, publishableKey: 'pk_test_123', webhookSecret: 'whsec_x' };

const owner = (id = OWNER_ID, stores = [STORE]) => ({ id, role: 'OWNER', permissions: [PERMISSIONS.STAFF_MANAGE], storeIds: stores, ownedStoreIds: stores });
const admin = { id: 'admin', role: 'ADMIN', permissions: [PERMISSIONS.STORES_MANAGE, PERMISSIONS.ALL_STORES, PERMISSIONS.STAFF_MANAGE], storeIds: [], ownedStoreIds: [] };
const manager = { id: 'mgr', role: 'MANAGER', permissions: [PERMISSIONS.CATALOG_MANAGE], storeIds: [STORE], ownedStoreIds: [] };
const ctxOf = currentUser => ({ currentUser });

// ---------- Modelos falsos ----------
function matches(doc, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some(f => matches(doc, f));
    const actual = doc[key];
    if (expected && typeof expected === 'object' && '$lte' in expected) return actual != null && actual <= expected.$lte;
    if (expected === null) return actual == null;
    return String(actual) === String(expected);
  });
}

function fakeAccounts() {
  const docs = [];
  let seq = 0;
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return {
    docs,
    async findOne(filter) { await tick(); const d = docs.find(x => matches(x, filter)); return d ? { ...d } : null; },
    async create(doc) {
      await tick();
      if (docs.some(x => String(x.storeId) === String(doc.storeId) && x.livemode === doc.livemode)) throw Object.assign(new Error('E11000'), { code: 11000 });
      const d = { _id: `rec${++seq}`, stripeAccountId: null, transfersStatus: null, payoutsStatus: null, requirementsDue: false, closed: false, syncedAt: null, ...doc };
      docs.push(d);
      return { ...d };
    },
    async deleteOne(filter) { const i = docs.findIndex(x => matches(x, filter)); if (i >= 0) docs.splice(i, 1); return { deletedCount: i >= 0 ? 1 : 0 }; },
    async findOneAndUpdate(filter, update) { await tick(); const d = docs.find(x => matches(x, filter)); if (!d) return null; Object.assign(d, update.$set); return { ...d }; },
  };
}

const finder = rows => ({ findById: id => ({ select: async () => rows[String(id)] ?? null }) });
const STORES = finder({ [STORE]: { _id: STORE, name: 'Frutería La Huerta' }, [OTHER_STORE]: { _id: OTHER_STORE, name: 'Otra' } });
const USERS = finder({ [OWNER_ID]: { _id: OWNER_ID, email: 'dueno@lahuerta.mx' }, [NEW_OWNER_ID]: { _id: NEW_OWNER_ID, email: 'nuevo@lahuerta.mx' } });

// ---------- Stripe falso ----------
const stripeError = (statusCode, type = 'StripeInvalidRequestError') => Object.assign(new Error('mensaje de Stripe con dueno@lahuerta.mx'), { statusCode, type, code: 'some_code', requestId: 'req_123' });

function v2Account(id, { transfers = 'pending', payouts = 'pending', deadline = 'currently_due', closed = false } = {}) {
  return {
    id, object: 'v2.core.account', livemode: false, closed,
    configuration: { recipient: { applied: true, capabilities: { stripe_balance: { stripe_transfers: { status: transfers }, payouts: { status: payouts } } } } },
    requirements: { summary: { minimum_deadline: { status: deadline } } },
  };
}

function fakeStripe() {
  const calls = { create: [], retrieve: [], sessions: [], links: [] };
  const byKey = new Map();
  const state = { failures: [], retrieved: { transfers: 'active', payouts: 'active', deadline: 'eventually_due' }, sessionError: null, linkError: null, createDelayMs: 0 };
  let n = 0;
  return {
    calls, state,
    accountSessions: {
      async create(params) {
        calls.sessions.push(params);
        if (state.sessionError) throw state.sessionError;
        return { object: 'account_session', account: params.account, client_secret: 'accs_secret_1', expires_at: 1_900_000_000, livemode: false, components: {} };
      },
    },
    v2: { core: {
      accounts: {
        async create(params, options) {
          calls.create.push({ params, options });
          if (state.createDelayMs) await new Promise(resolve => setTimeout(resolve, state.createDelayMs));
          const failure = state.failures.shift();
          if (failure) throw failure;
          // Idempotencia: la misma llave devuelve la misma cuenta.
          if (!byKey.has(options.idempotencyKey)) byKey.set(options.idempotencyKey, v2Account(`acct_${++n}`));
          return byKey.get(options.idempotencyKey);
        },
        async retrieve(id, params) {
          calls.retrieve.push({ id, params });
          if (state.retrieveError) throw state.retrieveError;
          return v2Account(id, state.retrieved);
        },
      },
      accountLinks: {
        async create(params) {
          calls.links.push(params);
          if (state.linkError) throw state.linkError;
          return { object: 'v2.core.account_link', account: params.account, url: 'https://connect.stripe.com/express/abc', expires_at: '2026-12-08T12:00:00.000Z', livemode: false, use_case: params.use_case };
        },
      },
    } },
  };
}

function redisFixture() {
  const leases = new Map();
  return {
    isReady: true,
    async eval(script, { keys, arguments: args }) {
      const key = keys[0];
      if (script.includes("'NX'")) {
        if (leases.has(key)) return 0;
        leases.set(key, args[0]);
        return 1;
      }
      if (leases.get(key) === args[0]) leases.delete(key);
      return 1;
    },
  };
}

function setup({ stripe = fakeStripe(), config = CONFIG, withLock = withRedisLeaseLock, keys } = {}) {
  const Accounts = fakeAccounts();
  const events = [];
  const logs = [];
  let keySeq = 0;
  const payments = createStorePayments({
    StorePaymentAccount: Accounts, Store: STORES, User: USERS,
    stripe, config, redisClient: redisFixture(), withLock,
    emitEvent: (event, ctx) => events.push({ event, ctx }),
    category: 'ADMIN',
    requireAuth: ctx => {
      if (!ctx.currentUser) throw new DomainError('Sin sesión.', 'UNAUTHENTICATED');
      return ctx.currentUser;
    },
    deny: denial => { throw new DomainError('Denegado.', 'FORBIDDEN', denial); },
    refreshUrl: 'https://web.test/sucursal/pagos',
    now: () => new Date('2026-12-08T10:00:00.000Z'),
    newCreationKey: keys ?? (() => `key-${++keySeq}`),
    logger: { error: line => logs.push(line), warn: line => logs.push(line), log: () => {} },
  });
  return { payments, Accounts, stripe, events, logs, Q: payments.Query, M: payments.Mutation };
}

const rejectsWith = async (promise, code, extra = {}) => assert.rejects(promise, error => {
  assert.equal(error.extensions?.code, code, `${error.extensions?.code}: ${error.message}`);
  for (const [k, v] of Object.entries(extra)) assert.equal(error.extensions[k], v, k);
  return true;
});

const session = (M, user = owner(), storeId = STORE) => M.createStorePaymentOnboardingSession(null, { storeId }, ctxOf(user));

describe('autorización', () => {
  test('sesión y liga: solo el OWNER de la sucursal; ADMIN, personal y otro OWNER reciben FORBIDDEN antes de buscar la sucursal', async () => {
    const { M, stripe } = setup();
    for (const user of [admin, manager, owner('other', [OTHER_STORE])]) {
      await rejectsWith(session(M, user), 'FORBIDDEN', { reason: 'STORE_NOT_ASSIGNED', storeId: STORE });
      await rejectsWith(M.createStorePaymentDashboardLink(null, { storeId: STORE }, ctxOf(user)), 'FORBIDDEN', { reason: 'STORE_NOT_ASSIGNED' });
    }
    // Una sucursal que no existe tampoco se revela a quien no es su dueño.
    await rejectsWith(session(M, admin, '64b0000000000000000000ff'), 'FORBIDDEN');
    await rejectsWith(session(M, null), 'UNAUTHENTICATED');
    assert.equal(stripe.calls.create.length, 0);
  });

  test('estado y refresco: el OWNER o stores:manage; el personal, PERMISSION_REQUIRED; otro OWNER, STORE_NOT_ASSIGNED', async () => {
    const { Q, M } = setup();
    for (const user of [owner(), admin]) {
      assert.equal((await Q.storePaymentAccount(null, { storeId: STORE }, ctxOf(user))).connected, false);
      assert.equal((await M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(user))).connected, false);
    }
    await rejectsWith(Q.storePaymentAccount(null, { storeId: STORE }, ctxOf(manager)), 'FORBIDDEN', { reason: 'PERMISSION_REQUIRED', permission: PERMISSIONS.STORES_MANAGE });
    await rejectsWith(M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(owner('other', [OTHER_STORE]))), 'FORBIDDEN', { reason: 'STORE_NOT_ASSIGNED' });
    await rejectsWith(Q.storePaymentAccount(null, { storeId: STORE }, ctxOf(null)), 'UNAUTHENTICATED');
  });

  test('sucursal inexistente o id inválido: NOT_FOUND (después de la autorización)', async () => {
    const { Q } = setup();
    await rejectsWith(Q.storePaymentAccount(null, { storeId: '64b0000000000000000000ff' }, ctxOf(admin)), 'NOT_FOUND', { entity: 'STORE' });
    await rejectsWith(Q.storePaymentAccount(null, { storeId: 'no-es-un-id' }, ctxOf(admin)), 'NOT_FOUND', { entity: 'STORE' });
  });
});

describe('Stripe sin configurar', () => {
  test('el estado se consulta igual; las mutaciones responden SERVICE_UNAVAILABLE (PAYMENTS)', async () => {
    const { Q, M } = setup({ stripe: null, config: { configured: false, livemode: false, publishableKey: null } });
    assert.deepEqual(await Q.storePaymentAccount(null, { storeId: STORE }, ctxOf(owner())), {
      storeId: STORE, connected: false, transfersStatus: null, payoutsStatus: null, requirementsDue: false, cardPaymentsEnabled: false, syncedAt: null,
    });
    await rejectsWith(session(M), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
    await rejectsWith(M.createStorePaymentDashboardLink(null, { storeId: STORE }, ctxOf(owner())), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
    await rejectsWith(M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(owner())), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
  });

  test('la autorización va antes que la configuración', async () => {
    const { M } = setup({ stripe: null, config: { configured: false } });
    await rejectsWith(session(M, admin), 'FORBIDDEN');
  });

  test('sin llave publicable el onboarding no está disponible, la liga y el refresco sí', async () => {
    const { M, Accounts } = setup({ config: { ...CONFIG, publishableKey: null } });
    await rejectsWith(session(M), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
    assert.equal(Accounts.docs.length, 0);
    await rejectsWith(M.createStorePaymentDashboardLink(null, { storeId: STORE }, ctxOf(owner())), 'PAYMENT_ACCOUNT_REQUIRED');
  });
});

describe('crear la cuenta: una por sucursal y modo', () => {
  test('la primera sesión crea la cuenta con los parámetros congelados y la creationKey como idempotencyKey', async () => {
    const { M, Accounts, stripe, events } = setup();
    const result = await session(M);
    assert.deepEqual(result, { clientSecret: 'accs_secret_1', publishableKey: 'pk_test_123', expiresAt: new Date(1_900_000_000 * 1000) });
    assert.equal(stripe.calls.create.length, 1);
    const [{ params, options }] = stripe.calls.create;
    assert.deepEqual(options, { idempotencyKey: 'key-1' });
    assert.equal(params.contact_email, 'dueno@lahuerta.mx');
    assert.equal(params.display_name, 'Frutería La Huerta');
    assert.deepEqual(params.metadata, { storeId: STORE });
    assert.equal(Accounts.docs.length, 1);
    assert.deepEqual(
      (({ storeId, livemode, ownerUserId, contactEmail, displayName, creationKey, stripeAccountId, transfersStatus, payoutsStatus, requirementsDue }) =>
        ({ storeId, livemode, ownerUserId, contactEmail, displayName, creationKey, stripeAccountId, transfersStatus, payoutsStatus, requirementsDue }))(Accounts.docs[0]),
      { storeId: STORE, livemode: false, ownerUserId: OWNER_ID, contactEmail: 'dueno@lahuerta.mx', displayName: 'Frutería La Huerta', creationKey: 'key-1', stripeAccountId: 'acct_1', transfersStatus: 'PENDING', payoutsStatus: 'PENDING', requirementsDue: true },
    );
    assert.equal(stripe.calls.sessions[0].account, 'acct_1');
    const created = events.filter(e => e.event.type === 'STORE_PAYMENT_ACCOUNT_CREATED');
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].event.metadata, { storeId: STORE, livemode: false, transfersStatus: 'PENDING', payoutsStatus: 'PENDING' });
    assert.ok(!JSON.stringify(created[0].event).includes('dueno@lahuerta.mx'));
  });

  test('sesiones repetidas reusan la cuenta: Stripe crea una sola vez', async () => {
    const { M, Accounts, stripe } = setup();
    await session(M);
    await session(M);
    await session(M);
    assert.equal(stripe.calls.create.length, 1);
    assert.equal(stripe.calls.sessions.length, 3);
    assert.ok(stripe.calls.sessions.every(s => s.account === 'acct_1'));
    assert.equal(Accounts.docs.length, 1);
  });

  test('sesiones simultáneas (con el lock): una sola cuenta', async () => {
    const stripe = fakeStripe();
    stripe.state.createDelayMs = 30;
    const { M, Accounts } = setup({ stripe });
    const results = await Promise.all([session(M), session(M), session(M)]);
    assert.equal(results.length, 3);
    assert.equal(stripe.calls.create.length, 1);
    assert.equal(Accounts.docs.length, 1);
    assert.ok(stripe.calls.sessions.every(s => s.account === 'acct_1'));
  });

  test('sin lock (p. ej. vencido): el índice único y la creationKey compartida dan la misma cuenta', async () => {
    const stripe = fakeStripe();
    const { M, Accounts } = setup({ stripe, withLock: (_redis, _key, work) => work() });
    await Promise.all([session(M), session(M), session(M)]);
    assert.equal(Accounts.docs.length, 1);
    assert.ok(stripe.calls.create.length >= 1);
    assert.deepEqual(new Set(stripe.calls.create.map(c => c.options.idempotencyKey)), new Set(['key-1']));
    assert.ok(stripe.calls.sessions.every(s => s.account === 'acct_1'));
  });

  test('el modo se guarda en el registro: una cuenta de pruebas no se reusa en producción', async () => {
    const stripe = fakeStripe();
    const test1 = setup({ stripe });
    await session(test1.M);
    const live = setup({ stripe, config: { ...CONFIG, livemode: true, publishableKey: 'pk_live_123' } });
    live.Accounts.docs.push(...test1.Accounts.docs); // misma colección
    await session(live.M);
    assert.equal(live.Accounts.docs.length, 2);
    assert.deepEqual(live.Accounts.docs.map(d => d.livemode).sort(), [false, true]);
    assert.equal(stripe.calls.create.length, 2);
  });
});

describe('registro pendiente según el error de Stripe', () => {
  for (const [label, error] of [
    ['red', Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' })],
    ['5xx', stripeError(500, 'StripeAPIError')],
    ['429', stripeError(429, 'StripeRateLimitError')],
    ['409 (misma petición en curso)', stripeError(409, 'StripeIdempotencyError')],
  ]) {
    test(`${label}: se conserva y el reintento envía la misma creationKey`, async () => {
      const { M, Accounts, stripe, logs } = setup();
      stripe.state.failures.push(error);
      await rejectsWith(session(M), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
      assert.equal(Accounts.docs.length, 1);
      assert.equal(Accounts.docs[0].stripeAccountId, null);
      await session(M);
      assert.deepEqual(stripe.calls.create.map(c => c.options.idempotencyKey), ['key-1', 'key-1']);
      assert.deepEqual(stripe.calls.create[0].params, stripe.calls.create[1].params);
      assert.equal(Accounts.docs[0].stripeAccountId, 'acct_1');
      assert.ok(logs.some(l => l.includes('v2.core.accounts.create')));
    });
  }

  test('rechazo definitivo (4xx): se borra y el siguiente intento usa otra creationKey', async () => {
    const { M, Accounts, stripe } = setup();
    stripe.state.failures.push(stripeError(400));
    await rejectsWith(session(M), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
    assert.equal(Accounts.docs.length, 0);
    await session(M);
    assert.deepEqual(stripe.calls.create.map(c => c.options.idempotencyKey), ['key-1', 'key-2']);
    assert.equal(Accounts.docs.length, 1);
  });

  test('el error de Stripe no llega al cliente y el registro solo lleva type, code, status y requestId', async () => {
    const { M, stripe, logs } = setup();
    stripe.state.failures.push(stripeError(400));
    await assert.rejects(session(M), error => {
      assert.equal(error.extensions.code, 'SERVICE_UNAVAILABLE');
      assert.ok(!error.message.includes('dueno@lahuerta.mx'));
      return true;
    });
    const line = logs.find(l => l.includes('v2.core.accounts.create'));
    assert.match(line, /type=StripeInvalidRequestError code=some_code status=400 requestId=req_123/);
    assert.ok(!logs.join('\n').includes('dueno@lahuerta.mx'));
  });

  test('fallo al abrir la sesión (la cuenta ya existe): SERVICE_UNAVAILABLE y la cuenta se conserva', async () => {
    const { M, Accounts, stripe } = setup();
    stripe.state.sessionError = stripeError(500, 'StripeAPIError');
    await rejectsWith(session(M), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
    assert.equal(Accounts.docs[0].stripeAccountId, 'acct_1');
  });
});

describe('cambio de propietario', () => {
  test('el nuevo OWNER no continúa la cuenta del anterior: PAYMENT_ACCOUNT_OWNER_CHANGED', async () => {
    const { M, stripe } = setup();
    await session(M);
    const newOwner = owner(NEW_OWNER_ID);
    await rejectsWith(session(M, newOwner), 'PAYMENT_ACCOUNT_OWNER_CHANGED');
    await rejectsWith(M.createStorePaymentDashboardLink(null, { storeId: STORE }, ctxOf(newOwner)), 'PAYMENT_ACCOUNT_OWNER_CHANGED');
    assert.equal(stripe.calls.create.length, 1);
    assert.equal(stripe.calls.sessions.length, 1);
  });

  test('un registro pendiente del anterior se descarta: el nuevo OWNER crea su cuenta', async () => {
    const { M, stripe, Accounts } = setup();
    stripe.state.failures.push(stripeError(503, 'StripeAPIError'));
    await rejectsWith(session(M), 'SERVICE_UNAVAILABLE');
    await session(M, owner(NEW_OWNER_ID));
    assert.equal(stripe.calls.create.length, 2);
    assert.equal(Accounts.docs.length, 1);
    assert.equal(String(Accounts.docs[0].ownerUserId), String(NEW_OWNER_ID));
  });

  test('el estado lo sigue consultando el OWNER actual', async () => {
    const { M, Q } = setup();
    await session(M);
    assert.equal((await Q.storePaymentAccount(null, { storeId: STORE }, ctxOf(owner(NEW_OWNER_ID)))).connected, true);
  });
});

describe('liga al panel', () => {
  test('sin cuenta conectada: PAYMENT_ACCOUNT_REQUIRED, sin llamar a Stripe', async () => {
    const { M, stripe } = setup();
    await rejectsWith(M.createStorePaymentDashboardLink(null, { storeId: STORE }, ctxOf(owner())), 'PAYMENT_ACCOUNT_REQUIRED');
    assert.equal(stripe.calls.links.length, 0);
  });

  test('con cuenta: caso account_dashboard con la refresh_url del dashboard web', async () => {
    const { M, stripe } = setup();
    await session(M);
    const link = await M.createStorePaymentDashboardLink(null, { storeId: STORE }, ctxOf(owner()));
    assert.deepEqual(link, { url: 'https://connect.stripe.com/express/abc', expiresAt: new Date('2026-12-08T12:00:00.000Z') });
    assert.deepEqual(stripe.calls.links[0], { account: 'acct_1', use_case: { type: 'account_dashboard', account_dashboard: { refresh_url: 'https://web.test/sucursal/pagos' } } });
  });

  test('fallo de Stripe: SERVICE_UNAVAILABLE (PAYMENTS)', async () => {
    const { M, stripe } = setup();
    await session(M);
    stripe.state.linkError = stripeError(500, 'StripeAPIError');
    await rejectsWith(M.createStorePaymentDashboardLink(null, { storeId: STORE }, ctxOf(owner())), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
  });
});

describe('estado y refresco', () => {
  test('refresh relee la cuenta (con include) y guarda el estado; emite el cambio de capacidades', async () => {
    const { M, Q, stripe, events } = setup();
    await session(M);
    const refreshed = await M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(admin));
    assert.deepEqual(stripe.calls.retrieve[0], { id: 'acct_1', params: { include: ['configuration.recipient', 'requirements'] } });
    assert.deepEqual(refreshed, {
      storeId: STORE, connected: true, transfersStatus: 'ACTIVE', payoutsStatus: 'ACTIVE', requirementsDue: false, cardPaymentsEnabled: true, syncedAt: new Date('2026-12-08T10:00:00.000Z'),
    });
    assert.deepEqual(await Q.storePaymentAccount(null, { storeId: STORE }, ctxOf(owner())), refreshed);
    const changed = events.filter(e => e.event.type === 'STORE_PAYMENT_CAPABILITY_CHANGED');
    assert.equal(changed.length, 1);
    assert.deepEqual(changed[0].event.metadata, {
      storeId: STORE, livemode: false, transfersStatus: { from: 'PENDING', to: 'ACTIVE' }, payoutsStatus: { from: 'PENDING', to: 'ACTIVE' },
    });
    // Sin cambios, sin evento.
    await M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(admin));
    assert.equal(events.filter(e => e.event.type === 'STORE_PAYMENT_CAPABILITY_CHANGED').length, 1);
  });

  test('refresh sin cuenta: el estado guardado, sin llamar a Stripe', async () => {
    const { M, stripe } = setup();
    assert.equal((await M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(owner()))).connected, false);
    assert.equal(stripe.calls.retrieve.length, 0);
  });

  test('refresh con Stripe caído: SERVICE_UNAVAILABLE y el estado guardado no cambia', async () => {
    const { M, Accounts, stripe } = setup();
    await session(M);
    stripe.state.retrieveError = stripeError(500, 'StripeAPIError');
    await rejectsWith(M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(owner())), 'SERVICE_UNAVAILABLE', { service: 'PAYMENTS' });
    assert.equal(Accounts.docs[0].transfersStatus, 'PENDING');
  });

  test('una cuenta cerrada no acepta pagos con tarjeta', async () => {
    const { M, stripe } = setup();
    await session(M);
    stripe.state.retrieved = { transfers: 'active', payouts: 'active', closed: true };
    const view = await M.refreshStorePaymentAccount(null, { storeId: STORE }, ctxOf(owner()));
    assert.equal(view.transfersStatus, 'ACTIVE');
    assert.equal(view.cardPaymentsEnabled, false);
  });
});

describe('handleAccountEvent (webhook)', () => {
  test('cuenta conocida: relee y guarda; desconocida o sin id: no hace nada', async () => {
    const { M, payments, Accounts, stripe } = setup();
    await session(M);
    assert.equal(await payments.handleAccountEvent('acct_1'), true);
    assert.equal(Accounts.docs[0].transfersStatus, 'ACTIVE');
    assert.equal(await payments.handleAccountEvent('acct_unknown'), false);
    assert.equal(await payments.handleAccountEvent(undefined), false);
    assert.equal(stripe.calls.retrieve.length, 1);
  });

  test('una lectura más vieja no pisa una más nueva (eventos en desorden)', async () => {
    const { M, payments, Accounts } = setup();
    await session(M);
    Accounts.docs[0].syncedAt = new Date('2026-12-08T11:00:00.000Z'); // otra lectura, empezada después
    Accounts.docs[0].transfersStatus = 'RESTRICTED';
    await payments.handleAccountEvent('acct_1');
    assert.equal(Accounts.docs[0].transfersStatus, 'RESTRICTED');
  });

  test('Stripe caído: el error sube (el receptor responde 500 y Stripe reintenta)', async () => {
    const { M, payments, stripe } = setup();
    await session(M);
    stripe.state.retrieveError = stripeError(503, 'StripeAPIError');
    await rejectsWith(payments.handleAccountEvent('acct_1'), 'SERVICE_UNAVAILABLE');
  });
});
