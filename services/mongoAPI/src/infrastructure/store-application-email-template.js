const DEFAULT_CUSTOMER_WEB_URL = 'https://pickaroo-web.onrender.com';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

// Correo bilingüe con el código de 6 dígitos para verificar el correo de una solicitud de alta de tienda.
export function buildStoreApplicationCodeEmail(code, { ttlMinutes = 15 } = {}) {
  const baseUrl = (process.env.CUSTOMER_WEB_URL || DEFAULT_CUSTOMER_WEB_URL).trim().replace(/\/+$/, '');
  const logoUrl = escapeHtml(`${baseUrl}/pickaroo-wordmark.png`);
  const title = 'Tu código para vender en Pickaroo / Your code to sell on Pickaroo';
  const message = 'Escribe este código para continuar tu solicitud de alta de tienda. / Enter this code to continue your store application.';
  const expiry = `El código vence en ${ttlMinutes} minutos. / The code expires in ${ttlMinutes} minutes.`;
  const ignore = 'Si no solicitaste este código, ignora este correo. / If you did not request this code, ignore this email.';
  const text = `${title}\n\n${message}\n\n${code}\n\n${expiry}\n\n${ignore}`;
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:#f7f7f7;color:#1a1a1a;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f7f7f7;padding:32px 12px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border:1px solid #e6e6e6;border-radius:16px"><tr><td style="padding:32px"><img src="${logoUrl}" alt="Pickaroo" width="220" style="display:block;width:220px;max-width:100%;height:auto;margin:0 auto 24px"><h1 style="margin:0 0 16px;font-size:24px">${escapeHtml(title)}</h1><p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p><p style="margin:24px 0;font-size:32px;font-weight:700;letter-spacing:8px;text-align:center">${escapeHtml(code)}</p><p style="color:#555;font-size:14px;line-height:1.6">${escapeHtml(expiry)}</p><p style="color:#757575;font-size:13px;line-height:1.5">${escapeHtml(ignore)}</p></td></tr></table></td></tr></table></body></html>`;
  return { text, html };
}
