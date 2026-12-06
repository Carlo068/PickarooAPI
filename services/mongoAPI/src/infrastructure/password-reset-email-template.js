const DEFAULT_CUSTOMER_WEB_URL = 'https://pickaroo-web.onrender.com';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export function buildPasswordResetEmail(token) {
  const baseUrl = (process.env.CUSTOMER_WEB_URL || DEFAULT_CUSTOMER_WEB_URL).trim().replace(/\/+$/, '');
  // Keep the bearer credential in the fragment: browsers never send fragments
  // in HTTP requests or Referer headers, reducing leakage into access logs.
  const recoveryUrl = `${baseUrl}/reset-password#token=${encodeURIComponent(token)}`;
  const logoUrl = escapeHtml(`${baseUrl}/pickaroo-wordmark.png`);
  const title = 'Restablece tu contraseña de Pickaroo / Reset your Pickaroo password';
  const message = 'Usa el enlace seguro para elegir una contraseña nueva para tu cuenta Pickaroo. / Use the secure link below to choose a new password for your Pickaroo account.';
  const action = 'Elegir contraseña / Choose password';
  const fallback = 'Si el botón no funciona, abre este enlace / If the button does not work, open this link:';
  const expiry = 'El enlace vence en 30 minutos y solo se puede usar una vez. / This link expires in 30 minutes and can only be used once.';
  const ignore = 'Si no solicitaste este cambio, ignora este correo; tu contraseña actual seguirá igual. / If you did not request this, ignore this email; your current password will remain unchanged.';
  const safeUrl = escapeHtml(recoveryUrl);
  const text = `${title}\n\n${message}\n\n${recoveryUrl}\n\n${expiry}\n\n${ignore}`;
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:#f7f7f7;color:#1a1a1a;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f7f7f7;padding:32px 12px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border:1px solid #e6e6e6;border-radius:16px"><tr><td style="padding:32px"><img src="${logoUrl}" alt="Pickaroo" width="220" style="display:block;width:220px;max-width:100%;height:auto;margin:0 auto 24px"><h1 style="margin:0 0 16px;font-size:24px">${escapeHtml(title)}</h1><p style="font-size:16px;line-height:1.6">${escapeHtml(message)}</p><p><a rel="noreferrer" href="${safeUrl}" style="display:inline-block;padding:13px 22px;border-radius:8px;background:#ff5400;color:#1a1a1a;font-weight:700;text-decoration:none">${escapeHtml(action)}</a></p><p style="color:#555;font-size:14px;line-height:1.6">${escapeHtml(expiry)}</p><p style="color:#555;font-size:14px;line-height:1.6">${escapeHtml(fallback)}<br><a rel="noreferrer" href="${safeUrl}" style="color:#8a3f00;word-break:break-all">${safeUrl}</a></p><p style="color:#757575;font-size:13px;line-height:1.5">${escapeHtml(ignore)}</p></td></tr></table></td></tr></table></body></html>`;
  return { recoveryUrl, text, html };
}
