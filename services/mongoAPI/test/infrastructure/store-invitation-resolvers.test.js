// Aceptación y reenvío de invitaciones de tienda (PIC-149) con MongoDB, Neo4j, correo y sesiones
// simulados: vista pública por token, aceptación con contraseña (cuenta nueva, OWNER sin
// contraseña, registro sin verificar), aceptación con la sesión de la cuenta del mismo correo,
// vencida, usada, correo distinto, choque de roles, dos aceptaciones simultáneas (gana una),
// Neo4j caído antes y después del reclamo (se retoma), reenvío (invalida el token anterior),
// permisos del reenvío y del listado, límites y bitácora sin datos personales.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { forbidden, requireAuth } from '../../src/auth.js';
import { PERMISSIONS, ROLE_CATALOG } from '../../src/domain/access.js';
import { DomainError } from '../../src/domain/errors.js';
import { EMPLOYEE_PRIVACY_NOTICE } from '../../src/domain/legal-documents.js';
import { INVITATION_TTL_MS, createInvitationToken, hashInvitationToken } from '../../src/domain/store-application-review.js';
import { createStoreInvitationResolvers } from '../../src/infrastructure/store-invitation-resolvers.js';
import { createStoreInvitationDelivery } from '../../src/infrastructure/store-application-invitations.js';
import { buildInvitationEmail } from '../../src/infrastructure/store-application-review-email-templates.js';
import { hashPassword, verifyPassword } from '../../src/infrastructure/passwords.js';
import { memoryCollection } from '../support/memory-collection.js';

const NOW = new Date('2026-12-08T12:00:00.000Z');
const DAY = 24 * 60 * 60_000;
let seq = 0;
const hexId = () => (seq += 1).toString(16).padStart(24, '0');
const APP_ID = 'ab'.padEnd(24, '0');
const S1 = 'a1'.padEnd(24, '0');
const S2 = 'a2'.padEnd(24, '0');
const OTHER_STORE = 'a9'.padEnd(24, '0');
const PRIVACY = { accepted: true, version: EMPLOYEE_PRIVACY_NOTICE.version };

const permissionsOf = role => {
  const byName = new Map(ROLE_CATALOG.map(r => [r.name, r]));
  const out = new Set();
  const walk = name => { const r = byName.get(name); r.permissions.forEach(p => out.add(p)); r.inherits.forEach(walk); };
  walk(role);
  return [...out];
};
const sessionOf = (role, id, { ownedStoreIds = [], email = null } = {}) => ({
  currentUser: { id, email, role, permissions: permissionsOf(role), storeIds: ownedStoreIds, ownedStoreIds },
  ip: '203.0.113.9', userAgent: 'tests',
});
const anonymous = { currentUser: null, ip: '203.0.113.9', userAgent: 'tests' };

