// ============================================================
// ALTA DE LA TIENDA AL APROBAR UNA SOLICITUD (PIC-146)
//
// approveStoreApplication crea, a partir de la solicitud:
//   · una Store por sucursal, INACTIVA (isActive false) hasta que el OWNER termine de
//     configurarla, con dirección, horario y costos de envío; apunta a la solicitud
//     (applicationId) para sus datos fiscales y bancarios, que no se copian;
//   · el OWNER: una cuenta nueva para el correo del representante (correo ya verificado con
//     el código, sin contraseña: la elige con su invitación), con rol OWNER en Neo4j, OWNS y
//     WORKS_AT en cada sucursal. Si el correo ya tiene cuenta no se duplica ni se le cambia el
//     rol: su invitación le sumará el rol y las sucursales al aceptarla (PIC-149);
//   · una invitación por empleado (y la del OWNER), 7 días, con su correo.
//
// "Ya tiene cuenta" solo vale para una cuenta con el correo VERIFICADO y activa. Una sin
// verificar con ese correo (registerCustomer de cualquiera, con su propia contraseña) se borra
// antes de crear la cuenta nueva o la invitación: nunca pudo iniciar sesión (login exige el
// correo verificado), así que no tiene sesiones ni datos, y borrarla garantiza que esa
// contraseña no sirva para entrar como OWNER o empleado. Una verificada pero desactivada
// detiene la aprobación (EMAIL_ALREADY_REGISTERED): un administrador decide qué hacer con ella.
// PIC-149: aceptar una invitación debe confiar en el token y en que el correo coincida, nunca
// en invitation.userId (puede apuntar a una cuenta que ya no existe o que cambió).
//
// Todo o nada en lo posible, e idempotente:
//   1. Reclamo: IN_REVIEW → APPROVED en una escritura condicionada a la revisión leída, con el
//      registro `approval` que fija los ids de las sucursales y del OWNER. Un reintento crea
//      exactamente lo mismo (las sucursales también son únicas por solicitud y sucursal).
//   2. MongoDB: sucursales, OWNER e invitaciones (cada una solo si no existe). Con una
//      transacción si el despliegue la admite (réplica o mongos, como Atlas): el reclamo y
//      este paso se confirman juntos o nada. Sin transacción (Mongo suelto de Docker), el
//      reclamo va primero y un fallo deja la solicitud APPROVED con `approval` incompleto:
//      volver a llamar approveStoreApplication retoma desde ahí sin duplicar.
//   3. Neo4j (fuera de la transacción): las sucursales y el OWNER. Si falla, igual: se retoma.
//   4. `approval.completedAt` y el evento STORE_PROVISIONED (una sola vez).
//   5. Correos: los fallos no deshacen nada; quedan en la invitación y los reintenta
//      npm run resend:store-invitations.
// ============================================================

import { DomainError } from '../domain/errors.js';
import { statusHistoryEntry } from '../domain/store-application.js';
import { invitationPlan, ownerNameOf, provisioningNotices, storeDocumentsFor } from '../domain/store-application-review.js';
import { storeApplicationApprovedEvent, storeProvisionedEvent } from './security-events.js';

const busyError = () => new DomainError('La solicitud cambió mientras se aprobaba; inténtalo de nuevo.', 'SERVICE_UNAVAILABLE', { service: 'STORE_APPLICATION' });

// Lecturas lean: sin el campo vale el valor por omisión del esquema (verificado y activa).
const isUnverified = user => user.emailVerified === false;
const isInactive = user => user.isActive === false;

const employeeEmails = app => (app.employees ?? []).map(e => e.email).filter(Boolean);

function inactiveAccountError(app, email) {
  const index = (app.employees ?? []).findIndex(e => e.email === email);
  const field = email === app.applicantEmail || index < 0 ? 'legalRepresentative.email' : `employees[${index}].email`;
  return new DomainError('Ese correo pertenece a una cuenta desactivada; reactívala o cambia el correo antes de aprobar.', 'EMAIL_ALREADY_REGISTERED', { field });
}

