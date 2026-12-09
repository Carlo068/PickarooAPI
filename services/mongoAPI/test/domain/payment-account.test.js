// Cuenta de pagos de la sucursal (src/domain/payment-account.js): lectura del estado de una
// cuenta v2 de Stripe, la vista GraphQL, los parámetros que se envían y la clasificación de
// los errores de Stripe. Sin red.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNT_EVENT_TYPES, ACCOUNT_INCLUDE, accountCreateParams, accountSessionParams, accountState, cardPaymentsEnabled,
  dashboardLinkParams, isDefinitiveStripeRejection, mapCapabilityStatus, paymentAccountView,
} from '../../src/domain/payment-account.js';

const account = ({ transfers = 'active', payouts = 'active', deadline, closed } = {}) => ({
  id: 'acct_1',
  ...(closed === undefined ? {} : { closed }),
  configuration: { recipient: { applied: true, capabilities: { stripe_balance: {
    ...(transfers ? { stripe_transfers: { status: transfers, status_details: [] } } : {}),
    ...(payouts ? { payouts: { status: payouts, status_details: [] } } : {}),
  } } } },
  requirements: { summary: deadline ? { minimum_deadline: { status: deadline } } : {} },
});

describe('estado de la cuenta', () => {
  test('cada estado de capacidad de Stripe tiene su valor del enum; lo desconocido es null', () => {
    assert.deepEqual(['active', 'pending', 'restricted', 'rejected', 'unsupported'].map(mapCapabilityStatus), ['ACTIVE', 'PENDING', 'RESTRICTED', 'REJECTED', 'UNSUPPORTED']);
    assert.equal(mapCapabilityStatus('otro'), null);
    assert.equal(mapCapabilityStatus(undefined), null);
  });

  test('transferencias y retiros salen de configuration.recipient.capabilities.stripe_balance', () => {
    assert.deepEqual(accountState(account({ transfers: 'active', payouts: 'restricted' })), {
      transfersStatus: 'ACTIVE', payoutsStatus: 'RESTRICTED', requirementsDue: false, closed: false,
    });
  });

  test('requirementsDue: solo currently_due y past_due', () => {
    assert.equal(accountState(account({ deadline: 'currently_due' })).requirementsDue, true);
    assert.equal(accountState(account({ deadline: 'past_due' })).requirementsDue, true);
    assert.equal(accountState(account({ deadline: 'eventually_due' })).requirementsDue, false);
    assert.equal(accountState(account()).requirementsDue, false);
  });

  test('cuenta cerrada y respuesta sin configuración (sin include): todo en su valor neutro', () => {
    assert.equal(accountState(account({ closed: true })).closed, true);
    assert.deepEqual(accountState({ id: 'acct_1' }), { transfersStatus: null, payoutsStatus: null, requirementsDue: false, closed: false });
  });
});

describe('vista StorePaymentAccount', () => {
  const record = { stripeAccountId: 'acct_1', contactEmail: 'dueno@x.mx', creationKey: 'k', transfersStatus: 'ACTIVE', payoutsStatus: 'PENDING', requirementsDue: true, closed: false, syncedAt: new Date(0) };

  test('sin registro o con uno pendiente: no conectada y sin estados', () => {
    const empty = { storeId: 'S1', connected: false, transfersStatus: null, payoutsStatus: null, requirementsDue: false, cardPaymentsEnabled: false, syncedAt: null };
    assert.deepEqual(paymentAccountView('S1', null, { paymentsConfigured: true }), empty);
    assert.deepEqual(paymentAccountView('S1', { ...record, stripeAccountId: null }, { paymentsConfigured: true }), empty);
  });

  test('conectada: estados guardados y nunca el id de Stripe, el correo ni la creationKey', () => {
    const view = paymentAccountView('S1', record, { paymentsConfigured: true });
    assert.deepEqual(view, {
      storeId: 'S1', connected: true, transfersStatus: 'ACTIVE', payoutsStatus: 'PENDING', requirementsDue: true, cardPaymentsEnabled: true, syncedAt: new Date(0),
    });
    assert.ok(!JSON.stringify(view).includes('acct_1'));
    assert.ok(!JSON.stringify(view).includes('dueno@x.mx'));
  });

  test('cardPaymentsEnabled: pagos configurados, transferencias activas y cuenta abierta', () => {
    assert.equal(cardPaymentsEnabled(record, { paymentsConfigured: true }), true);
    assert.equal(cardPaymentsEnabled(record, { paymentsConfigured: false }), false);
    assert.equal(cardPaymentsEnabled({ ...record, closed: true }, { paymentsConfigured: true }), false);
    for (const status of ['PENDING', 'RESTRICTED', 'REJECTED', 'UNSUPPORTED', null]) {
      assert.equal(cardPaymentsEnabled({ ...record, transfersStatus: status }, { paymentsConfigured: true }), false, String(status));
    }
    assert.equal(cardPaymentsEnabled({ ...record, stripeAccountId: null }, { paymentsConfigured: true }), false);
  });
});