function fixture({ transactions = false } = {}) {
  let now = new Date(NOW);
  const clock = () => new Date(now);
  const StoreInvitation = memoryCollection({ clock, unique: [['applicationId', 'email'], ['tokenHash']], newId: hexId });
  const Store = memoryCollection({ clock });
  const User = memoryCollection({ clock, unique: [['email']], newId: hexId });
  const collections = [StoreInvitation, Store, User];
  const state = { graphDown: false, failGraphOnce: false, emailDown: false, rateLimited: new Set(), resetPending: new Set(), disabled: new Set(), beforeApply: null };
  const roles = new Map();
  const owns = new Set();
  const works = new Set();
  const sent = [];
  const events = [];
  const sessionsOpened = [];
  const revoked = [];
  const rateCalls = [];

  const graph = {
    assertReady() { if (state.graphDown) throw new DomainError('Neo4j caído.', 'SERVICE_UNAVAILABLE', { service: 'RBAC' }); },
    getAccess: async id => (roles.has(String(id)) ? { role: roles.get(String(id)) } : null),
    syncStores: async () => {},
    ensureUser: async (user, role) => {
      if (state.failGraphOnce) { state.failGraphOnce = false; throw new DomainError('Neo4j caído.', 'SERVICE_UNAVAILABLE', { service: 'RBAC' }); }
      if (state.beforeApply) { const hook = state.beforeApply; state.beforeApply = null; hook(); }
      if (!roles.has(String(user.id))) roles.set(String(user.id), role);
    },
    // Como Neo4j: setStoreOwner (assignStoreOwner de un ADMIN) reemplaza a los dueños anteriores;
    // addStoreOwnerIfUnowned solo agrega si nadie más es dueño.
    setStoreOwner: async (userId, storeId) => {
      for (const edge of [...owns]) if (edge.endsWith(`>${storeId}`)) owns.delete(edge);
      roles.set(String(userId), 'OWNER');
      owns.add(`${userId}>${storeId}`);
    },
    storeOwnerIds: async storeIds => new Map(storeIds.map(id => [id, [...owns].filter(e => e.endsWith(`>${id}`)).map(e => e.split('>')[0])]).filter(([, list]) => list.length)),
    addStoreOwnerIfUnowned: async (userId, storeId) => {
      if ([...owns].some(e => e.endsWith(`>${storeId}`) && e !== `${userId}>${storeId}`)) return false;
      roles.set(String(userId), 'OWNER');
      owns.add(`${userId}>${storeId}`);
      return true;
    },
    assignStore: async (userId, storeId) => { works.add(`${userId}>${storeId}`); },
    assignStoreStaffRole: async (userId, storeId, role) => { roles.set(String(userId), role); works.add(`${userId}>${storeId}`); },
    setRole: async (userId, role) => { roles.set(String(userId), role); },
  };
  // Con `transactions`, una transacción falsa: si `work` falla, todo vuelve a como estaba. Corren
  // una tras otra (el aislamiento de Mongo), para que deshacer una no deshaga la de otra.
  let txQueue = Promise.resolve();
  async function withTransaction(work) {
    if (!transactions) return work(null);
    const run = async () => {
      const saved = collections.map(c => c.snapshot());
      try {
        return await work('session');
      } catch (error) {
        collections.forEach((c, i) => c.restore(saved[i]));
        throw error;
      }
    };
    const result = txQueue.then(run, run);
    txQueue = result.catch(() => {});
    return result;
  }
  const sendEmail = async mail => {
    if (state.emailDown) throw new DomainError('Sin correo.', 'EMAIL_DELIVERY_UNAVAILABLE');
    sent.push(mail);
  };
  const delivery = createStoreInvitationDelivery({ StoreInvitation, sendEmail, buildEmail: buildInvitationEmail, clock });
  const enforceRateLimit = async (action, ctx, limit, subject = ctx.ip) => {
    rateCalls.push({ action, limit, subject });
    if (state.rateLimited.has(action)) throw new DomainError('Intenta de nuevo más tarde.', 'RATE_LIMITED', { retryAfterSeconds: 3600 });
  };
  const { Query, Mutation } = createStoreInvitationResolvers({
    StoreInvitation, Store, User, graph, withTransaction, delivery, enforceRateLimit, hashPassword, verifyPassword,
    openSession: async (user, ctx) => {
      sessionsOpened.push({ userId: String(user._id), ip: ctx.ip });
      return { token: `jwt-${user._id}`, refreshToken: `refresh-${user._id}`, user: { id: String(user._id), email: user.email, role: user.role } };
    },
    revokeSessions: async userId => { revoked.push(String(userId)); },
    sessionGates: async userId => ({ resetPending: state.resetPending.has(String(userId)), disabled: state.disabled.has(String(userId)) }),
    withUserLock: (_userId, work) => work(),
    requireAuth, forbidden,
    emitEvent: (event, ctx) => events.push({ event, ctx }),
    newId: hexId,
    clock,
  });

  // Una invitación como la deja la aprobación, con un token conocido.
  async function invite(over = {}) {
    const token = createInvitationToken();
    const [invitation] = await StoreInvitation.create([{
      applicationId: APP_ID, kind: 'EMPLOYEE', email: `e${seq}@frutas.test`, name: 'Eva Empleada', role: 'STAFF', storeIds: [S1, S2],
      tradeName: 'Frutas Éxito', userId: null, existingAccount: false, tokenHash: hashInvitationToken(token),
      expiresAt: new Date(now.getTime() + INVITATION_TTL_MS), status: 'PENDING', emailStatus: 'SENT', emailAttempts: 1, ...over,
    }]);
    return { token, invitation };
  }
  const ownerInvite = over => invite({ kind: 'OWNER', role: 'OWNER', name: 'Gabriela Dueña', ...over });
  const tokensSentTo = email => sent.filter(m => m.to === email).map(m => /\/invitacion\/([A-Za-z0-9_-]{43})/.exec(m.text)?.[1]);
  const reload = id => StoreInvitation.findById(id);

  return {
    Query, Mutation, StoreInvitation, Store, User, state, roles, owns, works, sent, events, sessionsOpened, revoked, rateCalls,
    invite, ownerInvite, tokensSentTo, reload, clock, graph,
    advance: ms => { now = new Date(now.getTime() + ms); },
    ready: async () => { await Store.create([{ _id: S1, name: 'Frutas Éxito - Centro', isActive: false }, { _id: S2, name: 'Frutas Éxito - Norte', isActive: false }]); },
  };
}

async function readyFixture(options) {
  const f = fixture(options);
  await f.ready();
  return f;
}

const rejects = (promise, code, check = () => {}) => assert.rejects(promise, e => {
  assert.equal(e.extensions?.code, code, `${e.message} ${JSON.stringify(e.extensions)}`);
  check(e.extensions);
  return true;
});
const accept = (f, token, over = {}) => f.Mutation.acceptStoreInvitation(null, { input: { token, name: 'Eva Empleada', password: 'Segura12345', privacyNotice: PRIVACY, ...over } }, anonymous);
const eventsOf = (f, type) => f.events.filter(e => e.event.type === type).map(e => e.event);

describe('vista pública por token', () => {
  test('muestra la tienda, las sucursales, el rol, el correo y qué pedir', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const view = await f.Query.storeInvitation(null, { token }, anonymous);
    assert.equal(view.kind, 'EMPLOYEE');
    assert.equal(view.role, 'STAFF');
    assert.equal(view.email, invitation.email);
    assert.equal(view.name, 'Eva Empleada');
    assert.equal(view.tradeName, 'Frutas Éxito');
    assert.deepEqual(view.stores, [{ id: S1, name: 'Frutas Éxito - Centro' }, { id: S2, name: 'Frutas Éxito - Norte' }]);
    assert.equal(view.accountExists, false);
    assert.equal(view.privacyNoticeRequired, true);
    assert.equal(view.privacyNoticeVersion, EMPLOYEE_PRIVACY_NOTICE.version);
    assert.deepEqual(f.rateCalls.map(c => c.action), ['invitation-view']);
  });

  test('cuenta con contraseña: accountExists; OWNER sin aviso de privacidad', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.ownerInvite();
    await f.User.create([{ name: 'Gabi', email: invitation.email, emailVerified: true, isActive: true, role: 'CUSTOMER', passwordHash: hashPassword('Previa12345') }]);
    const view = await f.Query.storeInvitation(null, { token }, anonymous);
    assert.equal(view.accountExists, true);
    assert.equal(view.privacyNoticeRequired, false);
  });

  test('token mal formado o desconocido: INVITATION_NOT_FOUND; vencida: INVITATION_EXPIRED; aceptada: INVITATION_USED', async () => {
    const f = await readyFixture();
    await rejects(f.Query.storeInvitation(null, { token: 'corto' }, anonymous), 'INVITATION_NOT_FOUND');
    await rejects(f.Query.storeInvitation(null, { token: createInvitationToken() }, anonymous), 'INVITATION_NOT_FOUND');
    const { token: revokedToken } = await f.invite({ status: 'REVOKED' });
    await rejects(f.Query.storeInvitation(null, { token: revokedToken }, anonymous), 'INVITATION_NOT_FOUND');
    const { token: used } = await f.invite({ status: 'ACCEPTED', completedAt: NOW });
    await rejects(f.Query.storeInvitation(null, { token: used }, anonymous), 'INVITATION_USED');
    const { token, invitation } = await f.invite();
    f.advance(INVITATION_TTL_MS + 1);
    await rejects(f.Query.storeInvitation(null, { token }, anonymous), 'INVITATION_EXPIRED', ext => assert.equal(ext.expiresAt, new Date(invitation.expiresAt).toISOString()));
  });

  test('límite por IP: RATE_LIMITED sin leer la invitación', async () => {
    const f = await readyFixture();
    const { token } = await f.invite();
    f.state.rateLimited.add('invitation-view');
    await rejects(f.Query.storeInvitation(null, { token }, anonymous), 'RATE_LIMITED');
  });
});

