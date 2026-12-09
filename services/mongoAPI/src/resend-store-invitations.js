// npm run resend:store-invitations
// Reintenta los correos de invitación de las tiendas aprobadas (infrastructure/store-application-invitations.js):
// los que fallaron y los que quedaron PENDING más de 10 minutos (el proceso cayó entre crear y enviar),
// hasta 10 intentos por invitación. Cada reintento lleva un token nuevo. Usa MONGODB_URI y
// RESEND_API_KEY / MAIL_FROM_EMAIL del entorno; en Render se agenda como Cron Job (README).
// Solo imprime conteos: nunca correos, tokens ni ligas.
import 'dotenv/config';
import mongoose from 'mongoose';
import { mongoConnection } from '../../../scripts/hosted-env.mjs';
import { StoreInvitation } from './infrastructure/models/store-invitation.js';
import { createStoreInvitationDelivery } from './infrastructure/store-application-invitations.js';
import { buildInvitationEmail } from './infrastructure/store-application-review-email-templates.js';
import { sendTransactionalEmail } from './infrastructure/email-provider.js';

const mongo = mongoConnection();
try {
  await mongoose.connect(mongo.uri, { ...mongo.options, serverSelectionTimeoutMS: 10_000, autoIndex: false });
  const delivery = createStoreInvitationDelivery({ StoreInvitation, sendEmail: sendTransactionalEmail, buildEmail: buildInvitationEmail });
  const summary = await delivery.resendPendingInvitations();
  console.log(`📨 Invitaciones de tiendas: enviadas ${summary.sent}, fallidas ${summary.failed}, omitidas ${summary.skipped}.`);
  if (summary.failed) process.exitCode = 1;
} catch (err) {
  console.error('❌ El reenvío de invitaciones falló:', err?.extensions?.code ?? err?.name ?? 'ERROR');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
