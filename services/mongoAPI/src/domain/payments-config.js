// ============================================================
// PAGOS (Stripe Connect): configuración derivada del entorno (PIC-165)
//
//   SECRET_STRIPE_KEY                sk_test_… / sk_live_… (o rk_… restringida)
//   PUBLISHABLE_STRIPE_KEY           pk_test_… / pk_live_… del mismo modo que la secreta
//   STRIPE_ACCOUNTS_WEBHOOK_SECRET   whsec_… del destino de eventos "thin" de las cuentas
//   STRIPE_PAYMENTS_WEBHOOK_SECRET   whsec_… del destino de eventos "snapshot" de los pagos (PIC-166)
//   PORT_WEBHOOKS                    puerto local del receptor de webhooks (4002)
//
// Sin llave secreta mongoAPI arranca igual (un aviso) y las mutaciones de pagos responden
// SERVICE_UNAVAILABLE (service PAYMENTS). Una llave mal formada, o una llave live fuera de
// NODE_ENV=production, cuenta como no configurada (con un error en el registro). El modo
// (livemode) sale de la llave; la publicable debe ser del mismo modo o el onboarding queda
// desactivado. Ningún mensaje incluye material de las llaves.
// Función pura: recibe `env` para probarla sin proceso.
// ============================================================

export const STRIPE_ENV = Object.freeze({
  SECRET_KEY: 'SECRET_STRIPE_KEY',
  PUBLISHABLE_KEY: 'PUBLISHABLE_STRIPE_KEY',
  WEBHOOK_SECRET: 'STRIPE_ACCOUNTS_WEBHOOK_SECRET',
  PAYMENTS_WEBHOOK_SECRET: 'STRIPE_PAYMENTS_WEBHOOK_SECRET',
  WEBHOOK_PORT: 'PORT_WEBHOOKS',
});

export const DEFAULT_WEBHOOK_PORT = 4002;

const SECRET_KEY = /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/;
const PUBLISHABLE_KEY = /^pk_(test|live)_[A-Za-z0-9]+$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=_-]+$/;

const read = (env, name) => String(env[name] ?? '').trim();

export const webhookPort = (env = process.env) => {
  const port = parseInt(read(env, STRIPE_ENV.WEBHOOK_PORT), 10);
  return port >= 1 && port <= 65535 ? port : DEFAULT_WEBHOOK_PORT;
};

// {
//   configured,            hay llave secreta válida: se puede llamar a Stripe
//   secretKey, livemode,   (solo con configured)
//   publishableKey,        null si falta, es inválida o de otro modo (onboarding desactivado)
//   webhookSecret,         null si falta o es inválido (receptor de webhooks de cuentas apagado)
//   paymentsWebhookSecret, null si falta o es inválido (receptor de webhooks de pagos apagado)
//   webhookPort,
//   errors: [..], warnings: [..]   para registrar al arrancar
// }
export function resolvePaymentsConfig(env = process.env) {
  const errors = [];
  const warnings = [];
  const base = { configured: false, secretKey: null, livemode: false, publishableKey: null, webhookSecret: null, paymentsWebhookSecret: null, webhookPort: webhookPort(env), errors, warnings };

  const secretKey = read(env, STRIPE_ENV.SECRET_KEY);
  if (!secretKey) {
    warnings.push(`${STRIPE_ENV.SECRET_KEY} no está definida: los pagos con Stripe quedan desactivados (SERVICE_UNAVAILABLE, service PAYMENTS).`);
    return base;
  }
  const secretMatch = secretKey.match(SECRET_KEY);
  if (!secretMatch) {
    errors.push(`${STRIPE_ENV.SECRET_KEY} no tiene el formato de una llave secreta de Stripe (sk_test_, sk_live_, rk_test_ o rk_live_): los pagos quedan desactivados.`);
    return base;
  }
  const livemode = secretMatch[2] === 'live';
  if (livemode && env.NODE_ENV !== 'production') {
    errors.push(`${STRIPE_ENV.SECRET_KEY} es una llave live y NODE_ENV no es production: los pagos quedan desactivados (usa una llave de prueba fuera de producción).`);
    return base;
  }

  const config = { ...base, configured: true, secretKey, livemode };

  const publishableKey = read(env, STRIPE_ENV.PUBLISHABLE_KEY);
  const publishableMatch = publishableKey.match(PUBLISHABLE_KEY);
  if (!publishableKey) {
    warnings.push(`${STRIPE_ENV.PUBLISHABLE_KEY} no está definida: el onboarding de cuentas de pago no está disponible.`);
  } else if (!publishableMatch) {
    errors.push(`${STRIPE_ENV.PUBLISHABLE_KEY} no tiene el formato de una llave publicable de Stripe (pk_test_ o pk_live_): el onboarding no está disponible.`);
  } else if ((publishableMatch[1] === 'live') !== livemode) {
    errors.push(`${STRIPE_ENV.PUBLISHABLE_KEY} es de otro modo (test/live) que ${STRIPE_ENV.SECRET_KEY}: el onboarding no está disponible.`);
  } else {
    config.publishableKey = publishableKey;
  }

  const webhookSecret = read(env, STRIPE_ENV.WEBHOOK_SECRET);
  if (!webhookSecret) {
    warnings.push(`${STRIPE_ENV.WEBHOOK_SECRET} no está definida: el receptor de webhooks de cuentas de pago no arranca (el estado se actualiza solo con refreshStorePaymentAccount).`);
  } else if (!WEBHOOK_SECRET.test(webhookSecret)) {
    errors.push(`${STRIPE_ENV.WEBHOOK_SECRET} no tiene el formato de un secreto de firma de Stripe (whsec_): el receptor de webhooks no arranca.`);
  } else {
    config.webhookSecret = webhookSecret;
  }

  const paymentsWebhookSecret = read(env, STRIPE_ENV.PAYMENTS_WEBHOOK_SECRET);
  if (!paymentsWebhookSecret) {
    warnings.push(`${STRIPE_ENV.PAYMENTS_WEBHOOK_SECRET} no está definida: el receptor de webhooks de pagos no arranca (las órdenes con tarjeta solo se concilian con el barrido de vencidas).`);
  } else if (!WEBHOOK_SECRET.test(paymentsWebhookSecret)) {
    errors.push(`${STRIPE_ENV.PAYMENTS_WEBHOOK_SECRET} no tiene el formato de un secreto de firma de Stripe (whsec_): el receptor de webhooks de pagos no arranca.`);
  } else {
    config.paymentsWebhookSecret = paymentsWebhookSecret;
  }

  return config;
}