describe('aceptar con contraseña (acceptStoreInvitation)', () => {
  test('correo sin cuenta (empleado): crea la cuenta verificada, aplica rol y sucursales, guarda el aviso y devuelve la sesión', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite({ role: 'MANAGER' });
    const payload = await accept(f, token, { name: '  Eva   Gerente ' });
    const user = await f.User.findOne({ email: invitation.email });
    assert.equal(user.name, 'Eva Gerente');
    assert.equal(user.emailVerified, true);
    assert.equal(user.role, 'MANAGER');
    assert.ok(verifyPassword('Segura12345', user.passwordHash));
    assert.deepEqual(payload, { token: `jwt-${user._id}`, refreshToken: `refresh-${user._id}`, user: { id: String(user._id), email: invitation.email, role: 'MANAGER' } });
    assert.equal(f.roles.get(String(user._id)), 'MANAGER');
    assert.deepEqual([...f.works].sort(), [`${user._id}>${S1}`, `${user._id}>${S2}`]);
    const saved = await f.reload(invitation._id);
    assert.equal(saved.status, 'ACCEPTED');
    assert.equal(String(saved.acceptedUserId), String(user._id));
    assert.ok(saved.completedAt);
    assert.equal(saved.privacyNoticeVersion, EMPLOYEE_PRIVACY_NOTICE.version);
    assert.deepEqual(f.rateCalls.map(c => c.action), ['invitation-accept', 'invitation-accept-token']);
    assert.equal(f.rateCalls[1].subject, hashInvitationToken(token), 'el límite por token usa su hash');

    const [event] = eventsOf(f, 'STORE_INVITATION_ACCEPTED');
    assert.equal(event.actorId, user._id);
    assert.deepEqual(event.metadata, { invitationId: String(invitation._id), applicationId: APP_ID, role: 'MANAGER', storeIds: [S1, S2], newAccount: true });
    const logged = JSON.stringify(f.events);
    for (const secret of [invitation.email, 'Eva', token, 'Segura12345']) assert.ok(!logged.includes(secret), `la bitácora no lleva ${secret}`);
  });

  test('OWNER sin contraseña (creado al aprobar): fija la contraseña en esa cuenta, OWNS y WORKS_AT en cada sucursal', async () => {
    const f = await readyFixture();
    const ownerId = hexId();
    const { token, invitation } = await f.ownerInvite({ userId: hexId() /* un id que ya no existe: no se usa */ });
    await f.User.create([{ _id: ownerId, name: 'Gabriela Hernández', email: invitation.email, emailVerified: true, isActive: true, role: 'OWNER' }]);
    f.roles.set(ownerId, 'OWNER');
    await f.graph.setStoreOwner(ownerId, S1); // como lo dejó el alta: ya es su dueño
    await f.graph.setStoreOwner(ownerId, S2);
    await f.Mutation.acceptStoreInvitation(null, { input: { token, name: 'Gabriela H.', password: 'Duena123456' } }, anonymous);
    const user = await f.User.findById(ownerId);
    assert.ok(verifyPassword('Duena123456', user.passwordHash));
    assert.equal(user.name, 'Gabriela H.');
    assert.equal(f.User.docs.length, 1);
    assert.deepEqual([...f.owns].sort(), [`${ownerId}>${S1}`, `${ownerId}>${S2}`]);
    assert.deepEqual([...f.works].sort(), [`${ownerId}>${S1}`, `${ownerId}>${S2}`]);
    assert.equal((await f.reload(invitation._id)).privacyNoticeVersion, undefined, 'el OWNER no acepta el aviso de empleados');
    assert.deepEqual(f.sessionsOpened.map(s => s.userId), [ownerId]);
  });

  test('registro sin verificar con ese correo: la aceptación lo toma, la contraseña anterior deja de servir', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const [squatter] = await f.User.create([{
      name: 'Otro', email: invitation.email, emailVerified: false, isActive: true, role: 'CUSTOMER', passwordHash: hashPassword('DelIntruso1'),
      emailVerificationTokenHash: 'h', emailVerificationExpiresAt: NOW,
    }]);
    await accept(f, token);
    const user = await f.User.findById(squatter._id);
    assert.equal(user.emailVerified, true);
    assert.equal(user.role, 'STAFF');
    assert.ok(verifyPassword('Segura12345', user.passwordHash));
    assert.ok(!verifyPassword('DelIntruso1', user.passwordHash));
    assert.equal(user.emailVerificationTokenHash, undefined);
  });

  test('el correo ya tiene cuenta con contraseña: INVITATION_ACCOUNT_EXISTS, la invitación sigue PENDING', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    await f.User.create([{ name: 'Eva', email: invitation.email, emailVerified: true, isActive: true, role: 'CUSTOMER', passwordHash: hashPassword('Previa12345') }]);
    await rejects(accept(f, token), 'INVITATION_ACCOUNT_EXISTS');
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
    assert.deepEqual(eventsOf(f, 'STORE_INVITATION_ACCEPT_FAILED').map(e => e.metadata), [{ code: 'INVITATION_ACCOUNT_EXISTS' }]);
  });

  test('cuenta desactivada: INVITATION_ACCOUNT_EXISTS (no se acepta por este camino)', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    await f.User.create([{ name: 'Eva', email: invitation.email, emailVerified: true, isActive: false, role: 'CUSTOMER' }]);
    await rejects(accept(f, token), 'INVITATION_ACCOUNT_EXISTS');
  });

  test('vencida: INVITATION_EXPIRED; usada: INVITATION_USED (un solo uso)', async () => {
    const f = await readyFixture();
    const { token } = await f.invite();
    await accept(f, token);
    await rejects(accept(f, token, { password: 'OtraClave123' }), 'INVITATION_USED');
    const { token: late } = await f.invite();
    f.advance(INVITATION_TTL_MS + 1);
    await rejects(accept(f, late), 'INVITATION_EXPIRED');
    assert.deepEqual(eventsOf(f, 'STORE_INVITATION_ACCEPT_FAILED').map(e => e.metadata.code), ['INVITATION_USED', 'INVITATION_EXPIRED']);
  });

  test('datos inválidos: contraseña corta, sin nombre, sin aviso de privacidad; no toca nada', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    await rejects(accept(f, token, { password: '123456789' }), 'PASSWORD_TOO_SHORT', ext => assert.equal(ext.minLength, 10));
    await rejects(accept(f, token, { name: ' ' }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'name', rule: 'REQUIRED' }]));
    await rejects(accept(f, token, { privacyNotice: null }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'privacyNotice', rule: 'REQUIRED' }]));
    await rejects(accept(f, token, { privacyNotice: { accepted: true, version: 'vieja' } }), 'VALIDATION_ERROR');
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
    assert.equal(f.User.docs.length, 0);
    assert.ok(!f.rateCalls.some(c => c.action === 'invitation-accept-token'), 'un error de dedo no gasta los intentos del token');
  });

  test('choque de roles: una cuenta sin contraseña que es personal de otra tienda no se vuelve OWNER', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.ownerInvite();
    const [staff] = await f.User.create([{ name: 'Sam', email: invitation.email, emailVerified: true, isActive: true, role: 'STAFF' }]);
    f.roles.set(String(staff._id), 'STAFF');
    await rejects(f.Mutation.acceptStoreInvitation(null, { input: { token, name: 'Sam', password: 'Segura12345' } }, anonymous), 'INVITATION_ROLE_CONFLICT',
      ext => assert.deepEqual({ currentRole: ext.currentRole, role: ext.role }, { currentRole: 'STAFF', role: 'OWNER' }));
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
  });

  test('dos aceptaciones simultáneas: gana una, la otra INVITATION_USED; una sola cuenta con la contraseña ganadora', async () => {
    for (const transactions of [false, true]) {
      const f = await readyFixture({ transactions });
      const { token, invitation } = await f.invite();
      const results = await Promise.allSettled([accept(f, token, { password: 'Primera12345' }), accept(f, token, { password: 'Segunda12345' })]);
      const won = results.filter(r => r.status === 'fulfilled');
      const lost = results.filter(r => r.status === 'rejected');
      assert.equal(won.length, 1, `transacciones: ${transactions}`);
      assert.equal(lost[0].reason.extensions.code, 'INVITATION_USED');
      const users = f.User.docs.filter(u => u.email === invitation.email);
      assert.equal(users.length, 1);
      const winner = results[0].status === 'fulfilled' ? 'Primera12345' : 'Segunda12345';
      assert.ok(verifyPassword(winner, users[0].passwordHash));
      assert.equal(eventsOf(f, 'STORE_INVITATION_ACCEPTED').length, 1);
    }
  });

  test('Neo4j caído antes del reclamo: SERVICE_UNAVAILABLE y la invitación sigue intacta', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    f.state.graphDown = true;
    await rejects(accept(f, token), 'SERVICE_UNAVAILABLE');
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
    assert.equal(f.User.docs.length, 0);
  });

  test('Neo4j falla tras el reclamo: queda ACCEPTED sin completar; el mismo token y contraseña lo retoman, otra contraseña no', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    f.state.failGraphOnce = true;
    await rejects(accept(f, token), 'SERVICE_UNAVAILABLE');
    const half = await f.reload(invitation._id);
    assert.equal(half.status, 'ACCEPTED');
    assert.equal(half.completedAt, null);
    assert.equal(f.sessionsOpened.length, 0);
    await rejects(accept(f, token, { password: 'Adivinada123' }), 'INVITATION_USED');
    const payload = await accept(f, token);
    const user = await f.User.findOne({ email: invitation.email });
    assert.equal(payload.user.id, String(user._id));
    assert.ok((await f.reload(invitation._id)).completedAt);
    assert.equal(f.roles.get(String(user._id)), 'STAFF');
    assert.equal(eventsOf(f, 'STORE_INVITATION_ACCEPTED').length, 1);
  });

  test('sin transacción, si la cuenta no se puede guardar el reclamo se devuelve', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    f.User.failNext('create');
    await assert.rejects(accept(f, token));
    const saved = await f.reload(invitation._id);
    assert.equal(saved.status, 'PENDING');
    assert.equal(saved.acceptedUserId, undefined);
    await accept(f, token); // y se puede volver a aceptar
    assert.equal((await f.reload(invitation._id)).status, 'ACCEPTED');
  });

  test('con transacción, un fallo de la cuenta deshace también el reclamo', async () => {
    const f = await readyFixture({ transactions: true });
    const { token, invitation } = await f.invite();
    f.User.failNext('create');
    await assert.rejects(accept(f, token));
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
  });

  test('límite: RATE_LIMITED sin gastar la invitación', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    f.state.rateLimited.add('invitation-accept-token');
    await rejects(accept(f, token), 'RATE_LIMITED');
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
  });
});

