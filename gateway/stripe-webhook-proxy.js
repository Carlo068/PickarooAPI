// Webhooks de Stripe (PIC-165 cuentas, PIC-166 pagos): el gateway publica
// POST /webhooks/stripe/accounts y POST /webhooks/stripe/payments y reenvía los bytes exactos
// del cuerpo (la firma se calcula sobre ellos), con content-type y stripe-signature, a la misma
// ruta del receptor local de mongoAPI (127.0.0.1:PORT_WEBHOOKS). Devuelve el estado que
// responde mongoAPI; si no responde o tarda, 503 para que Stripe reintente.

export const STRIPE_ACCOUNTS_WEBHOOK_PATH = '/webhooks/stripe/accounts';
export const STRIPE_PAYMENTS_WEBHOOK_PATH = '/webhooks/stripe/payments';
export const STRIPE_WEBHOOK_PATHS = Object.freeze([STRIPE_ACCOUNTS_WEBHOOK_PATH, STRIPE_PAYMENTS_WEBHOOK_PATH]);
export const MAX_WEBHOOK_BODY = '512kb';
const DEFAULT_TIMEOUT_MS = 10_000;

// WEBHOOKS_MONGO_URL (base, sin la ruta), si no http://127.0.0.1:${PORT_WEBHOOKS || 4002}.
export function webhookTargetUrl(env = process.env, path = STRIPE_ACCOUNTS_WEBHOOK_PATH) {
  const base = String(env.WEBHOOKS_MONGO_URL ?? '').trim().replace(/\/+$/, '') || `http://127.0.0.1:${parseInt(env.PORT_WEBHOOKS, 10) || 4002}`;
  return `${base}${path}`;
}

// Manejador de Express; espera el cuerpo crudo (express.raw) en req.body.
export function createStripeWebhookProxy({ targetUrl, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, logger = console }) {
  return async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const headers = {};
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    if (req.headers['stripe-signature']) headers['stripe-signature'] = req.headers['stripe-signature'];
    let upstream;
    try {
      upstream = await fetchImpl(targetUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      logger.warn(`⚠️  Webhook de Stripe sin reenviar: mongoAPI no respondió (${error?.name ?? 'error'}).`);
      return res.status(503).json({ received: false });
    }
    const text = await upstream.text().catch(() => '');
    res.status(upstream.status);
    if (upstream.headers.get('content-type')) res.type(upstream.headers.get('content-type'));
    return res.send(text);
  };
}
