// ============================================================
// INVITACIONES DE TIENDA — aceptar y reenviar (PIC-149), resolvers
//
// La aprobación (PIC-146) manda a cada invitado la liga /invitacion/<token>. Operaciones:
//   storeInvitation(token)                     público: la tienda, sus sucursales, el rol y qué
//                                              pedir (contraseña o iniciar sesión; aviso de
//                                              privacidad en empleados)
//   acceptStoreInvitation(input)               público: cuenta nueva, sin verificar o sin
//                                              contraseña; elige nombre y contraseña y devuelve
//                                              la sesión, igual que login
//   acceptStoreInvitationForAccount(token, …)  con sesión: la cuenta con contraseña del mismo
//                                              correo; suma el rol y las sucursales y devuelve
//                                              una sesión nueva (las anteriores se revocan)
//   storeInvitations(storeId)                  OWNER de la sucursal o ADMIN
//   reissueStoreInvitation(id)                 OWNER (invitaciones de empleados de sus
//                                              sucursales) o ADMIN: token nuevo y 7 días más
//
// Confianza: el token (solo su SHA-256 en la base) y que el correo de la cuenta sea el de la
// invitación. NUNCA invitation.userId: puede apuntar a una cuenta que ya no existe o cambió.
//
// Un solo uso: la aceptación reclama la invitación con una escritura condicionada a su token y a
// PENDING sin vencer; de dos aceptaciones simultáneas gana una y la otra recibe INVITATION_USED.
// El reclamo y la cuenta (contraseña, correo verificado, rol) van en una transacción si el
// despliegue la admite; sin ella, si la cuenta falla se devuelve el reclamo. Neo4j (rol, OWNS y
// WORKS_AT, como el alta) va después: si no responde, la invitación queda ACCEPTED sin
// completedAt y la misma cuenta la retoma (mismo token y contraseña, o con su sesión); también
// repite una ya completada hace menos de 10 min (doble envío). Una reclamada y abandonada más
// de 10 min (el proceso cayó entre el reclamo y la cuenta) la puede reenviar un ADMIN.
// Una invitación de OWNER nunca le quita una sucursal a otro dueño (un ADMIN pudo transferirla
// mientras esperaba): INVITATION_STORE_OWNER_CHANGED y la invitación sigue PENDING.
// Ni el token, ni el correo, ni el nombre van a la bitácora.
// ============================================================

import { hashInvitationToken, isWellFormedInvitationToken } from '../domain/store-application-review.js';
import {
  INVITATION_ACCEPT_IP_LIMIT, INVITATION_ACCEPT_TOKEN_LIMIT, INVITATION_FAILURE_CODES, INVITATION_REISSUE_ID_LIMIT, INVITATION_REISSUE_LIMIT,
  INVITATION_RESUME_WINDOW_MS, INVITATION_VIEW_IP_LIMIT,
  acceptedPrivacyFields, accountStateOf, assertInvitationUsable, assertNoRoleConflict, assertPrivacyAccepted, foreignOwnedStore,
  invitationAccountExistsError, invitationEmailMismatchError, invitationManagementDenial, invitationNotFoundError, invitationPreview,
  invitationStateError, invitationStoreOwnerChangedError, invitationSummary, invitationUsedError, isAcceptanceRepeatable, isAcceptanceStalled,
  isInvitationAdmin, isObjectIdString, needsPassword, normalizeAcceptance, storeInvitationsDenial, visibleStoreIdsFor,
} from '../domain/store-invitations.js';
import { DomainError } from '../domain/errors.js';
import { storeInvitationAcceptFailedEvent, storeInvitationAcceptedEvent, storeInvitationReissuedEvent } from './security-events.js';