describe('aceptar con una cuenta existente (acceptStoreInvitationForAccount)', () => {
  async function withAccount(f, invitation, { role = 'CUSTOMER', email = invitation.email } = {}) {
    const [user] = await f.User.create([{ name: 'Eva', email, emailVerified: true, isActive: true, role, passwordHash: hashPassword('Previa12345') }]);
    f.roles.set(String(user._id), role);
    return { user, ctx: sessionOf(role, String(user._id), { email }) };
  }
  const acceptMine = (f, token, ctx, privacyNotice = PRIVACY) => f.Mutation.acceptStoreInvitationForAccount(null, { token, privacyNotice }, ctx);

  test('sin sesión: UNAUTHENTICATED', async () => {
    const f = await readyFixture();
    const { token } = await f.invite();
    await rejects(acceptMine(f, token, anonymous), 'UNAUTHENTICATED');
  });

  test('mismo correo: suma rol y sucursales, no cambia la contraseña, revoca las sesiones anteriores y abre una nueva', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite({ role: 'DELIVERY' });
    const { user, ctx } = await withAccount(f, invitation);
    const payload = await acceptMine(f, token, ctx);
    assert.equal(payload.user.id, String(user._id));
    const after = await f.User.findById(user._id);
    assert.equal(after.role, 'DELIVERY');
    assert.equal(after.passwordHash, user.passwordHash);
    assert.equal(f.roles.get(String(user._id)), 'DELIVERY');
    assert.deepEqual([...f.works].sort(), [`${user._id}>${S1}`, `${user._id}>${S2}`]);
    assert.deepEqual(f.revoked, [String(user._id)]);
    assert.deepEqual(f.sessionsOpened.map(s => s.userId), [String(user._id)]);
    assert.equal((await f.reload(invitation._id)).status, 'ACCEPTED');
    assert.equal(eventsOf(f, 'STORE_INVITATION_ACCEPTED')[0].metadata.newAccount, false);
  });

  test('OWNER con cuenta de cliente: queda OWNER con OWNS en cada sucursal', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.ownerInvite();
    const { user, ctx } = await withAccount(f, invitation);
    await acceptMine(f, token, ctx, null);
    assert.equal(f.roles.get(String(user._id)), 'OWNER');
    assert.deepEqual([...f.owns].sort(), [`${user._id}>${S1}`, `${user._id}>${S2}`]);
  });

  test('otro correo: INVITATION_EMAIL_MISMATCH (se compara el de la base, no el de la sesión) y la invitación sigue PENDING', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const { user } = await withAccount(f, invitation, { email: 'otra@x.test' });
    await rejects(acceptMine(f, token, sessionOf('CUSTOMER', String(user._id), { email: invitation.email })), 'INVITATION_EMAIL_MISMATCH');
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
    assert.deepEqual(eventsOf(f, 'STORE_INVITATION_ACCEPT_FAILED').map(e => e.metadata), [{ code: 'INVITATION_EMAIL_MISMATCH' }]);
  });

  test('vencida, usada, aviso de privacidad faltante y choque de roles', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const { ctx } = await withAccount(f, invitation);
    await rejects(acceptMine(f, token, ctx, null), 'VALIDATION_ERROR');
    await acceptMine(f, token, ctx);
    f.advance(11 * 60_000); // pasada la ventana del doble envío
    await rejects(acceptMine(f, token, ctx), 'INVITATION_USED');

    const { token: late, invitation: lateInv } = await f.invite();
    const { ctx: lateCtx } = await withAccount(f, lateInv);
    f.advance(INVITATION_TTL_MS + 1);
    await rejects(acceptMine(f, late, lateCtx), 'INVITATION_EXPIRED');

    const { token: forAdmin, invitation: adminInv } = await f.ownerInvite({ email: 'admin@x.test', applicationId: 'cd'.padEnd(24, '0'), expiresAt: new Date(f.clock().getTime() + DAY) });
    const { ctx: adminCtx } = await withAccount(f, adminInv, { role: 'ADMIN' });
    await rejects(acceptMine(f, forAdmin, adminCtx, null), 'INVITATION_ROLE_CONFLICT', ext => assert.equal(ext.currentRole, 'ADMIN'));
    assert.equal((await f.reload(adminInv._id)).status, 'PENDING');
  });

  test('Neo4j falla tras el reclamo: la misma cuenta lo retoma con su sesión; otra cuenta recibe INVITATION_USED', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const { user, ctx } = await withAccount(f, invitation);
    f.state.failGraphOnce = true;
    await rejects(acceptMine(f, token, ctx), 'SERVICE_UNAVAILABLE');
    assert.equal((await f.reload(invitation._id)).completedAt, null);
    await rejects(acceptMine(f, token, sessionOf('CUSTOMER', hexId())), 'INVITATION_USED');
    await acceptMine(f, token, ctx);
    assert.ok((await f.reload(invitation._id)).completedAt);
    assert.equal(f.roles.get(String(user._id)), 'STAFF');
  });
});

