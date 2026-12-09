// ============================================================
// RECEPTOR DE WEBHOOKS DE STRIPE (cuentas conectadas, eventos "thin" v2) — PIC-165
//
// mongoAPI usa el servidor standalone de Apollo, así que los webhooks llegan a un listener
// node:http aparte, solo en 127.0.0.1:PORT_WEBHOOKS (4002). El gateway publica
// POST /webhooks/stripe/accounts y reenvía aquí los bytes exactos con su stripe-signature.
// Solo arranca con la llave secreta y el secreto de firma configurados; si no puede escuchar,
// lo registra y la API sigue.
//
// Respuestas: firma inválida o cuerpo ilegible 400; tipo que no interesa o cuenta desconocida
// 200; fallo al procesar 500 (Stripe reintenta). Cada evento solo avisa: se relee la cuenta y
// se guarda su estado actual, así que duplicados y desorden no hacen daño.
// ============================================================

import http from 'node:http';
import { ACCOUNT_EVENT_TYPES } from '../domain/payment-account.js';
import { logStripeError } from './store-payments.js';

export const STRIPE_ACCOUNTS_WEBHOOK_PATH = '/webhooks/stripe/accounts';
export const MAX_WEBHOOK_BODY_BYTES = 512 * 1024;

// ({ rawBody: Buffer, signature }) → { status }
export function createAccountsWebhookHandler({ stripe, webhookSecret, onAccountEvent, logger = console }) {
  return async function handle({ rawBody, signature }) {
    let notification;
    try {
      notification = stripe.parseEventNotification(rawBody, signature ?? '', webhookSecret);
    } catch (error) {
      logger.warn(`⚠️  Webhook de Stripe rechazado (${error?.type ?? error?.name ?? 'error'}): firma inválida o cuerpo ilegible.`);
      return { status: 400 };
    }
    if (!ACCOUNT_EVENT_TYPES.has(notification.type)) return { status: 200 };
    try {
      await onAccountEvent(notification.related_object?.id, notification);
      return { status: 200 };
    } catch (error) {
      if (error?.extensions?.code !== 'SERVICE_UNAVAILABLE') logStripeError(`webhook ${notification.type}`, error, logger);
      return { status: 500 };
    }
  };
}

const reply = (res, status) => {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  res.end(JSON.stringify({ received: status < 300 }));
};

// Listener HTTP: solo POST a la ruta del webhook, con el cuerpo acotado.
export function createWebhookRequestListener({ handle, maxBytes = MAX_WEBHOOK_BODY_BYTES, logger = console }) {
  return (req, res) => {
    // Sin new URL: una ruta como `//` o `//a:b` lanzaría ERR_INVALID_URL fuera de todo try.
    const pathname = String(req.url ?? '/').split('?')[0];
    if (pathname !== STRIPE_ACCOUNTS_WEBHOOK_PATH) return reply(res, 404);
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return reply(res, 405);
    }
    // Demasiado grande: 413 y, ya enviada la respuesta, se corta la conexión sin leer el resto.
    const reject = () => {
      res.once('finish', () => req.destroy());
      reply(res, 413);
    };
    if (Number(req.headers['content-length']) > maxBytes) return reject();
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        reject();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => reply(res, 400));
    req.on('end', async () => {
      if (tooLarge) return;
      try {
        const { status } = await handle({ rawBody: Buffer.concat(chunks), signature: req.headers['stripe-signature'] });
        reply(res, status);
      } catch (error) {
        logger.error(`⚠️  Webhook de Stripe: error inesperado (${error?.name ?? 'error'}).`);
        reply(res, 500);
      }
    });
  };
}

// Arranca el listener; un error al escuchar (puerto ocupado) se registra y no tumba la API.
export function startWebhookServer({ port, host = '127.0.0.1', listener, logger = console }) {
  const server = http.createServer(listener);
  server.on('error', error => logger.error(`🚨 Receptor de webhooks de Stripe sin escuchar en ${host}:${port} (${error?.code ?? error?.message}): los pagos siguen, pero el estado de las cuentas solo se actualiza con refreshStorePaymentAccount.`));
  server.listen({ port, host }, () => logger.log(`💳 Receptor de webhooks de Stripe listo en http://${host}:${port}${STRIPE_ACCOUNTS_WEBHOOK_PATH}`));
  return server;
}