const WITH_TOKEN = '+tokenHash';
const busyError = () => new DomainError('La cuenta cambió mientras se aceptaba la invitación; inténtalo de nuevo.', 'SERVICE_UNAVAILABLE', { service: 'STORE_INVITATION' });
const sessionsBusyError = () => new DomainError('El servicio de sesiones no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'SESSIONS' });
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

/** Builds the store-invitation operations (preview, accept, list, reissue) with explicit dependencies. */
export function createStoreInvitationResolvers({
  StoreInvitation, Store, User, graph, withTransaction, delivery, enforceRateLimit, hashPassword, verifyPassword,
  openSession, revokeSessions, sessionGates, withUserLock, requireAuth, forbidden, emitEvent, newId, clock = () => new Date(),
}) {
  const optsOf = session => (session ? { session } : {});

  async function findByToken(token) {
    if (!isWellFormedInvitationToken(token)) return null;
    return StoreInvitation.findOne({ tokenHash: hashInvitationToken(token) }, WITH_TOKEN, { lean: true });
  }

  const findAccount = email => User.findOne({ email }, '+passwordHash', { lean: true });

  // Rol actual de la cuenta: el del grafo (manda) o, si no tiene nodo, el espejo de Mongo.
  async function currentRoleOf(user) {
    const access = await graph.getAccess(user._id);
    return access?.role ?? user.role ?? null;
  }

  // Registra el rechazo (solo el código) y vuelve a lanzar el error.
  async function audited(ctx, work) {
    try {
      return await work();
    } catch (error) {
      const code = error?.extensions?.code;
      if (INVITATION_FAILURE_CODES.includes(code)) emitEvent(storeInvitationAcceptFailedEvent({ code }), ctx);
      throw error;
    }
  }

  // Reclama la invitación para `userId`. false si otra aceptación (o un reenvío) ganó.
  async function claim(invitation, userId, now, session) {
    const result = await StoreInvitation.updateOne(
      { _id: invitation._id, tokenHash: invitation.tokenHash, status: 'PENDING', expiresAt: { $gt: now } },
      { $set: { status: 'ACCEPTED', acceptedAt: now, acceptedUserId: userId, completedAt: null, ...acceptedPrivacyFields(invitation, now) } },
      optsOf(session),
    );
    return result.matchedCount > 0;
  }

  // Devuelve un reclamo sin completar de `userId` (con `acceptedAt`, solo el de esta aceptación):
  // si la cuenta no se pudo guardar sin transacción, o si una sucursal ya tiene otro dueño.
  async function releaseClaim(invitation, userId, acceptedAt = null) {
    await StoreInvitation.updateOne(
      { _id: invitation._id, status: 'ACCEPTED', acceptedUserId: userId, completedAt: null, ...(acceptedAt ? { acceptedAt } : {}) },
      { $set: { status: 'PENDING' }, $unset: { acceptedAt: 1, acceptedUserId: 1, privacyNoticeVersion: 1, privacyNoticeAcceptedAt: 1 } },
    ).catch(() => console.warn('No se pudo devolver el reclamo de una invitación de tienda.'));
  }

  // Tras perder el reclamo: el error que corresponde al estado actual. Si sigue PENDING y
  // vigente, un reenvío cambió el token en medio: el que se presentó ya no existe.
  async function lostClaimError(invitation) {
    const current = await StoreInvitation.findOne({ _id: invitation._id }, null, { lean: true });
    return invitationStateError(current, clock()) ?? invitationNotFoundError();
  }

  // Invitación de OWNER: ninguna de sus sucursales puede tener otro dueño (se revisa antes de
  // reclamar; applyAccess lo vuelve a exigir en la misma escritura de Neo4j).
  async function assertStoresOwnable(invitation, userId) {
    const storeIds = (invitation.storeIds ?? []).map(String);
    if (invitation.role !== 'OWNER' || !storeIds.length) return;
    const foreign = foreignOwnedStore(invitation, userId, await graph.storeOwnerIds(storeIds));
    if (foreign) throw invitationStoreOwnerChangedError(foreign);
  }

  // Neo4j: el rol y las sucursales, como el alta (OWNER: OWNS y WORKS_AT; empleado: su rol y
  // WORKS_AT). Idempotente: retomar una aceptación lo repite sin duplicar. El OWNER nunca le quita
  // una sucursal a otro dueño (INVITATION_STORE_OWNER_CHANGED).
  async function applyAccess(user, invitation) {
    graph.assertReady();
    const storeIds = (invitation.storeIds ?? []).map(String);
    const stores = storeIds.length ? await Store.find({ _id: { $in: storeIds } }, { name: 1, isActive: 1 }, { lean: true }) : [];
    if (stores.length) await graph.syncStores(stores);
    await graph.ensureUser({ id: user._id, email: user.email, name: user.name }, invitation.role);
    const found = storeIds.filter(id => stores.some(s => sameId(s._id, id)));
    for (const storeId of found) {
      if (invitation.role === 'OWNER') {
        if (!(await graph.addStoreOwnerIfUnowned(user._id, storeId))) throw invitationStoreOwnerChangedError(storeId);
        await graph.assignStore(user._id, storeId);
      } else {
        await graph.assignStoreStaffRole(user._id, storeId, invitation.role);
      }
    }
    if (!found.length) await graph.setRole(user._id, invitation.role);
  }

  // Neo4j, espejo del rol en Mongo, completedAt, bitácora, sesiones anteriores fuera y sesión nueva.
  // También al retomar: la cuenta sigue verificada y activa, las compuertas de Redis del login
  // (cambio de contraseña a medias, cuenta desactivada) y el choque de roles se revisan otra vez.
  // Solo la llamada que completa revoca las sesiones anteriores: un doble envío no le cierra al
  // primero la sesión que acaba de recibir.
  async function finish(userId, invitation, ctx, { newAccount }) {
    const user = await User.findOne({ _id: userId }, null, { lean: true });
    if (!user || user.isActive === false || user.emailVerified === false) throw invitationNotFoundError();
    const gates = await sessionGates(userId);
    if (gates.disabled) throw invitationNotFoundError();
    if (gates.resetPending) throw sessionsBusyError();
    graph.assertReady();
    assertNoRoleConflict(await currentRoleOf(user), invitation.role);
    try {
      await applyAccess(user, invitation);
    } catch (error) {
      if (error?.extensions?.code === 'INVITATION_STORE_OWNER_CHANGED') await releaseClaim(invitation, userId);
      throw error;
    }
    await User.updateOne({ _id: userId }, { $set: { role: invitation.role } });
    const completed = await StoreInvitation.updateOne(
      { _id: invitation._id, status: 'ACCEPTED', acceptedUserId: userId, completedAt: null },
      { $set: { completedAt: clock() } },
    );
    if (completed.matchedCount) {
      emitEvent(storeInvitationAcceptedEvent({
        invitationId: invitation._id, applicationId: invitation.applicationId, userId, role: invitation.role, storeIds: invitation.storeIds ?? [], newAccount,
      }), ctx);
      await revokeSessions(userId);
    }
    return openSession(await User.findById(userId), ctx);
  }

  // Cuenta del correo invitado con la contraseña elegida (dentro del reclamo).
  async function writeAccount(user, userId, invitation, { name, password }, session) {
    const passwordHash = hashPassword(password);
    if (!user) {
      await User.create([{
        _id: userId, name, email: invitation.email, emailVerified: true, isActive: true, role: invitation.role, passwordHash,
      }], optsOf(session));
      return;
    }
    // Condicionada al estado que se validó: si en medio se verificó, eligió contraseña o se
    // desactivó, no se pisa. Nunca reactiva una cuenta.
    const guard = user.emailVerified === false
      ? { emailVerified: false, isActive: { $ne: false } }
      : { emailVerified: { $ne: false }, isActive: { $ne: false }, passwordHash: { $exists: false } };
    const result = await User.updateOne(
      { _id: user._id, email: invitation.email, ...guard },
      {
        $set: { name, passwordHash, emailVerified: true },
        $unset: { emailVerificationTokenHash: 1, emailVerificationExpiresAt: 1, pendingEmail: 1, passwordResetTokenHash: 1, passwordResetExpiresAt: 1 },
      },
      optsOf(session),
    );
    if (!result.matchedCount) throw busyError();
  }

  // Por IP antes de leer nada; por token después de validar los datos (un error de dedo no
  // gasta los intentos de la invitación) y antes de comprobar una contraseña o reclamar.
  const rateLimitIp = ctx => enforceRateLimit('invitation-accept', ctx, INVITATION_ACCEPT_IP_LIMIT);
  const rateLimitToken = (ctx, token) => enforceRateLimit('invitation-accept-token', ctx, INVITATION_ACCEPT_TOKEN_LIMIT, hashInvitationToken(token));

  function deny(denial) {
    if (denial.reason === 'PERMISSION_REQUIRED') throw forbidden(`Se requiere el permiso "${denial.permission}".`, 'PERMISSION_REQUIRED', { permission: denial.permission });
    throw forbidden('Esa sucursal no pertenece a tu alcance.', 'STORE_NOT_ASSIGNED', denial.storeId ? { storeId: denial.storeId } : {});
  }

  return {
    Query: {
      storeInvitation: async (_, { token }, ctx) => {
        await enforceRateLimit('invitation-view', ctx, INVITATION_VIEW_IP_LIMIT);
        const invitation = await findByToken(token);
        assertInvitationUsable(invitation, clock());
        const storeIds = (invitation.storeIds ?? []).map(String);
        const [stores, user] = await Promise.all([
          storeIds.length ? Store.find({ _id: { $in: storeIds } }, { name: 1 }, { lean: true }) : [],
          findAccount(invitation.email),
        ]);
        return invitationPreview(invitation, { stores, accountState: accountStateOf(user) });
      },

      storeInvitations: async (_, { storeId }, ctx) => {
        const actor = requireAuth(ctx);
        const denial = storeInvitationsDenial(actor, storeId);
        if (denial) deny(denial);
        if (!isObjectIdString(storeId)) return [];
        const now = clock();
        const invitations = await StoreInvitation.find({ storeIds: storeId }, null, { lean: true, sort: { createdAt: 1 } });
        const visibleStoreIds = visibleStoreIdsFor(actor);
        return invitations.map(inv => invitationSummary(inv, now, { visibleStoreIds }));
      },
    },

    Mutation: {
      acceptStoreInvitation: (_, { input }, ctx) => audited(ctx, async () => {
        const { token, name, password, privacyNotice } = input ?? {};
        await rateLimitIp(ctx);
        const invitation = await findByToken(token);

        // Repetir una aceptación (Neo4j la dejó a medias, o doble envío): misma cuenta y contraseña.
        if (isAcceptanceRepeatable(invitation, clock())) {
          await rateLimitToken(ctx, token);
          const user = await findAccount(invitation.email);
          if (!user || !sameId(user._id, invitation.acceptedUserId) || typeof password !== 'string' || password.length > 1024
            || !verifyPassword(password, user.passwordHash)) throw invitationUsedError();
          return withUserLock(user._id, () => finish(user._id, invitation, ctx, { newAccount: true }));
        }

        assertInvitationUsable(invitation, clock());
        const clean = normalizeAcceptance(invitation, { name, password, privacyNotice });
        await rateLimitToken(ctx, token);
        const user = await findAccount(invitation.email);
        const state = accountStateOf(user);
        if (!needsPassword(state)) throw invitationAccountExistsError();
        graph.assertReady(); // sin Neo4j no se gasta la invitación
        if (state === 'PASSWORDLESS') assertNoRoleConflict(await currentRoleOf(user), invitation.role);
        const userId = user?._id ?? newId();
        await assertStoresOwnable(invitation, userId); // antes de escribir la contraseña

        return withUserLock(userId, async () => {
          const now = clock();
          await withTransaction(async session => {
            if (!(await claim(invitation, userId, now, session))) throw await lostClaimError(invitation);
            try {
              await writeAccount(user, userId, invitation, { name: clean.name, password }, session);
            } catch (error) {
              if (!session) await releaseClaim(invitation, userId, now);
              if (error?.code === 11000) throw busyError(); // alguien se registró con ese correo en medio
              throw error;
            }
          });
          return finish(userId, invitation, ctx, { newAccount: true });
        });
      }),

      acceptStoreInvitationForAccount: (_, { token, privacyNotice = null }, ctx) => audited(ctx, async () => {
        const me = requireAuth(ctx);
        await rateLimitIp(ctx);
        const invitation = await findByToken(token);
        if (isAcceptanceRepeatable(invitation, clock()) && sameId(invitation.acceptedUserId, me.id)) {
          return withUserLock(me.id, () => finish(invitation.acceptedUserId, invitation, ctx, { newAccount: false }));
        }
        assertInvitationUsable(invitation, clock());
        assertPrivacyAccepted(invitation, privacyNotice);
        await rateLimitToken(ctx, token);
        // El correo de la cuenta en la base, no el del JWT (pudo cambiar después del login).
        const user = await User.findOne({ _id: me.id }, null, { lean: true });
        if (!user || user.email !== invitation.email) throw invitationEmailMismatchError();
        if (user.isActive === false || user.emailVerified === false) throw invitationNotFoundError();
        graph.assertReady();
        assertNoRoleConflict(await currentRoleOf(user), invitation.role);
        await assertStoresOwnable(invitation, user._id);

        return withUserLock(user._id, async () => {
          const now = clock();
          if (!(await claim(invitation, user._id, now, null))) throw await lostClaimError(invitation);
          return finish(user._id, invitation, ctx, { newAccount: false });
        });
      }),

      reissueStoreInvitation: async (_, { id }, ctx) => {
        const actor = requireAuth(ctx);
        const invitation = isObjectIdString(id) ? await StoreInvitation.findOne({ _id: id }, WITH_TOKEN, { lean: true }) : null;
        if (!invitation || invitation.status === 'REVOKED') throw invitationNotFoundError();
        const denial = invitationManagementDenial(actor, invitation);
        if (denial) deny(denial);
        // Una aceptada sin completar y abandonada (el proceso cayó tras el reclamo): un ADMIN la
        // devuelve a PENDING con un token nuevo. Cualquier otra aceptada ya se usó.
        const now = clock();
        const stalled = invitation.status === 'ACCEPTED' && isInvitationAdmin(actor) && isAcceptanceStalled(invitation, now);
        if (invitation.status === 'ACCEPTED' && !stalled) throw invitationUsedError();
        await enforceRateLimit('invitation-reissue', ctx, INVITATION_REISSUE_LIMIT, actor.id);
        await enforceRateLimit('invitation-reissue-id', ctx, INVITATION_REISSUE_ID_LIMIT, String(invitation._id));
        const outcome = await delivery.reissue(invitation, stalled ? { stalledBefore: new Date(now.getTime() - INVITATION_RESUME_WINDOW_MS) } : {});
        const current = await StoreInvitation.findOne({ _id: invitation._id }, null, { lean: true });
        if (outcome === 'SKIPPED' && current?.status === 'ACCEPTED') throw invitationUsedError();
        if (outcome !== 'SKIPPED') emitEvent(storeInvitationReissuedEvent({ invitationId: invitation._id, applicationId: invitation.applicationId }), ctx);
        return invitationSummary(current, clock(), { visibleStoreIds: visibleStoreIdsFor(actor) });
      },
    },
  };
}
