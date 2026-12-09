// STORE_INVITATIONS (invitaciones que crea la aprobación de una solicitud de alta, PIC-146)
//
// Una por correo y solicitud: la del OWNER (representante legal) y una por empleado.
// La liga lleva un token opaco; aquí solo su SHA-256. Aceptarla (fijar la contraseña,
// o sumar el rol y las sucursales a una cuenta que ya existía) es PIC-149: status ACCEPTED
// con acceptedAt y acceptedUserId (la cuenta del correo invitado, no `userId`), y completedAt
// cuando el rol y las sucursales quedaron en Neo4j.
// El envío del correo se anota aquí (emailStatus): si falla, la aprobación no se
// deshace y `npm run resend:store-invitations` lo reintenta con un token nuevo.

import mongoose from 'mongoose';
import { main, choice } from './helpers.js';
import { INVITATION_EMAIL_STATUSES, INVITATION_KINDS, INVITATION_ROLES, INVITATION_STATUSES } from '../../domain/store-application-review.js';

const { Schema } = mongoose;

const storeInvitation = main({
  applicationId: { type: Schema.Types.ObjectId, ref: 'StoreApplication', required: true },
  kind: choice(INVITATION_KINDS),
  email: { type: String, required: true, trim: true, lowercase: true },
  name: { type: String, default: null },
  phone: { type: String, default: null },
  role: choice(INVITATION_ROLES),
  storeIds: { type: [Schema.Types.ObjectId], default: [] },
  // Nombre comercial de la solicitud, para el correo.
  tradeName: { type: String, default: null },
  // Repartidores: lo que declaró la solicitud.
  vehicleType: { type: String, default: null },
  driverLicenseNumber: { type: String, default: null },
  // OWNER nuevo: la cuenta creada al aprobar (sin contraseña). Cuenta existente: esa cuenta;
  // la invitación le sumará el rol y las sucursales al aceptarla (PIC-149). Solo informativo:
  // la aceptación busca la cuenta por el correo, nunca por este id.
  userId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  existingAccount: { type: Boolean, default: false },
  tokenHash: { type: String, required: true, select: false },
  expiresAt: { type: Date, required: true },
  status: choice(INVITATION_STATUSES, 'PENDING'),
  emailStatus: choice(INVITATION_EMAIL_STATUSES, 'PENDING'),
  emailAttempts: { type: Number, default: 0 },
  emailLastAttemptAt: { type: Date, default: null },
  emailSentAt: { type: Date, default: null },
  emailError: { type: String, default: null }, // solo el código (EMAIL_DELIVERY_UNAVAILABLE…)
  reissueCount: { type: Number, default: 0 }, // reenvíos pedidos por el OWNER o un ADMIN (PIC-149)
  // Aceptación (PIC-149).
  acceptedAt: { type: Date, default: null },
  acceptedUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  completedAt: { type: Date, default: null },
  // Empleados: la versión del aviso de privacidad que aceptaron.
  privacyNoticeVersion: { type: String, default: null },
  privacyNoticeAcceptedAt: { type: Date, default: null },
});

storeInvitation.index({ applicationId: 1, email: 1 }, { unique: true, name: 'one_invitation_per_application_email' });
storeInvitation.index({ tokenHash: 1 }, { unique: true });
storeInvitation.index({ status: 1, emailStatus: 1, emailLastAttemptAt: 1 }); // reenvíos pendientes
storeInvitation.index({ email: 1, status: 1 });
storeInvitation.index({ storeIds: 1 }); // storeInvitations(storeId)

export const StoreInvitation = mongoose.model('StoreInvitation', storeInvitation, 'store_invitations');