describe('parámetros que se envían a Stripe', () => {
  test('creación: destinataria de transferencias en MX/MXN, la plataforma cobra comisiones y asume pérdidas', () => {
    const params = accountCreateParams({ storeId: { toString: () => 'S1' }, contactEmail: 'dueno@x.mx', displayName: 'La Huerta' });
    assert.deepEqual(params, {
      contact_email: 'dueno@x.mx',
      display_name: 'La Huerta',
      dashboard: 'express',
      identity: { country: 'mx' },
      defaults: { currency: 'mxn', responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
      configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
      include: ['configuration.recipient', 'requirements'],
      metadata: { storeId: 'S1' },
    });
    assert.equal('type' in params, false);
    assert.equal('merchant' in params.configuration, false);
  });

  test('la creación es determinista para un registro (el reintento idempotente es la misma petición)', () => {
    const record = { storeId: 'S1', contactEmail: 'a@b.mx', displayName: 'X' };
    assert.deepEqual(accountCreateParams(record), accountCreateParams({ ...record }));
  });

  test('sesión incrustada: cinco componentes activos; pagos sin reembolsos, disputas ni capturas', () => {
    const params = accountSessionParams('acct_1');
    assert.equal(params.account, 'acct_1');
    assert.deepEqual(Object.keys(params.components).sort(), ['account_management', 'account_onboarding', 'notification_banner', 'payments', 'payouts']);
    for (const component of Object.values(params.components)) assert.equal(component.enabled, true);
    assert.deepEqual(params.components.payments.features, {
      refund_management: false, dispute_management: false, smart_disputes_management: false, capture_payments: false, destination_on_behalf_of_charge_management: false,
    });
  });

  test('liga al panel: caso account_dashboard con su refresh_url', () => {
    assert.deepEqual(dashboardLinkParams('acct_1', 'https://web/sucursal/pagos'), {
      account: 'acct_1', use_case: { type: 'account_dashboard', account_dashboard: { refresh_url: 'https://web/sucursal/pagos' } },
    });
  });

  test('se leen la configuración de destinataria y los requisitos', () => {
    assert.deepEqual([...ACCOUNT_INCLUDE], ['configuration.recipient', 'requirements']);
  });

  test('eventos de cuenta que se procesan', () => {
    assert.deepEqual([...ACCOUNT_EVENT_TYPES].sort(), [
      'v2.core.account.closed',
      'v2.core.account.updated',
      'v2.core.account[configuration.recipient].capability_status_updated',
      'v2.core.account[configuration.recipient].updated',
      'v2.core.account[requirements].updated',
    ]);
  });
});

describe('isDefinitiveStripeRejection', () => {
  test('400, 402, 404 y 422 de una petición inválida: definitivo', () => {
    for (const statusCode of [400, 402, 404, 422]) {
      assert.equal(isDefinitiveStripeRejection({ statusCode, type: 'StripeInvalidRequestError', code: 'parameter_invalid' }), true, String(statusCode));
    }
  });
  test('409, 429, 401, 403, 5xx y errores de red (sin status): se reintenta igual', () => {
    for (const error of [
      { statusCode: 409 }, { statusCode: 429 }, { statusCode: 401, type: 'StripeAuthenticationError' }, { statusCode: 403, type: 'StripePermissionError' },
      { statusCode: 500 }, { statusCode: 503 }, { type: 'StripeConnectionError' }, null,
    ]) {
      assert.equal(isDefinitiveStripeRejection(error), false, JSON.stringify(error));
    }
  });
  test('400 de idempotencia o con code rate_limit: se reintenta igual (nombres del SDK, Error.js)', () => {
    assert.equal(isDefinitiveStripeRejection({ statusCode: 400, type: 'StripeIdempotencyError', code: 'idempotency_key_in_use' }), false);
    assert.equal(isDefinitiveStripeRejection({ statusCode: 400, type: 'StripeRateLimitError', code: 'rate_limit' }), false);
    assert.equal(isDefinitiveStripeRejection({ statusCode: 400, type: 'StripeInvalidRequestError', code: 'rate_limit' }), false);
  });
});