/** Builds the approval provisioning (claim, MongoDB, Neo4j, completion and invitation e-mails). */
export function createStoreApplicationProvisioning({
  StoreApplication, Store, User, StoreInvitation, graph, withTransaction, invitations, emitEvent, newId, clock = () => new Date(),
}) {
  const optsOf = session => (session ? { session } : {});

  // Crea el documento si no existe. Sin transacción, un duplicado (otro intento lo creó en
  // medio) cuenta como hecho; dentro de una, el error aborta y la aprobación se reintenta.
  async function createOnce(Model, filter, doc, session) {
    if (await Model.findOne(filter, { _id: 1 }, { ...optsOf(session), lean: true })) return;
    try {
      await Model.create([doc], optsOf(session));
    } catch (error) {
      if (error?.code !== 11000 || session) throw error;
    }
  }

  // Cuentas verificadas y activas por correo (representante y empleados). Una desactivada
  // detiene la aprobación; las sin verificar no cuentan (las borra discardUnverified).
  async function trustedAccounts(app, session) {
    const emails = [...new Set([app.applicantEmail, ...employeeEmails(app)])];
    const users = await User.find({ email: { $in: emails } }, { email: 1, emailVerified: 1, isActive: 1 }, { ...optsOf(session), lean: true });
    const trusted = new Map();
    for (const user of users) {
      if (isUnverified(user)) continue;
      if (isInactive(user)) throw inactiveAccountError(app, user.email);
      trusted.set(user.email, user._id);
    }
    return trusted;
  }

  // Borra las cuentas sin verificar con esos correos (ver la cabecera).
  async function discardUnverified(emails, session) {
    if (emails.length) await User.deleteMany({ email: { $in: emails }, emailVerified: false }, optsOf(session));
  }

  // Paso 2. `app` ya está APPROVED con su `approval`; lo actualiza en memoria.
  async function mongoPhase(app, session, now) {
    const opts = optsOf(session);
    const approval = { ...app.approval };
    for (const doc of storeDocumentsFor(app, approval.storeIds)) await createOnce(Store, { _id: doc._id }, doc, session);

    const emails = employeeEmails(app);
    const accounts = await trustedAccounts(app, session);
    await discardUnverified([app.applicantEmail, ...emails], session);

    if (!approval.ownerExistingAccount) {
      const owner = await User.findOne({ _id: approval.ownerUserId }, { _id: 1 }, { ...opts, lean: true });
      if (!owner) {
        try {
          await User.create([{
            _id: approval.ownerUserId, name: ownerNameOf(app), email: app.applicantEmail, emailVerified: true, role: 'OWNER', isActive: true,
          }], opts);
        } catch (error) {
          if (error?.code !== 11000) throw error;
          if (session) throw busyError(); // alguien se registró con ese correo en medio: se reintenta desde IN_REVIEW
          const other = await User.findOne({ email: app.applicantEmail }, { _id: 1, emailVerified: 1, isActive: 1 }, { lean: true });
          if (!other) throw error;
          // Si es el mismo id, otra aprobación simultánea acaba de crear este OWNER: nada cambia.
          if (String(other._id) !== String(approval.ownerUserId)) {
            if (isUnverified(other)) throw busyError(); // registro sin verificar en medio: el reintento lo borra
            if (isInactive(other)) throw inactiveAccountError(app, app.applicantEmail);
            approval.ownerUserId = other._id;
            approval.ownerExistingAccount = true;
          }
        }
      }
    }

    const plan = invitationPlan(app, { ...approval, accounts, now });
    for (const invitation of plan) {
      await createOnce(StoreInvitation, { applicationId: app._id, email: invitation.email }, invitation, session);
    }

    approval.mongoCompletedAt = now;
    await StoreApplication.updateOne({ _id: app._id }, {
      $set: {
        'approval.ownerUserId': approval.ownerUserId,
        'approval.ownerExistingAccount': approval.ownerExistingAccount,
        'approval.mongoCompletedAt': now,
      },
    }, opts);
    app.approval = approval;
  }

  // Paso 3: las sucursales en el grafo y, si el OWNER es cuenta nueva, su rol y sus sucursales.
  async function graphPhase(app) {
    const { approval } = app;
    graph.assertReady();
    const stores = storeDocumentsFor(app, approval.storeIds);
    await graph.syncStores(stores);
    if (!approval.ownerExistingAccount) {
      await graph.ensureUser({ id: approval.ownerUserId, email: app.applicantEmail, name: ownerNameOf(app) }, 'OWNER');
      for (const store of stores) {
        await graph.setStoreOwner(approval.ownerUserId, store._id);
        await graph.assignStore(approval.ownerUserId, store._id);
      }
    }
    const now = clock();
    await StoreApplication.updateOne({ _id: app._id }, { $set: { 'approval.graphSyncedAt': now } });
    app.approval = { ...approval, graphSyncedAt: now };
  }

  // Pasos 3 a 5 (lo que falte) y el resultado de la aprobación.
  async function finish(app, ctx) {
    if (!app.approval.mongoCompletedAt) {
      await withTransaction(session => mongoPhase(app, session, clock()));
    }
    if (!app.approval.graphSyncedAt) await graphPhase(app);
    if (!app.approval.completedAt) {
      const completed = await StoreApplication.updateOne(
        { _id: app._id, 'approval.completedAt': null },
        { $set: { 'approval.completedAt': clock() } },
      );
      if (completed.matchedCount) {
        emitEvent(storeProvisionedEvent({ applicationId: app._id, storeIds: app.approval.storeIds, ownerUserId: app.approval.ownerUserId }), ctx);
      }
    }
    await invitations.deliverApplicationInvitations(app._id);
    const saved = await StoreInvitation.find({ applicationId: app._id }, null, { lean: true, sort: { createdAt: 1 } });
    return {
      applicationId: app._id,
      storeIds: app.approval.storeIds.map(String),
      ownerUserId: app.approval.ownerUserId ? String(app.approval.ownerUserId) : null,
      provisioningComplete: true,
      notices: provisioningNotices(saved),
    };
  }

  /**
   * IN_REVIEW → APPROVED plus provisioning. `app` is the application as read (its revision guards
   * the claim). Returns null when another write won the claim (the caller re-reads and retries).
   */
  async function approve(app, actor, ctx) {
    const now = clock();
    // Antes del reclamo, para que una cuenta desactivada no deje nada escrito.
    const existingOwnerId = (await trustedAccounts(app, null)).get(app.applicantEmail);
    const approval = {
      actorId: actor.id,
      startedAt: now,
      storeIds: (app.branches ?? []).map(() => newId()),
      ownerUserId: existingOwnerId ?? newId(),
      ownerExistingAccount: Boolean(existingOwnerId),
      mongoCompletedAt: null,
      graphSyncedAt: null,
      completedAt: null,
    };
    // Sin transacción el reclamo ya quedó escrito aunque el paso 2 falle: el evento sale enseguida.
    let announced = false;
    const announce = () => { if (!announced) { announced = true; emitEvent(storeApplicationApprovedEvent({ applicationId: app._id }), ctx); } };
    const claimed = await withTransaction(async session => {
      const result = await StoreApplication.updateOne(
        { _id: app._id, revision: app.revision, status: 'IN_REVIEW' },
        {
          $set: { status: 'APPROVED', isOpen: false, approval },
          $push: { statusHistory: statusHistoryEntry('APPROVED', now, { actorId: actor.id }) },
          $inc: { revision: 1 },
        },
        optsOf(session),
      );
      if (!result.matchedCount) return null;
      if (!session) announce();
      const current = { ...app, status: 'APPROVED', isOpen: false, approval: { ...approval } };
      await mongoPhase(current, session, now);
      return current;
    });
    if (!claimed) return null;
    announce();
    return finish(claimed, ctx);
  }

  /** Retoma una aprobación ya reclamada (APPROVED con `approval`), completa o no. */
  const resume = (app, ctx) => finish({ ...app, approval: { ...app.approval } }, ctx);

  return { approve, resume };
}