describe('reenvío y listado', () => {
  const admin = sessionOf('ADMIN', 'ad'.padEnd(24, '0'));
  const ownerOf = (...stores) => sessionOf('OWNER', 'ee'.padEnd(24, '0'), { ownedStoreIds: stores });
  const reissue = (f, id, ctx) => f.Mutation.reissueStoreInvitation(null, { id: String(id) }, ctx);

  test('ADMIN reenvía una vencida: token nuevo por correo, 7 días más, el anterior deja de servir', async () => {
    const f = await readyFixture();
    const { token: old, invitation } = await f.invite();
    f.advance(INVITATION_TTL_MS + DAY);
    await rejects(f.Query.storeInvitation(null, { token: old }, anonymous), 'INVITATION_EXPIRED');
    const summary = await reissue(f, invitation._id, admin);
    assert.equal(summary.status, 'PENDING');
    assert.equal(summary.expired, false);
    assert.equal(summary.emailStatus, 'SENT');
    assert.equal(new Date(summary.expiresAt).getTime(), f.clock().getTime() + INVITATION_TTL_MS);
    assert.ok(!('tokenHash' in summary));
    const [fresh] = f.tokensSentTo(invitation.email);
    assert.ok(fresh && fresh !== old);
    await rejects(f.Query.storeInvitation(null, { token: old }, anonymous), 'INVITATION_NOT_FOUND');
    await rejects(accept(f, old), 'INVITATION_NOT_FOUND');
    assert.equal((await f.Query.storeInvitation(null, { token: fresh }, anonymous)).email, invitation.email);
    await accept(f, fresh);
    assert.equal((await f.reload(invitation._id)).status, 'ACCEPTED');
    assert.deepEqual(eventsOf(f, 'STORE_INVITATION_REISSUED').map(e => e.metadata), [{ invitationId: String(invitation._id), applicationId: APP_ID }]);
    assert.ok(!JSON.stringify(f.events).includes(fresh));
  });

  test('una pendiente ya enviada también se reenvía; suma a los intentos (no los reinicia) y a reissueCount', async () => {
    const f = await readyFixture();
    const { invitation } = await f.invite({ emailAttempts: 9 });
    await reissue(f, invitation._id, admin);
    const saved = await f.reload(invitation._id);
    assert.equal(saved.emailAttempts, 10);
    assert.equal(saved.reissueCount, 1);
    assert.equal(f.tokensSentTo(invitation.email).length, 1);
    assert.ok(f.rateCalls.some(c => c.action === 'invitation-reissue-id' && c.limit === 3 && c.subject === String(invitation._id)));
  });

  test('el OWNER reenvía las de empleados de sus sucursales; no las de otras ni la del OWNER', async () => {
    const f = await readyFixture();
    const { invitation } = await f.invite();
    assert.equal((await reissue(f, invitation._id, ownerOf(S1, S2))).status, 'PENDING');
    await rejects(reissue(f, invitation._id, ownerOf(S1)), 'FORBIDDEN', ext => assert.deepEqual({ reason: ext.reason, storeId: ext.storeId }, { reason: 'STORE_NOT_ASSIGNED', storeId: S2 }));
    await rejects(reissue(f, invitation._id, ownerOf(OTHER_STORE)), 'FORBIDDEN', ext => assert.equal(ext.reason, 'STORE_NOT_ASSIGNED'));
    const { invitation: ownerInv } = await f.ownerInvite();
    await rejects(reissue(f, ownerInv._id, ownerOf(S1, S2)), 'FORBIDDEN', ext => assert.deepEqual({ reason: ext.reason, permission: ext.permission }, { reason: 'PERMISSION_REQUIRED', permission: PERMISSIONS.STORE_APPLICATIONS_REVIEW }));
    for (const role of ['CUSTOMER', 'STAFF', 'MANAGER']) await rejects(reissue(f, invitation._id, sessionOf(role, hexId())), 'FORBIDDEN');
    await rejects(reissue(f, invitation._id, anonymous), 'UNAUTHENTICATED');
    assert.equal(f.tokensSentTo(invitation.email).length, 1, 'solo el reenvío permitido mandó correo');
  });

  test('aceptada: INVITATION_USED; id inválido, desconocido o revocada: INVITATION_NOT_FOUND', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    await accept(f, token);
    await rejects(reissue(f, invitation._id, admin), 'INVITATION_USED');
    await rejects(reissue(f, 'no-es-id', admin), 'INVITATION_NOT_FOUND');
    await rejects(reissue(f, hexId(), admin), 'INVITATION_NOT_FOUND');
    const { invitation: revoked } = await f.invite({ status: 'REVOKED' });
    await rejects(reissue(f, revoked._id, admin), 'INVITATION_NOT_FOUND');
  });

  test('si el correo falla no es error: emailStatus FAILED, y el token nuevo igual reemplaza al anterior', async () => {
    const f = await readyFixture();
    const { token: old, invitation } = await f.invite();
    f.state.emailDown = true;
    const summary = await reissue(f, invitation._id, admin);
    assert.equal(summary.emailStatus, 'FAILED');
    await rejects(f.Query.storeInvitation(null, { token: old }, anonymous), 'INVITATION_NOT_FOUND');
  });

  test('límite por usuario: RATE_LIMITED sin enviar', async () => {
    const f = await readyFixture();
    const { invitation } = await f.invite();
    f.state.rateLimited.add('invitation-reissue');
    await rejects(reissue(f, invitation._id, admin), 'RATE_LIMITED');
    assert.equal(f.sent.length, 0);
  });

  test('listado: el OWNER de la sucursal o un ADMIN; sin token', async () => {
    const f = await readyFixture();
    const { invitation: a } = await f.invite();
    const { invitation: b } = await f.invite({ storeIds: [S2] });
    await f.invite({ storeIds: [OTHER_STORE] });
    const mine = await f.Query.storeInvitations(null, { storeId: S1 }, ownerOf(S1, S2));
    assert.deepEqual(mine.map(i => i.id), [String(a._id)]);
    assert.deepEqual((await f.Query.storeInvitations(null, { storeId: S2 }, admin)).map(i => i.id), [String(a._id), String(b._id)]);
    assert.ok(mine.every(i => !('tokenHash' in i)));
    await rejects(f.Query.storeInvitations(null, { storeId: OTHER_STORE }, ownerOf(S1)), 'FORBIDDEN', ext => assert.equal(ext.reason, 'STORE_NOT_ASSIGNED'));
    await rejects(f.Query.storeInvitations(null, { storeId: S1 }, anonymous), 'UNAUTHENTICATED');
    assert.deepEqual(await f.Query.storeInvitations(null, { storeId: 'x' }, admin), []);
  });
});

