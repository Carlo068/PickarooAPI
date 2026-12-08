// ============================================================
// CORREOS DE LA REVISIÓN DE UNA SOLICITUD DE ALTA DE TIENDA (PIC-146)
//
// Solo en español por ahora (el solicitante llenó la solicitud en español). Mismo
// formato que los demás correos transaccionales: texto completo y HTML accesible.
//   · cambios pedidos  → motivos + liga al estado de la solicitud
//   · rechazo          → motivo + liga al estado
//   · aprobación       → al OWNER, con la liga de su invitación (/invitacion/<token>)
//   · invitación       → a cada empleado (/invitacion/<token>)
// Lo que escribe el revisor o el solicitante se escapa en el HTML.
// ============================================================

const DEFAULT_CUSTOMER_WEB_URL = 'https://pickaroo-web.onrender.com';
const ROLE_LABELS = { OWNER: 'propietario', MANAGER: 'gerente', STAFF: 'personal de mostrador', DELIVERY: 'repartidor' };
const SECTION_LABELS = {
  COMPANY: 'Empresa', LEGAL_REPRESENTATIVE: 'Representante legal', BRANCHES: 'Sucursales', BANK: 'Datos bancarios',
  EMPLOYEES: 'Empleados', DOCUMENTS: 'Documentos', CONSENTS: 'Consentimientos', OTHER: 'Otros',
};

const webUrl = () => (process.env.CUSTOMER_WEB_URL || DEFAULT_CUSTOMER_WEB_URL).trim().replace(/\/+$/, '');

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export const statusPageUrl = () => `${webUrl()}/registrar-tienda/estado`;
export const invitationUrl = token => `${webUrl()}/invitacion/${encodeURIComponent(token)}`;

// Plantilla común: título, párrafos (texto plano), lista opcional, botón y pie.
function layout({ title, paragraphs, items = [], action = null, footer }) {
  const logoUrl = escapeHtml(`${webUrl()}/pickaroo-wordmark.png`);
  const text = [
    title, '', ...paragraphs.flatMap(p => [p, '']),
    ...(items.length ? [...items.map(i => `- ${i}`), ''] : []),
    ...(action ? [action.url, ''] : []),
    footer,
  ].join('\n');
  const list = items.length
    ? `<ul style="font-size:15px;line-height:1.6;padding-left:20px">${items.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
    : '';
  const button = action
    ? `<p><a rel="noreferrer" href="${escapeHtml(action.url)}" style="display:inline-block;padding:13px 22px;border-radius:8px;background:#ff5400;color:#1a1a1a;font-weight:700;text-decoration:none">${escapeHtml(action.label)}</a></p><p style="color:#555;font-size:14px;line-height:1.6">Si el botón no funciona, abre este enlace:<br><a rel="noreferrer" href="${escapeHtml(action.url)}" style="color:#8a3f00;word-break:break-all">${escapeHtml(action.url)}</a></p>`
    : '';
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:#f7f7f7;color:#1a1a1a;font-family:Arial,Helvetica,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f7f7f7;padding:32px 12px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border:1px solid #e6e6e6;border-radius:16px"><tr><td style="padding:32px"><img src="${logoUrl}" alt="Pickaroo" width="220" style="display:block;width:220px;max-width:100%;height:auto;margin:0 auto 24px"><h1 style="margin:0 0 16px;font-size:24px">${escapeHtml(title)}</h1>${paragraphs.map(p => `<p style="font-size:16px;line-height:1.6">${escapeHtml(p)}</p>`).join('')}${list}${button}<p style="color:#757575;font-size:13px;line-height:1.5">${escapeHtml(footer)}</p></td></tr></table></td></tr></table></body></html>`;
  return { text, html };
}

const businessName = tradeName => (tradeName ? `"${tradeName}"` : 'tu negocio');

export function buildChangesRequestedEmail({ tradeName = null, reasons = [] }) {
  const items = reasons.map(r => `${SECTION_LABELS[r.section] ?? r.section}${r.field ? ` (${r.field})` : ''}: ${r.message}`);
  return {
    subject: 'Tu solicitud para vender en Pickaroo necesita cambios',
    ...layout({
      title: 'Tu solicitud necesita cambios',
      paragraphs: [
        `Revisamos la solicitud de ${businessName(tradeName)} y necesitamos que corrijas o completes lo siguiente:`,
        'Corrige estos datos y vuelve a enviar la solicitud. Si tu enlace venció, verifica tu correo otra vez desde la página de registro.',
      ],
      items,
      action: { label: 'Ver mi solicitud', url: statusPageUrl() },
      footer: 'Si no solicitaste vender en Pickaroo, ignora este correo.',
    }),
  };
}

export function buildRejectedEmail({ tradeName = null, reason }) {
  return {
    subject: 'Tu solicitud para vender en Pickaroo no fue aprobada',
    ...layout({
      title: 'Tu solicitud no fue aprobada',
      paragraphs: [
        `Revisamos la solicitud de ${businessName(tradeName)} y no podemos aprobarla por este motivo:`,
        reason,
        'Puedes iniciar una solicitud nueva cuando lo resuelvas.',
      ],
      action: { label: 'Ver mi solicitud', url: statusPageUrl() },
      footer: 'Si no solicitaste vender en Pickaroo, ignora este correo.',
    }),
  };
}

// Aprobación (OWNER) o invitación (empleado), con la liga de un solo uso que vence en 7 días.
export function buildInvitationEmail(invitation, token) {
  const url = invitationUrl(token);
  const role = ROLE_LABELS[invitation.role] ?? invitation.role;
  const footer = 'El enlace es personal, vence en 7 días y solo se puede usar una vez. Si no esperabas este correo, ignóralo.';
  if (invitation.kind === 'OWNER') {
    return {
      subject: '¡Tu tienda fue aprobada en Pickaroo!',
      ...layout({
        title: 'Tu tienda fue aprobada',
        paragraphs: [
          `Aprobamos la solicitud de ${businessName(invitation.tradeName)}. Tus sucursales ya están creadas y quedan inactivas hasta que termines de configurarlas.`,
          invitation.existingAccount
            ? 'Acepta la invitación para sumar a tu cuenta actual el acceso como propietario.'
            : 'Elige tu contraseña para entrar como propietario y terminar la configuración.',
        ],
        action: { label: invitation.existingAccount ? 'Aceptar invitación' : 'Elegir contraseña', url },
        footer,
      }),
    };
  }
  return {
    subject: `Te invitaron a ${invitation.tradeName ?? 'una tienda'} en Pickaroo`,
    ...layout({
      title: 'Te invitaron a trabajar en Pickaroo',
      paragraphs: [
        `${businessName(invitation.tradeName)} te invitó a unirte como ${role}.`,
        invitation.existingAccount
          ? 'Acepta la invitación para sumar este acceso a tu cuenta actual.'
          : 'Acepta la invitación para crear tu cuenta y elegir tu contraseña.',
      ],
      action: { label: 'Aceptar invitación', url },
      footer,
    }),
  };
}
