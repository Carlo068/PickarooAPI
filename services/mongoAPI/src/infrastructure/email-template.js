const DEFAULT_CUSTOMER_WEB_URL = 'https://pickaroo-web.onrender.com';

export function customerWebUrl() {
  return (process.env.CUSTOMER_WEB_URL || DEFAULT_CUSTOMER_WEB_URL).trim().replace(/\/+$/, '');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}

/**
 * Builds matching accessible HTML and plain-text content for verification emails.
 * The plain-text body remains complete when email clients block remote images.
 */
export function buildCustomerVerificationEmail(token, { emailChange = false } = {}) {
  const baseUrl = customerWebUrl();
  const verificationUrl = `${baseUrl}/verify-email?token=${encodeURIComponent(token)}`;
  const logoUrl = `${baseUrl}/pickaroo-wordmark.png`;
  const title = emailChange ? 'Confirma tu nuevo correo' : 'Verifica tu cuenta Pickaroo';
  const message = emailChange
    ? 'Confirma tu dirección de correo para completar el cambio en tu cuenta.'
    : 'Confirma tu correo para terminar de activar tu cuenta Pickaroo.';
  const expiry = 'Este enlace vence en 30 minutos.';
  const text = `${title}\n\n${message}\n\n${verificationUrl}\n\n${expiry} Si no solicitaste esta acción, puedes ignorar este correo.`;
  const escapedUrl = escapeHtml(verificationUrl);
  const escapedLogoUrl = escapeHtml(logoUrl);
  const html = `<!doctype html>
<html lang="es">
  <body style="margin:0;background:#f7f7f7;color:#1a1a1a;font-family:Arial,Helvetica,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f7f7f7;padding:32px 12px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e6e6e6;border-radius:16px">
          <tr><td align="center" style="padding:32px 24px 12px">
            <a href="${escapedUrl}" style="display:inline-block;text-decoration:none">
              <img src="${escapedLogoUrl}" alt="Pickaroo" width="220" style="display:block;width:220px;max-width:100%;height:auto;border:0;color:#1a1a1a;font-size:24px;font-weight:700">
            </a>
          </td></tr>
          <tr><td style="padding:12px 32px 32px">
            <h1 style="margin:0 0 16px;font-size:24px;line-height:1.25">${escapeHtml(title)}</h1>
            <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${escapeHtml(message)}</p>
            <p style="margin:0 0 24px">
              <a href="${escapedUrl}" style="display:inline-block;padding:13px 22px;border-radius:8px;background:#ff5400;color:#1a1a1a;font-weight:700;text-decoration:none">Confirmar correo</a>
            </p>
            <p style="margin:0 0 12px;color:#555555;font-size:14px;line-height:1.6">${expiry}</p>
            <p style="margin:0;color:#555555;font-size:14px;line-height:1.6">Si el botón no funciona, abre este enlace:<br><a href="${escapedUrl}" style="color:#8a3f00;word-break:break-all">${escapedUrl}</a></p>
            <p style="margin:20px 0 0;color:#757575;font-size:13px;line-height:1.5">Si no solicitaste esta acción, puedes ignorar este correo.</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
  return { verificationUrl, text, html };
}
