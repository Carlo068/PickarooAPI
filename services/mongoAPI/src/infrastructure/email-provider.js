import { DomainError } from '../domain/errors.js';

/** Sends transactional messages through the deployment's configured mail adapter. */
export async function sendTransactionalEmail({ to, subject, text, html, idempotencyKey }) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM_EMAIL;
  if (!key || !from) throw new DomainError('El servicio de correo no está configurado.', 'EMAIL_DELIVERY_UNAVAILABLE');
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers,
    body: JSON.stringify({ from, to: [to], subject, text, ...(html ? { html } : {}) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new DomainError('No se pudo enviar el correo de verificación.', 'EMAIL_DELIVERY_UNAVAILABLE', { status: response.status });
}