describe('revisión de seguridad', () => {
  const admin = sessionOf('ADMIN', 'ad'.padEnd(24, '0'));
  const MINUTE = 60_000;

  test('OWNER: una sucursal que un ADMIN transfirió a otro dueño no se recupera; la invitación sigue PENDING y no se escribe la contraseña', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.ownerInvite();
    const newOwner = hexId();
    await f.graph.setStoreOwner(newOwner, S2); // assignStoreOwner mientras la invitación esperaba
    await rejects(f.Mutation.acceptStoreInvitation(null, { input: { token, name: 'Gabi', password: 'Segura12345' } }, anonymous), 'INVITATION_STORE_OWNER_CHANGED',
      ext => assert.equal(ext.storeId, S2));
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
    assert.equal(f.User.docs.length, 0, 'se detecta antes de escribir la contraseña');
    assert.deepEqual([...f.owns], [`${newOwner}>${S2}`]);
    assert.deepEqual(eventsOf(f, 'STORE_INVITATION_ACCEPT_FAILED').map(e => e.metadata), [{ code: 'INVITATION_STORE_OWNER_CHANGED' }]);
  });

  test('OWNER: si la transferencia ocurre entre la revisión y Neo4j, la escritura condicionada lo detecta y devuelve el reclamo', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.ownerInvite();
    const newOwner = hexId();
    f.state.beforeApply = () => { f.owns.add(`${newOwner}>${S1}`); };
    await rejects(f.Mutation.acceptStoreInvitation(null, { input: { token, name: 'Gabi', password: 'Segura12345' } }, anonymous), 'INVITATION_STORE_OWNER_CHANGED');
    const saved = await f.reload(invitation._id);
    assert.equal(saved.status, 'PENDING');
    assert.equal(saved.acceptedUserId, undefined);
    assert.ok(f.owns.has(`${newOwner}>${S1}`), 'el dueño nuevo conserva la sucursal');
    assert.equal(f.sessionsOpened.length, 0);
  });

  test('OWNER con cuenta existente: tampoco le quita la sucursal al dueño actual', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.ownerInvite();
    const [user] = await f.User.create([{ name: 'Gabi', email: invitation.email, emailVerified: true, isActive: true, role: 'CUSTOMER', passwordHash: hashPassword('Previa12345') }]);
    const other = hexId();
    await f.graph.setStoreOwner(other, S1);
    await rejects(f.Mutation.acceptStoreInvitationForAccount(null, { token }, sessionOf('CUSTOMER', String(user._id))), 'INVITATION_STORE_OWNER_CHANGED');
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
    assert.ok(f.owns.has(`${other}>${S1}`));
  });

  test('cuenta desactivada y sin verificar: no se reactiva (INVITATION_ACCOUNT_EXISTS) ni cambia su contraseña', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const oldHash = hashPassword('DelIntruso1');
    const [user] = await f.User.create([{ name: 'Otro', email: invitation.email, emailVerified: false, isActive: false, role: 'CUSTOMER', passwordHash: oldHash }]);
    assert.equal((await f.Query.storeInvitation(null, { token }, anonymous)).accountExists, true);
    await rejects(accept(f, token), 'INVITATION_ACCOUNT_EXISTS');
    const after = await f.User.findById(user._id);
    assert.equal(after.isActive, false);
    assert.equal(after.emailVerified, false);
    assert.equal(after.passwordHash, oldHash);
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
  });

  test('sin verificar que se desactiva entre la lectura y la escritura: no se reactiva y el reclamo se devuelve', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const [user] = await f.User.create([{ name: 'Otro', email: invitation.email, emailVerified: false, isActive: true, role: 'CUSTOMER', passwordHash: hashPassword('DelIntruso1') }]);
    const original = f.User.updateOne;
    f.User.updateOne = async (filter, update) => {
      f.User.updateOne = original;
      f.User.docs.find(d => d._id === user._id).isActive = false; // un ADMIN la desactiva en medio
      return original(filter, update);
    };
    await rejects(accept(f, token), 'SERVICE_UNAVAILABLE');
    const after = await f.User.findById(user._id);
    assert.equal(after.isActive, false);
    assert.equal(after.emailVerified, false);
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
  });

  test('reclamo abandonado (el proceso cayó antes de la cuenta): un ADMIN lo reenvía pasados 10 min; antes, o el OWNER, INVITATION_USED', async () => {
    const f = await readyFixture();
    const { token: old, invitation } = await f.invite();
    await f.StoreInvitation.updateOne({ _id: invitation._id }, { $set: { status: 'ACCEPTED', acceptedAt: f.clock(), acceptedUserId: hexId(), completedAt: null } });
    await rejects(accept(f, old), 'INVITATION_USED', () => {}, 'sin cuenta no se puede retomar');
    f.advance(5 * MINUTE);
    await rejects(f.Mutation.reissueStoreInvitation(null, { id: String(invitation._id) }, admin), 'INVITATION_USED');
    f.advance(6 * MINUTE);
    await rejects(f.Mutation.reissueStoreInvitation(null, { id: String(invitation._id) }, sessionOf('OWNER', hexId(), { ownedStoreIds: [S1, S2] })), 'INVITATION_USED');
    const summary = await f.Mutation.reissueStoreInvitation(null, { id: String(invitation._id) }, admin);
    assert.equal(summary.status, 'PENDING');
    assert.equal(summary.acceptedAt, null);
    const [fresh] = f.tokensSentTo(invitation.email);
    await rejects(accept(f, old), 'INVITATION_NOT_FOUND');
    await accept(f, fresh);
    assert.ok((await f.reload(invitation._id)).completedAt);
  });

  test('una aceptación completada no se puede reenviar ni pasados 10 min', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    await accept(f, token);
    f.advance(30 * MINUTE);
    await rejects(f.Mutation.reissueStoreInvitation(null, { id: String(invitation._id) }, admin), 'INVITATION_USED');
  });

  test('retomar revisa otra vez la cuenta: desactivada o sin verificar → INVITATION_NOT_FOUND', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    f.state.failGraphOnce = true;
    await rejects(accept(f, token), 'SERVICE_UNAVAILABLE');
    const user = await f.User.findOne({ email: invitation.email });
    await f.User.updateOne({ _id: user._id }, { $set: { isActive: false } });
    await rejects(accept(f, token), 'INVITATION_NOT_FOUND');
    await f.User.updateOne({ _id: user._id }, { $set: { isActive: true, emailVerified: false } });
    await rejects(accept(f, token), 'INVITATION_NOT_FOUND');
    assert.equal((await f.reload(invitation._id)).completedAt, null);
    assert.equal(f.sessionsOpened.length, 0);
  });

  test('retomar aplica las compuertas de Redis del login y el choque de roles', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    f.state.failGraphOnce = true;
    await rejects(accept(f, token), 'SERVICE_UNAVAILABLE');
    const userId = String((await f.User.findOne({ email: invitation.email }))._id);
    f.state.disabled.add(userId);
    await rejects(accept(f, token), 'INVITATION_NOT_FOUND');
    f.state.disabled.delete(userId);
    f.state.resetPending.add(userId);
    await rejects(accept(f, token), 'SERVICE_UNAVAILABLE', ext => assert.equal(ext.service, 'SESSIONS'));
    f.state.resetPending.delete(userId);
    f.roles.set(userId, 'ADMIN'); // alguien le cambió el rol en medio
    await rejects(accept(f, token), 'INVITATION_ROLE_CONFLICT', ext => assert.equal(ext.currentRole, 'ADMIN'));
    f.roles.set(userId, 'CUSTOMER');
    await accept(f, token);
    assert.ok((await f.reload(invitation._id)).completedAt);
  });

  test('doble envío con la misma contraseña: la segunda respuesta es otra sesión y no revoca la primera', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    await f.User.create([{ name: 'Eva', email: invitation.email, emailVerified: true, isActive: true, role: 'CUSTOMER', passwordHash: hashPassword('Previa12345') }]);
    const user = await f.User.findOne({ email: invitation.email });
    const ctx = sessionOf('CUSTOMER', String(user._id));
    await f.Mutation.acceptStoreInvitationForAccount(null, { token, privacyNotice: PRIVACY }, ctx);
    await f.Mutation.acceptStoreInvitationForAccount(null, { token, privacyNotice: PRIVACY }, ctx);
    assert.equal(f.sessionsOpened.length, 2);
    assert.deepEqual(f.revoked, [String(user._id)], 'solo la llamada que completó revocó');

    const { token: fresh } = await f.invite();
    await accept(f, fresh);
    await accept(f, fresh);
    assert.equal(eventsOf(f, 'STORE_INVITATION_ACCEPTED').length, 2);
    assert.equal(f.revoked.length, 2);
  });

  test('si un reenvío cambió el token entre la lectura y el reclamo: INVITATION_NOT_FOUND (no USED)', async () => {
    const f = await readyFixture();
    const { token, invitation } = await f.invite();
    const original = f.StoreInvitation.updateOne;
    f.StoreInvitation.updateOne = async (filter, update) => {
      f.StoreInvitation.updateOne = original;
      await original({ _id: invitation._id }, { $set: { tokenHash: hashInvitationToken(createInvitationToken()) } }); // el reenvío gana
      return original(filter, update);
    };
    await rejects(accept(f, token), 'INVITATION_NOT_FOUND');
    assert.equal((await f.reload(invitation._id)).status, 'PENDING');
  });

  test('el OWNER solo ve sus sucursales en storeIds (listado y reenvío); el ADMIN todas', async () => {
    const f = await readyFixture();
    const { invitation } = await f.invite({ storeIds: [S1, OTHER_STORE] });
    const owner = sessionOf('OWNER', hexId(), { ownedStoreIds: [S1] });
    const [mine] = await f.Query.storeInvitations(null, { storeId: S1 }, owner);
    assert.deepEqual(mine.storeIds, [S1]);
    const [all] = await f.Query.storeInvitations(null, { storeId: S1 }, admin);
    assert.deepEqual(all.storeIds, [S1, OTHER_STORE]);
    assert.deepEqual((await f.Mutation.reissueStoreInvitation(null, { id: String(invitation._id) }, admin)).storeIds, [S1, OTHER_STORE]);
  });
});
