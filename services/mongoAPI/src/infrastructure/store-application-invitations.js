// ============================================================
// ENVÍO DE LAS INVITACIONES DE UNA TIENDA APROBADA (PIC-146)
//
// Cada envío genera un token NUEVO y lo cambia en la invitación con una escritura
// condicionada al token anterior (solo se guarda su SHA-256): así el token solo existe
// en memoria y en el correo, y de dos envíos simultáneos de la misma invitación solo uno
// sale. El resultado queda en la invitación (emailStatus SENT o FAILED, intentos, código del
// error); un correo que falla nunca deshace la aprobación.
//
//   deliverApplicationInvitations(applicationId)  las de una solicitud aún sin enviar
//                                                 (approveStoreApplication)
//   resendPendingInvitations()                    las FAILED y las PENDING abandonadas hace
//                                                 más de 10 min, hasta 10 intentos
//                                                 (npm run resend:store-invitations)
//   reissue(invitation, { stalledBefore? })       reenvío pedido por el OWNER o un ADMIN
//                                                 (PIC-149): aunque ya se haya enviado o
//                                                 vencido; token nuevo y 7 días más. Suma a
//                                                 emailAttempts (el tope de los reintentos
//                                                 automáticos sigue valiendo) y a reissueCount.
//                                                 Con stalledBefore, en vez de una PENDING,
//                                                 una ACCEPTED sin completar reclamada antes
//                                                 de esa fecha vuelve a PENDING. El token
//                                                 anterior deja de servir.
// Ni el token ni la liga van a logs ni a la bitácora.
// ============================================================

import { randomUUID } from 'node:crypto';
import {
  INVITATION_MAX_EMAIL_ATTEMPTS, INVITATION_RESEND_STALE_MS, createInvitationToken, hashInvitationToken, invitationExpiresAt,
} from '../domain/store-application-review.js';

const RESEND_BATCH = 200;

/** Builds the invitation e-mail delivery (rotates the token, sends, records the outcome). */
export function createStoreInvitationDelivery({ StoreInvitation, sendEmail, buildEmail, clock = () => new Date(), createToken = createInvitationToken }) {
  // Filtro y cambio que reclaman el envío (ver la cabecera).
  function claimOf(invitation, fresh, { reissue, stalledBefore }) {
    const base = { _id: invitation._id, tokenHash: invitation.tokenHash };
    if (!reissue) return [{ ...base, status: 'PENDING', emailStatus: { $ne: 'SENT' } }, { $set: fresh, $inc: { emailAttempts: 1 } }];
    const set = { ...fresh, emailStatus: 'PENDING', emailError: null, emailSentAt: null };
    const inc = { emailAttempts: 1, reissueCount: 1 };
    if (!stalledBefore) return [{ ...base, status: 'PENDING' }, { $set: set, $inc: inc }];
    return [
      { ...base, status: 'ACCEPTED', completedAt: null, acceptedAt: { $lt: stalledBefore } },
      { $set: { ...set, status: 'PENDING' }, $unset: { acceptedAt: 1, acceptedUserId: 1, privacyNoticeVersion: 1, privacyNoticeAcceptedAt: 1 }, $inc: inc },
    ];
  }

  // 'SENT' | 'FAILED' | 'SKIPPED' (otro envío la tomó o ya no está pendiente). Con `reissue`
  // también reenvía una ya enviada (o vencida).
  async function deliver(invitation, { reissue = false, stalledBefore = null } = {}) {
    const now = clock();
    const token = createToken();
    const tokenHash = hashInvitationToken(token);
    const fresh = { tokenHash, expiresAt: invitationExpiresAt(now), emailLastAttemptAt: now };
    const claimed = await StoreInvitation.updateOne(...claimOf(invitation, fresh, { reissue, stalledBefore }));
    if (!claimed.matchedCount) return 'SKIPPED';
    try {
      const mail = buildEmail(invitation, token);
      await sendEmail({ to: invitation.email, subject: mail.subject, text: mail.text, html: mail.html, idempotencyKey: `store-invitation:${randomUUID()}` });
    } catch (error) {
      const code = typeof error?.extensions?.code === 'string' ? error.extensions.code : 'EMAIL_DELIVERY_UNAVAILABLE';
      await StoreInvitation.updateOne({ _id: invitation._id, tokenHash }, { $set: { emailStatus: 'FAILED', emailError: code } })
        .catch(() => console.warn('No se pudo anotar el fallo de envío de una invitación de tienda.'));
      console.warn('No se pudo enviar una invitación de tienda; queda para npm run resend:store-invitations.');
      return 'FAILED';
    }
    await StoreInvitation.updateOne({ _id: invitation._id, tokenHash }, { $set: { emailStatus: 'SENT', emailSentAt: clock(), emailError: null } })
      .catch(() => console.warn('No se pudo anotar el envío de una invitación de tienda.'));
    return 'SENT';
  }

  async function deliverAll(invitations) {
    const summary = { sent: 0, failed: 0, skipped: 0 };
    for (const invitation of invitations) {
      const outcome = await deliver(invitation);
      if (outcome === 'SENT') summary.sent += 1;
      else if (outcome === 'FAILED') summary.failed += 1;
      else summary.skipped += 1;
    }
    return summary;
  }

  // tokenHash no se lee por omisión (select: false); el envío lo necesita para su escritura condicionada.
  const WITH_TOKEN = '+tokenHash';

  async function deliverApplicationInvitations(applicationId) {
    const invitations = await StoreInvitation.find(
      { applicationId, status: 'PENDING', emailStatus: { $in: ['PENDING', 'FAILED'] } },
      WITH_TOKEN,
      { lean: true },
    );
    return deliverAll(invitations);
  }

  async function resendPendingInvitations({ limit = RESEND_BATCH } = {}) {
    const staleBefore = new Date(clock().getTime() - INVITATION_RESEND_STALE_MS);
    const invitations = await StoreInvitation.find(
      {
        status: 'PENDING',
        emailAttempts: { $lt: INVITATION_MAX_EMAIL_ATTEMPTS },
        $or: [
          { emailStatus: 'FAILED' },
          { emailStatus: 'PENDING', emailLastAttemptAt: null, createdAt: { $lt: staleBefore } },
          { emailStatus: 'PENDING', emailLastAttemptAt: { $lt: staleBefore } },
        ],
      },
      WITH_TOKEN,
      { lean: true, sort: { createdAt: 1 }, limit },
    );
    return deliverAll(invitations);
  }

  const reissue = (invitation, { stalledBefore = null } = {}) => deliver(invitation, { reissue: true, stalledBefore });

  return { deliver, deliverApplicationInvitations, resendPendingInvitations, reissue };
}
