// Configuración de pagos (src/domain/payments-config.js): qué cuenta como Stripe configurado,
// el modo que sale de la llave y que ningún mensaje lleve material de las llaves. Sin red.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePaymentsConfig, webhookPort, DEFAULT_WEBHOOK_PORT } from '../../src/domain/payments-config.js';

const TEST_SECRET = 'sk_test_51AbcDEFghiJKL';
const LIVE_SECRET = 'sk_live_51AbcDEFghiJKL';
const TEST_PUBLISHABLE = 'pk_test_51AbcDEFghiJKL';
const LIVE_PUBLISHABLE = 'pk_live_51AbcDEFghiJKL';
const WEBHOOK_SECRET = 'whsec_abcDEF123';
const PAYMENTS_WEBHOOK_SECRET = 'whsec_payMENTS456';

// Ningún error ni aviso repite el valor de una llave (ni un fragmento largo de él).
function assertNoKeyMaterial(config, ...values) {
  for (const message of [...config.errors, ...config.warnings]) {
    for (const value of values.map(v => v.slice(8)).filter(Boolean)) assert.ok(!message.includes(value), `el mensaje filtra material de una llave: ${message}`);
  }
}

describe('resolvePaymentsConfig', () => {
  test('sin llave secreta: no configurado, un aviso y ningún error', () => {
    const config = resolvePaymentsConfig({});
    assert.equal(config.configured, false);
    assert.equal(config.secretKey, null);
    assert.equal(config.errors.length, 0);
    assert.equal(config.warnings.length, 1);
    assert.match(config.warnings[0], /SECRET_STRIPE_KEY/);
    assert.equal(config.webhookPort, DEFAULT_WEBHOOK_PORT);
  });

  test('llave de prueba con publicable y secreto de firma del mismo modo: todo disponible', () => {
    const config = resolvePaymentsConfig({
      SECRET_STRIPE_KEY: ` ${TEST_SECRET} `, PUBLISHABLE_STRIPE_KEY: TEST_PUBLISHABLE, STRIPE_ACCOUNTS_WEBHOOK_SECRET: WEBHOOK_SECRET, PORT_WEBHOOKS: '4102',
      STRIPE_PAYMENTS_WEBHOOK_SECRET: PAYMENTS_WEBHOOK_SECRET,
    });
    assert.equal(config.configured, true);
    assert.equal(config.secretKey, TEST_SECRET);
    assert.equal(config.livemode, false);
    assert.equal(config.publishableKey, TEST_PUBLISHABLE);
    assert.equal(config.webhookSecret, WEBHOOK_SECRET);
    assert.equal(config.paymentsWebhookSecret, PAYMENTS_WEBHOOK_SECRET);
    assert.equal(config.webhookPort, 4102);
    assert.deepEqual([config.errors, config.warnings], [[], []]);
  });

  test('una llave restringida (rk_) también sirve', () => {
    const config = resolvePaymentsConfig({ SECRET_STRIPE_KEY: 'rk_test_51AbcDEF' });
    assert.equal(config.configured, true);
    assert.equal(config.livemode, false);
  });

  test('llave mal formada: no configurado, con error y sin repetir la llave', () => {
    for (const bad of ['pk_test_51AbcDEFghiJKL', 'sk_prod_51AbcDEFghiJKL', 'sk_test_', 'sk_test_51Abc DEF', 'whsec_51AbcDEFghiJKL']) {
      const config = resolvePaymentsConfig({ SECRET_STRIPE_KEY: bad, PUBLISHABLE_STRIPE_KEY: TEST_PUBLISHABLE });
      assert.equal(config.configured, false, bad);
      assert.equal(config.secretKey, null, bad);
      assert.equal(config.publishableKey, null, bad);
      assert.equal(config.errors.length, 1, bad);
      assertNoKeyMaterial(config, bad);
    }
  });

  test('llave live fuera de producción: no configurado y con error', () => {
    for (const NODE_ENV of [undefined, 'development', 'test']) {
      const config = resolvePaymentsConfig({ SECRET_STRIPE_KEY: LIVE_SECRET, PUBLISHABLE_STRIPE_KEY: LIVE_PUBLISHABLE, NODE_ENV });
      assert.equal(config.configured, false, String(NODE_ENV));
      assert.match(config.errors[0], /live/);
      assertNoKeyMaterial(config, LIVE_SECRET, LIVE_PUBLISHABLE);
    }
  });

  test('llave live en producción: livemode true', () => {
    const config = resolvePaymentsConfig({ SECRET_STRIPE_KEY: LIVE_SECRET, PUBLISHABLE_STRIPE_KEY: LIVE_PUBLISHABLE, NODE_ENV: 'production' });
    assert.equal(config.configured, true);
    assert.equal(config.livemode, true);
    assert.equal(config.publishableKey, LIVE_PUBLISHABLE);
  });

  test('una llave de prueba en producción queda en modo de prueba', () => {
    const config = resolvePaymentsConfig({ SECRET_STRIPE_KEY: TEST_SECRET, PUBLISHABLE_STRIPE_KEY: TEST_PUBLISHABLE, NODE_ENV: 'production' });
    assert.equal(config.configured, true);
    assert.equal(config.livemode, false);
  });

  test('publicable de otro modo, mal formada o ausente: onboarding no disponible, el resto sí', () => {
    const mismatch = resolvePaymentsConfig({ SECRET_STRIPE_KEY: TEST_SECRET, PUBLISHABLE_STRIPE_KEY: LIVE_PUBLISHABLE });
    assert.equal(mismatch.configured, true);
    assert.equal(mismatch.publishableKey, null);
    assert.match(mismatch.errors[0], /otro modo/);
    assertNoKeyMaterial(mismatch, TEST_SECRET, LIVE_PUBLISHABLE);

    const malformed = resolvePaymentsConfig({ SECRET_STRIPE_KEY: TEST_SECRET, PUBLISHABLE_STRIPE_KEY: 'sk_test_51AbcDEFghiJKL' });
    assert.equal(malformed.publishableKey, null);
    assert.equal(malformed.errors.length, 1);
    assertNoKeyMaterial(malformed, TEST_SECRET, 'sk_test_51AbcDEFghiJKL');

    const missing = resolvePaymentsConfig({ SECRET_STRIPE_KEY: TEST_SECRET });
    assert.equal(missing.publishableKey, null);
    assert.equal(missing.errors.length, 0);
    assert.ok(missing.warnings.some(w => /PUBLISHABLE_STRIPE_KEY/.test(w)));
  });

  test('secreto de firma ausente o mal formado: sin receptor de webhooks', () => {
    const missing = resolvePaymentsConfig({ SECRET_STRIPE_KEY: TEST_SECRET, PUBLISHABLE_STRIPE_KEY: TEST_PUBLISHABLE });
    assert.equal(missing.webhookSecret, null);
    assert.ok(missing.warnings.some(w => /STRIPE_ACCOUNTS_WEBHOOK_SECRET/.test(w)));
    const malformed = resolvePaymentsConfig({ SECRET_STRIPE_KEY: TEST_SECRET, PUBLISHABLE_STRIPE_KEY: TEST_PUBLISHABLE, STRIPE_ACCOUNTS_WEBHOOK_SECRET: 'sk_test_51AbcDEFghiJKL' });
    assert.equal(malformed.webhookSecret, null);
    assert.equal(malformed.errors.length, 1);
    assertNoKeyMaterial(malformed, 'sk_test_51AbcDEFghiJKL');
  });

  test('secreto de firma de pagos (PIC-166) ausente o mal formado: sin la ruta de pagos, sin tocar la de cuentas', () => {
    const base = { SECRET_STRIPE_KEY: TEST_SECRET, PUBLISHABLE_STRIPE_KEY: TEST_PUBLISHABLE, STRIPE_ACCOUNTS_WEBHOOK_SECRET: WEBHOOK_SECRET };
    const missing = resolvePaymentsConfig(base);
    assert.equal(missing.paymentsWebhookSecret, null);
    assert.equal(missing.webhookSecret, WEBHOOK_SECRET);
    assert.ok(missing.warnings.some(w => /STRIPE_PAYMENTS_WEBHOOK_SECRET/.test(w)));
    const malformed = resolvePaymentsConfig({ ...base, STRIPE_PAYMENTS_WEBHOOK_SECRET: 'pk_test_51AbcDEFghiJKL' });
    assert.equal(malformed.paymentsWebhookSecret, null);
    assert.equal(malformed.errors.length, 1);
    assertNoKeyMaterial(malformed, 'pk_test_51AbcDEFghiJKL');
    assert.equal(resolvePaymentsConfig({ ...base, STRIPE_PAYMENTS_WEBHOOK_SECRET: PAYMENTS_WEBHOOK_SECRET }).paymentsWebhookSecret, PAYMENTS_WEBHOOK_SECRET);
  });

  test('PORT_WEBHOOKS inválido usa el de omisión', () => {
    for (const PORT_WEBHOOKS of ['', 'abc', '0', '70000']) assert.equal(webhookPort({ PORT_WEBHOOKS }), DEFAULT_WEBHOOK_PORT);
    assert.equal(webhookPort({ PORT_WEBHOOKS: '5002' }), 5002);
  });
});
