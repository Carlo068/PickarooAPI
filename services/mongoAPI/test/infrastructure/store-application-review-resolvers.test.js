// Revisión de solicitudes y alta de la tienda (PIC-146) con MongoDB, Neo4j y correo simulados:
// permisos (sin sesión UNAUTHENTICATED, sin permiso FORBIDDEN), cola con búsqueda escapada,
// detalle enmascarado, transiciones, correos al solicitante, URL de documentos (relee la
// solicitud y deja el registro de acceso), aprobación idempotente y reanudable (con y sin
// transacción), cuentas existentes (solo verificadas y activas), aprobaciones simultáneas y
// fallos de correo con su reenvío.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { requirePermission } from '../../src/auth.js';
import { PERMISSIONS, ROLE_CATALOG } from '../../src/domain/access.js';
import { DomainError } from '../../src/domain/errors.js';
import { INVITATION_RESEND_STALE_MS, INVITATION_TTL_MS, hashInvitationToken } from '../../src/domain/store-application-review.js';
import { createStoreApplicationReviewResolvers } from '../../src/infrastructure/store-application-review-resolvers.js';
import { createStoreApplicationProvisioning } from '../../src/infrastructure/store-application-provisioning.js';
import { createStoreInvitationDelivery } from '../../src/infrastructure/store-application-invitations.js';
import { createStoreApplicationDocumentAccess } from '../../src/infrastructure/store-application-document-access.js';
import { buildChangesRequestedEmail, buildInvitationEmail, buildRejectedEmail } from '../../src/infrastructure/store-application-review-email-templates.js';
import { hashPassword, verifyPassword } from '../../src/infrastructure/passwords.js';
import { memoryCollection } from '../support/memory-collection.js';
import { APPLICANT_EMAIL, NOW, uploadedDocuments } from '../support/store-application-fixture.js';

let seq = 0;
const hexId = () => (seq += 1).toString(16).padStart(24, '0');
const ADMIN_ID = 'ad'.padEnd(24, '0');
const FULL_CLABE = '002010077777777771';
const ID_NUMBER = 'IDMEX1234567890';

// Permisos efectivos de un rol según el catálogo (lo que la sesión trae de Neo4j).
const permissionsOf = role => {
  const byName = new Map(ROLE_CATALOG.map(r => [r.name, r]));
  const out = new Set();
  const walk = name => { const r = byName.get(name); r.permissions.forEach(p => out.add(p)); r.inherits.forEach(walk); };
  walk(role);
  return [...out];
};
const sessionOf = (role, id = ADMIN_ID) => ({ currentUser: { id, role, permissions: permissionsOf(role), storeIds: [] }, ip: '203.0.113.9', userAgent: 'tests' });

async function submittedApplication(overrides = {}) {
  return {
    _id: hexId(),
    status: 'SUBMITTED',
    isOpen: true,
    applicantEmail: APPLICANT_EMAIL,
    revision: 7,
    company: { personType: 'MORAL', legalName: 'Frutería Éxito', tradeName: 'Frutas Éxito', rfc: 'EKU9003173C9', taxRegime: '601' },
    legalRepresentative: {
      firstName: 'Gabriela', lastName: 'Hernández', mobilePhone: '5512345678', curp: 'HEGG560427MVZRRL04',
      idDocument: { type: 'INE', numberEncrypted: `v1.k.i.t.${Buffer.from(ID_NUMBER).toString('base64url')}`, numberLast4: '7890' },
    },
    branches: [0, 1].map(i => ({
      name: `Sucursal ${i}`,
      address: { street: 'Madero', exteriorNumber: String(i + 1), neighborhood: 'Centro', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06000', lat: 19.43, lng: -99.13 },
      phone: '5587654321', weeklySchedule: [{ dayOfWeek: 1, open: '08:00', close: '20:00' }],
      pickupEnabled: true, deliveryEnabled: true, deliveryFee: 35,
    })),
    bank: { bankName: 'Banamex', accountHolder: 'FRUTERIA EXITO', clabeEncrypted: `v1.k.i.t.${Buffer.from(FULL_CLABE).toString('base64url')}`, clabeLast4: '7771', bankCode: '002' },
    employees: [
      { name: 'Mario Gerente', email: 'mario@frutas.test', role: 'MANAGER', branchIndexes: [0, 1] },
      { name: 'Rita Reparto', email: 'rita@frutas.test', role: 'DELIVERY', branchIndexes: [1], vehicleType: 'CAR', driverLicenseNumber: 'LIC-1' },
    ],
    documents: await uploadedDocuments('MORAL', 2),
    documentAccessLog: [],
    statusHistory: [{ status: 'DRAFT', at: NOW, actorId: null, reason: null }, { status: 'SUBMITTED', at: NOW, actorId: null, reason: null }],
    submittedAt: NOW, createdAt: NOW, updatedAt: NOW,
    ...overrides,
  };
}

function fixture({ transactions = false } = {}) {
  let now = new Date(NOW);
  const clock = () => new Date(now);
  const StoreApplication = memoryCollection({ clock });
  const Store = memoryCollection({ clock, unique: [['applicationId', 'branchIndex']] });
  const User = memoryCollection({ clock, unique: [['email']], newId: hexId });
  const StoreInvitation = memoryCollection({ clock, unique: [['applicationId', 'email'], ['tokenHash']], newId: hexId });
  const collections = [StoreApplication, Store, User, StoreInvitation];
  const sent = [];
  const events = [];
  const graphCalls = [];
  const transactionsRun = [];
  const state = { emailDown: false, graphDown: false };

  const graph = {
    assertReady() { if (state.graphDown) throw new DomainError('Neo4j caído.', 'SERVICE_UNAVAILABLE', { service: 'RBAC' }); },
    syncStores: async stores => { graphCalls.push(['syncStores', ...stores.map(s => String(s._id))]); },
    ensureUser: async (user, role) => { graphCalls.push(['ensureUser', String(user.id), role]); },
    setStoreOwner: async (userId, storeId) => { graphCalls.push(['setStoreOwner', String(userId), String(storeId)]); },
    assignStore: async (userId, storeId) => { graphCalls.push(['assignStore', String(userId), String(storeId)]); },
  };
  // Con `transactions`, una transacción falsa: si `work` falla, todo vuelve a como estaba.
  async function withTransaction(work) {
    if (!transactions) return work(null);
    const saved = collections.map(c => c.snapshot());
    transactionsRun.push('tx');
    try {
      return await work('session');
    } catch (error) {
      collections.forEach((c, i) => c.restore(saved[i]));
      throw error;
    }
  }
  const sendEmail = async mail => {
    if (state.emailDown) throw new DomainError('Sin correo.', 'EMAIL_DELIVERY_UNAVAILABLE');
    sent.push(mail);
  };
  const emitEvent = (event, ctx) => events.push({ event, ctx });
  const storage = { signedDeliveryUrl: (slot, expiresAt) => `https://res.cloudinary.test/authenticated/${slot.publicId}?e=${expiresAt.getTime()}` };
  const invitations = createStoreInvitationDelivery({ StoreInvitation, sendEmail, buildEmail: buildInvitationEmail, clock });
  const { Query, Mutation } = createStoreApplicationReviewResolvers({
    StoreApplication, User,
    authorize: ctx => requirePermission(ctx, PERMISSIONS.STORE_APPLICATIONS_REVIEW),
    documentAccess: createStoreApplicationDocumentAccess({ StoreApplication, storage, emitEvent, clock }),
    provisioning: createStoreApplicationProvisioning({
      StoreApplication, Store, User, StoreInvitation, graph, withTransaction, invitations, emitEvent, newId: hexId, clock,
    }),
    sendEmail,
    emails: { changesRequested: buildChangesRequestedEmail, rejected: buildRejectedEmail },
    emitEvent,
    clock,
  });
  const admin = sessionOf('ADMIN');

  async function seed(overrides) {
    const [app] = await StoreApplication.create([await submittedApplication(overrides)]);
    return app;
  }
  async function inReview(overrides) {
    const app = await seed(overrides);
    await Mutation.startStoreApplicationReview(null, { id: app._id }, admin);
    return app._id;
  }
  const eventTypes = () => events.map(e => e.event.type);
  const tokensSentTo = email => sent.filter(m => m.to === email).map(m => /\/invitacion\/([A-Za-z0-9_-]{43})/.exec(m.text)?.[1]);

  return {
    Query, Mutation, StoreApplication, Store, User, StoreInvitation, sent, events, graphCalls, state, transactionsRun, invitations, admin,
    seed, inReview, eventTypes, tokensSentTo, clock,
    advance: ms => { now = new Date(now.getTime() + ms); },
    ready: async () => { await User.create([{ _id: ADMIN_ID, name: 'Ana Admin', email: 'ana@pickaroo.test', role: 'ADMIN' }]); },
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

describe('permisos', () => {
  const operations = f => ({
    storeApplications: ctx => f.Query.storeApplications(null, {}, ctx),
    storeApplication: ctx => f.Query.storeApplication(null, { id: 'a'.repeat(24) }, ctx),
    pendingStoreApplicationsCount: ctx => f.Query.pendingStoreApplicationsCount(null, {}, ctx),
    storeApplicationDocumentUrl: ctx => f.Query.storeApplicationDocumentUrl(null, { id: 'a'.repeat(24), kind: 'ID_FRONT' }, ctx),
    startStoreApplicationReview: ctx => f.Mutation.startStoreApplicationReview(null, { id: 'a'.repeat(24) }, ctx),
    requestStoreApplicationChanges: ctx => f.Mutation.requestStoreApplicationChanges(null, { id: 'a'.repeat(24), reasons: [{ section: 'OTHER', message: 'x' }] }, ctx),
    rejectStoreApplication: ctx => f.Mutation.rejectStoreApplication(null, { id: 'a'.repeat(24), reason: 'x' }, ctx),
    approveStoreApplication: ctx => f.Mutation.approveStoreApplication(null, { id: 'a'.repeat(24) }, ctx),
  });

  test('sin sesión: UNAUTHENTICATED en todas', async () => {
    const f = await readyFixture();
    for (const [name, run] of Object.entries(operations(f))) {
      await rejects(run({ currentUser: null }), 'UNAUTHENTICATED').catch(e => assert.fail(`${name}: ${e.message}`));
    }
  });

  test('sin store_applications:review (todos los roles menos ADMIN): FORBIDDEN PERMISSION_REQUIRED, sin tocar nada', async () => {
    const f = await readyFixture();
    const app = await f.seed();
    for (const role of ['CUSTOMER', 'STAFF', 'DELIVERY', 'MANAGER', 'OWNER']) {
      for (const [name, run] of Object.entries(operations(f))) {
        await rejects(run(sessionOf(role, 'f'.repeat(24))), 'FORBIDDEN', ext => {
          assert.equal(ext.reason, 'PERMISSION_REQUIRED', name);
          assert.equal(ext.permission, 'store_applications:review', name);
        });
      }
    }
    assert.equal((await f.StoreApplication.findById(app._id)).status, 'SUBMITTED');
    assert.equal(f.sent.length, 0);
    assert.equal(f.events.length, 0);
  });
});

describe('cola y detalle', () => {
  test('cola: sin estado excluye los borradores; total, orden de envío y límite de 100', async () => {
    const f = await readyFixture();
    await f.seed({ status: 'DRAFT', applicantEmail: 'draft@x.test', submittedAt: null });
    const later = await f.seed({ applicantEmail: 'later@x.test', submittedAt: new Date(NOW.getTime() + 1000) });
    const first = await f.seed({ applicantEmail: 'first@x.test', submittedAt: new Date(NOW.getTime() - 1000) });
    const page = await f.Query.storeApplications(null, { limit: 1000 }, f.admin);
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map(i => i.id), [first._id, later._id]);
    const one = await f.Query.storeApplications(null, { limit: 1, offset: 1 }, f.admin);
    assert.deepEqual(one.items.map(i => i.id), [later._id]);
    assert.equal(one.total, 2);
    assert.equal((await f.Query.storeApplications(null, { status: 'DRAFT' }, f.admin)).total, 1);
  });

  test('búsqueda: nombre comercial, razón social, RFC o correo, sin distinguir mayúsculas; los metacaracteres no son comodines', async () => {
    const f = await readyFixture();
    const a = await f.seed({ applicantEmail: 'uno@x.test' });
    const b = await f.seed({ applicantEmail: 'dos@x.test', company: { tradeName: 'Pan (y más)', legalName: 'Panadería SA', rfc: 'PAN010101AB1' } });
    const ids = async search => (await f.Query.storeApplications(null, { search }, f.admin)).items.map(i => i.id);
    assert.deepEqual(await ids('frutas éx'), [a._id]);
    assert.deepEqual(await ids('panadería'), [b._id]);
    assert.deepEqual(await ids('eku9003'), [a._id]);
    assert.deepEqual(await ids('DOS@X'), [b._id]);
    assert.deepEqual(await ids('(y más)'), [b._id]);
    assert.deepEqual(await ids('.*'), [], '.* es texto, no "todo"');
    assert.deepEqual(await ids('uno@x.test|dos'), []);
  });

  test('detalle: CLABE e identificación enmascaradas con el banco resuelto; nada cifrado ni completo sale', async () => {
    const f = await readyFixture();
    const app = await f.seed();
    const view = await f.Query.storeApplication(null, { id: app._id }, f.admin);
    assert.equal(view.bank.clabeMasked, '**************7771');
    assert.deepEqual(view.bank.resolvedBank, { code: '002', name: 'BANAMEX' });
    assert.equal(view.legalRepresentative.idDocument.numberMasked, '****7890');
    assert.equal(view.documents.length, 10); // 6 de la empresa + 2 por sucursal
    const json = JSON.stringify(view);
    for (const secret of [FULL_CLABE, ID_NUMBER, 'clabeEncrypted', 'numberEncrypted', 'publicId', 'pickaroo/private', 'v1.k.i.t']) {
      assert.ok(!json.includes(secret), secret);
    }
  });

  test('detalle: historial con nombres, revisor y avisos de cuentas existentes; id inválido o inexistente: APPLICATION_NOT_FOUND', async () => {
    const f = await readyFixture();
    await f.User.create([{ name: 'Gaby', email: APPLICANT_EMAIL, role: 'CUSTOMER' }]);
    const id = await f.inReview();
    const view = await f.Query.storeApplication(null, { id }, f.admin);
    assert.deepEqual(view.reviewer, { id: ADMIN_ID, name: 'Ana Admin' });
    assert.deepEqual(view.statusHistory.map(e => [e.status, e.actorName]), [['DRAFT', null], ['SUBMITTED', null], ['IN_REVIEW', 'Ana Admin']]);
    assert.deepEqual(view.warnings, [{ code: 'APPLICANT_HAS_ACCOUNT', field: 'legalRepresentative.email' }]);
    await rejects(f.Query.storeApplication(null, { id: 'b'.repeat(24) }, f.admin), 'APPLICATION_NOT_FOUND', ext => assert.equal(ext.id, 'b'.repeat(24)));
    await rejects(f.Query.storeApplication(null, { id: 'no-es-id' }, f.admin), 'APPLICATION_NOT_FOUND');
  });

  test('pendingStoreApplicationsCount: SUBMITTED e IN_REVIEW', async () => {
    const f = await readyFixture();
    await f.seed({ applicantEmail: '1@x.test' });
    await f.inReview({ applicantEmail: '2@x.test' });
    for (const status of ['DRAFT', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED']) await f.seed({ applicantEmail: `${status}@x.test`, status });
    assert.equal(await f.Query.pendingStoreApplicationsCount(null, {}, f.admin), 2);
  });
});

describe('documentos', () => {
  test('relee la solicitud, deja el registro de acceso y el evento, y devuelve la URL firmada de 5 minutos', async () => {
    const f = await readyFixture();
    const app = await f.seed();
    // El documento se reemplazó después de la lectura del revisor: la URL es la del actual.
    const docs = app.documents.map(d => (d.kind === 'ID_FRONT' ? { ...d, publicId: 'pickaroo/private/store-applications/nuevo.pdf' } : d));
    await f.StoreApplication.updateOne({ _id: app._id }, { $set: { documents: docs } });
    const result = await f.Query.storeApplicationDocumentUrl(null, { id: app._id, kind: 'ID_FRONT' }, f.admin);
    assert.match(result.url, /nuevo\.pdf/);
    assert.equal(result.expiresAt.getTime() - NOW.getTime(), 5 * 60_000);
    assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'url']);
    const stored = await f.StoreApplication.findById(app._id);
    assert.deepEqual(stored.documentAccessLog.map(r => [r.actorId, r.kind, r.branchIndex]), [[ADMIN_ID, 'ID_FRONT', null]]);
    const [{ event }] = f.events;
    assert.equal(event.type, 'STORE_APPLICATION_DOCUMENT_ACCESSED');
    assert.ok(!JSON.stringify(event).includes('nuevo.pdf'), 'ni la URL ni el public_id van a la bitácora');
  });

  test('por sucursal con branchIndex; sin documento: DOCUMENT_NOT_UPLOADED', async () => {
    const f = await readyFixture();
    const app = await f.seed();
    const permit = await f.Query.storeApplicationDocumentUrl(null, { id: app._id, kind: 'SANITARY_PERMIT', branchIndex: 1 }, f.admin);
    assert.ok(permit.url);
    await rejects(f.Query.storeApplicationDocumentUrl(null, { id: app._id, kind: 'BRANCH_ADDRESS_PROOF', branchIndex: 5 }, f.admin), 'DOCUMENT_NOT_UPLOADED');
  });
});

describe('transiciones', () => {
  test('startStoreApplicationReview: SUBMITTED → IN_REVIEW con revisor, historial y evento; dos veces: APPLICATION_INVALID_TRANSITION', async () => {
    const f = await readyFixture();
    const app = await f.seed();
    const view = await f.Mutation.startStoreApplicationReview(null, { id: app._id }, f.admin);
    assert.equal(view.status, 'IN_REVIEW');
    const stored = await f.StoreApplication.findById(app._id);
    assert.equal(stored.reviewerId, ADMIN_ID);
    assert.equal(stored.revision, 8);
    assert.deepEqual(stored.statusHistory.at(-1).actorId, ADMIN_ID);
    assert.deepEqual(f.eventTypes(), ['STORE_APPLICATION_REVIEW_STARTED']);
    assert.deepEqual(f.events[0].event.metadata, { applicationId: app._id });
    await rejects(f.Mutation.startStoreApplicationReview(null, { id: app._id }, f.admin), 'APPLICATION_INVALID_TRANSITION', ext => {
      assert.deepEqual([ext.from, ext.to], ['IN_REVIEW', 'IN_REVIEW']);
    });
  });

  test('decidir exige IN_REVIEW: aprobar, rechazar o pedir cambios sobre SUBMITTED es APPLICATION_INVALID_TRANSITION', async () => {
    const f = await readyFixture();
    const app = await f.seed();
    await rejects(f.Mutation.approveStoreApplication(null, { id: app._id }, f.admin), 'APPLICATION_INVALID_TRANSITION', ext => assert.deepEqual([ext.from, ext.to], ['SUBMITTED', 'APPROVED']));
    await rejects(f.Mutation.rejectStoreApplication(null, { id: app._id, reason: 'No' }, f.admin), 'APPLICATION_INVALID_TRANSITION');
    await rejects(f.Mutation.requestStoreApplicationChanges(null, { id: app._id, reasons: [{ section: 'OTHER', message: 'x' }] }, f.admin), 'APPLICATION_INVALID_TRANSITION');
    assert.equal(f.Store.docs.length, 0);
    assert.equal(f.sent.length, 0);
  });

  test('requestStoreApplicationChanges: motivos obligatorios; CHANGES_REQUESTED con los motivos en el historial y correo al solicitante', async () => {
    const f = await readyFixture();
    const id = await f.inReview();
    await rejects(f.Mutation.requestStoreApplicationChanges(null, { id, reasons: [] }, f.admin), 'VALIDATION_ERROR');
    const reasons = [{ section: 'BANK', field: 'bank.clabe', message: 'La carátula no muestra la CLABE <b>completa</b>' }];
    const view = await f.Mutation.requestStoreApplicationChanges(null, { id, reasons }, f.admin);
    assert.equal(view.status, 'CHANGES_REQUESTED');
    assert.deepEqual(view.statusHistory.at(-1).reasons, [{ section: 'BANK', field: 'bank.clabe', message: 'La carátula no muestra la CLABE <b>completa</b>' }]);
    const stored = await f.StoreApplication.findById(id);
    assert.equal(stored.isOpen, true, 'sigue abierta: el solicitante la corrige');
    const [mail] = f.sent;
    assert.equal(mail.to, APPLICANT_EMAIL);
    assert.match(mail.text, /La carátula no muestra la CLABE <b>completa<\/b>/);
    assert.match(mail.html, /&lt;b&gt;completa&lt;\/b&gt;/);
    assert.match(mail.text, /\/registrar-tienda\/estado/);
    assert.deepEqual(f.eventTypes(), ['STORE_APPLICATION_REVIEW_STARTED', 'STORE_APPLICATION_CHANGES_REQUESTED']);
    assert.ok(!JSON.stringify(f.events).includes('carátula'), 'los motivos no van a la bitácora');
  });

  test('rejectStoreApplication: REJECTED y cerrada, con el motivo y correo; sin motivo: VALIDATION_ERROR', async () => {
    const f = await readyFixture();
    const id = await f.inReview();
    await rejects(f.Mutation.rejectStoreApplication(null, { id, reason: '  ' }, f.admin), 'VALIDATION_ERROR');
    const view = await f.Mutation.rejectStoreApplication(null, { id, reason: 'RFC de otra empresa' }, f.admin);
    assert.equal(view.status, 'REJECTED');
    assert.equal(view.statusHistory.at(-1).reason, 'RFC de otra empresa');
    assert.equal((await f.StoreApplication.findById(id)).isOpen, false);
    assert.match(f.sent[0].text, /RFC de otra empresa/);
    assert.equal(f.eventTypes().at(-1), 'STORE_APPLICATION_REJECTED');
    await rejects(f.Mutation.approveStoreApplication(null, { id }, f.admin), 'APPLICATION_INVALID_TRANSITION');
  });

  test('si el correo al solicitante falla, el cambio queda hecho', async () => {
    const f = await readyFixture();
    const id = await f.inReview();
    f.state.emailDown = true;
    const view = await f.Mutation.rejectStoreApplication(null, { id, reason: 'No' }, f.admin);
    assert.equal(view.status, 'REJECTED');
  });

  test('una escritura concurrente gana: se relee y se valida contra el estado nuevo', async () => {
    const f = await readyFixture();
    const app = await f.seed();
    const original = f.StoreApplication.updateOne.bind(f.StoreApplication);
    let raced = false;
    f.StoreApplication.updateOne = async (filter, update) => {
      if (!raced && filter.revision != null) {
        raced = true;
        await original({ _id: app._id }, { $set: { status: 'IN_REVIEW' }, $inc: { revision: 1 } }); // otro revisor la tomó
      }
      return original(filter, update);
    };
    await rejects(f.Mutation.startStoreApplicationReview(null, { id: app._id }, f.admin), 'APPLICATION_INVALID_TRANSITION');
  });
});

describe('aprobación y alta de la tienda', () => {
  async function approveFresh(f, overrides) {
    const id = await f.inReview(overrides);
    return { id, result: await f.Mutation.approveStoreApplication(null, { id }, f.admin) };
  }

  test('crea sucursales inactivas, el OWNER sin contraseña, su rol en Neo4j e invitaciones con correo', async () => {
    const f = await readyFixture();
    const { id, result } = await approveFresh(f);
    assert.equal(result.provisioningComplete, true);
    assert.deepEqual(result.notices, []);
    assert.equal(result.application.status, 'APPROVED');
    assert.equal(result.application.approval.complete, true);

    const stored = await f.StoreApplication.findById(id);
    assert.equal(stored.isOpen, false);
    assert.equal(stored.statusHistory.at(-1).status, 'APPROVED');
    assert.equal(stored.statusHistory.at(-1).actorId, ADMIN_ID);

    assert.equal(f.Store.docs.length, 2);
    assert.deepEqual(result.storeIds, stored.approval.storeIds.map(String));
    for (const [i, store] of f.Store.docs.entries()) {
      assert.equal(store.isActive, false);
      assert.equal(store.applicationId, id);
      assert.equal(store.branchIndex, i);
      assert.equal(store.name, `Frutas Éxito - Sucursal ${i}`);
      assert.ok(!JSON.stringify(store).includes('7771') && !JSON.stringify(store).includes('EKU9003173C9'), 'ni CLABE ni RFC en la sucursal');
    }

    const owner = f.User.docs.find(u => u.email === APPLICANT_EMAIL);
    assert.equal(String(owner._id), result.ownerUserId);
    assert.equal(owner.role, 'OWNER');
    assert.equal(owner.emailVerified, true);
    assert.equal(owner.passwordHash, undefined, 'sin contraseña: la elige con la invitación');
    assert.equal(owner.name, 'Gabriela Hernández');

    const [s0, s1] = result.storeIds;
    assert.deepEqual(f.graphCalls, [
      ['syncStores', s0, s1],
      ['ensureUser', result.ownerUserId, 'OWNER'],
      ['setStoreOwner', result.ownerUserId, s0], ['assignStore', result.ownerUserId, s0],
      ['setStoreOwner', result.ownerUserId, s1], ['assignStore', result.ownerUserId, s1],
    ]);

    assert.deepEqual(f.StoreInvitation.docs.map(i => [i.kind, i.email, i.role, i.storeIds, i.status, i.emailStatus, i.emailAttempts]), [
      ['OWNER', APPLICANT_EMAIL, 'OWNER', [s0, s1], 'PENDING', 'SENT', 1],
      ['EMPLOYEE', 'mario@frutas.test', 'MANAGER', [s0, s1], 'PENDING', 'SENT', 1],
      ['EMPLOYEE', 'rita@frutas.test', 'DELIVERY', [s1], 'PENDING', 'SENT', 1],
    ]);
    // Cada correo lleva /invitacion/<token>; solo su SHA-256 queda guardado; vence en 7 días.
    for (const invitation of f.StoreInvitation.docs) {
      const [token] = f.tokensSentTo(invitation.email);
      assert.ok(token, invitation.email);
      assert.equal(invitation.tokenHash, hashInvitationToken(token));
      assert.ok(!JSON.stringify(invitation).includes(token));
      assert.equal(invitation.expiresAt.getTime() - NOW.getTime(), INVITATION_TTL_MS);
    }
    assert.equal(f.sent.find(m => m.to === APPLICANT_EMAIL).subject, '¡Tu tienda fue aprobada en Pickaroo!');

    assert.deepEqual(f.eventTypes(), ['STORE_APPLICATION_REVIEW_STARTED', 'STORE_APPLICATION_APPROVED', 'STORE_PROVISIONED']);
    const provisioned = f.events.at(-1).event;
    assert.deepEqual(provisioned.metadata, { applicationId: id, storeIds: [s0, s1], ownerUserId: result.ownerUserId });
    assert.ok(!JSON.stringify(f.events).includes(APPLICANT_EMAIL), 'solo ids en la bitácora');
  });

  test('aprobar dos veces no duplica nada: devuelve el mismo resultado', async () => {
    const f = await readyFixture();
    const { id, result } = await approveFresh(f);
    const again = await f.Mutation.approveStoreApplication(null, { id }, f.admin);
    assert.deepEqual(again.storeIds, result.storeIds);
    assert.equal(again.ownerUserId, result.ownerUserId);
    assert.equal(f.Store.docs.length, 2);
    assert.equal(f.User.docs.length, 2); // admin + OWNER
    assert.equal(f.StoreInvitation.docs.length, 3);
    assert.equal(f.sent.length, 3, 'los correos ya enviados no se repiten');
    assert.equal(f.eventTypes().filter(t => t === 'STORE_PROVISIONED').length, 1);
    assert.equal(f.eventTypes().filter(t => t === 'STORE_APPLICATION_APPROVED').length, 1);
  });

  test('sin transacción: si MongoDB falla a mitad, queda APPROVED con el avance y el reintento lo completa sin duplicar', async () => {
    const f = await readyFixture();
    const id = await f.inReview();
    f.StoreInvitation.failNext('create');
    await assert.rejects(f.Mutation.approveStoreApplication(null, { id }, f.admin));
    const half = await f.StoreApplication.findById(id);
    assert.equal(half.status, 'APPROVED');
    assert.equal(half.approval.mongoCompletedAt, null);
    assert.equal(f.Store.docs.length, 2, 'las sucursales ya estaban');
    const view = await f.Query.storeApplication(null, { id }, f.admin);
    assert.equal(view.approval.complete, false);

    const result = await f.Mutation.approveStoreApplication(null, { id }, f.admin);
    assert.equal(result.provisioningComplete, true);
    assert.deepEqual(result.storeIds, half.approval.storeIds.map(String), 'los ids fijados en el reclamo');
    assert.equal(f.Store.docs.length, 2);
    assert.equal(f.User.docs.filter(u => u.email === APPLICANT_EMAIL).length, 1);
    assert.equal(f.StoreInvitation.docs.length, 3);
    assert.equal(f.eventTypes().filter(t => t === 'STORE_APPLICATION_APPROVED').length, 1);
  });

  test('si Neo4j no responde: SERVICE_UNAVAILABLE (RBAC), queda APPROVED incompleta y el reintento la completa', async () => {
    const f = await readyFixture();
    const id = await f.inReview();
    f.state.graphDown = true;
    await rejects(f.Mutation.approveStoreApplication(null, { id }, f.admin), 'SERVICE_UNAVAILABLE', ext => assert.equal(ext.service, 'RBAC'));
    const half = await f.StoreApplication.findById(id);
    assert.equal(half.status, 'APPROVED');
    assert.ok(half.approval.mongoCompletedAt);
    assert.equal(half.approval.graphSyncedAt, null);
    assert.equal(f.sent.length, 0, 'las invitaciones salen al completar');
    f.state.graphDown = false;
    const result = await f.Mutation.approveStoreApplication(null, { id }, f.admin);
    assert.equal(result.application.approval.complete, true);
    assert.equal(f.Store.docs.length, 2);
    assert.equal(f.StoreInvitation.docs.length, 3);
    assert.equal(f.sent.length, 3);
    assert.equal(f.eventTypes().filter(t => t === 'STORE_PROVISIONED').length, 1);
  });

  test('con transacción: un fallo en MongoDB deshace también el reclamo (sigue IN_REVIEW, nada creado)', async () => {
    const f = await readyFixture({ transactions: true });
    const id = await f.inReview();
    f.StoreInvitation.failNext('create');
    await assert.rejects(f.Mutation.approveStoreApplication(null, { id }, f.admin));
    const stored = await f.StoreApplication.findById(id);
    assert.equal(stored.status, 'IN_REVIEW');
    assert.equal(stored.approval, undefined);
    assert.equal(f.Store.docs.length, 0);
    assert.equal(f.User.docs.length, 1);
    assert.ok(!f.eventTypes().includes('STORE_APPLICATION_APPROVED'));
    const result = await f.Mutation.approveStoreApplication(null, { id }, f.admin);
    assert.equal(result.provisioningComplete, true);
    assert.equal(f.Store.docs.length, 2);
    assert.ok(f.transactionsRun.length >= 2);
  });

  test('cuentas existentes: no se duplican ni se les cambia el rol; la invitación lo hará al aceptarse (notices)', async () => {
    const f = await readyFixture();
    const [gaby] = await f.User.create([{ name: 'Gaby', email: APPLICANT_EMAIL, role: 'CUSTOMER' }]);
    const [rita] = await f.User.create([{ name: 'Rita', email: 'rita@frutas.test', role: 'CUSTOMER' }]);
    const { result } = await approveFresh(f);
    assert.equal(result.ownerUserId, gaby._id);
    assert.deepEqual(result.notices, [
      { code: 'OWNER_EXISTING_ACCOUNT', email: APPLICANT_EMAIL, role: 'OWNER' },
      { code: 'EMPLOYEE_EXISTING_ACCOUNT', email: 'rita@frutas.test', role: 'DELIVERY' },
    ]);
    assert.equal(f.User.docs.length, 3, 'admin, Gaby y Rita: ninguna cuenta nueva');
    assert.equal((await f.User.findById(gaby._id)).role, 'CUSTOMER', 'el rol cambia al aceptar (PIC-149)');
    assert.deepEqual(f.graphCalls.map(c => c[0]), ['syncStores'], 'sin OWNS ni rol OWNER todavía');
    const ownerInvitation = f.StoreInvitation.docs.find(i => i.kind === 'OWNER');
    assert.deepEqual([ownerInvitation.existingAccount, ownerInvitation.userId], [true, gaby._id]);
    const ritaInvitation = f.StoreInvitation.docs.find(i => i.email === 'rita@frutas.test');
    assert.deepEqual([ritaInvitation.existingAccount, ritaInvitation.userId], [true, rita._id]);
    assert.match(f.sent.find(m => m.to === APPLICANT_EMAIL).text, /sumar a tu cuenta actual/);
  });

  // registerCustomer de un atacante con el correo de la víctima y su propia contraseña, sin verificar.
  const unverifiedAccount = async (f, email) => (await f.User.create([{
    name: 'Atacante', email, role: 'CUSTOMER', emailVerified: false, isActive: true, passwordHash: hashPassword('contraseña-del-atacante'),
    emailVerificationTokenHash: 'a'.repeat(64), emailVerificationExpiresAt: new Date(NOW.getTime() + 60_000),
  }]))[0];
  const oldPasswordWorks = user => verifyPassword('contraseña-del-atacante', user?.passwordHash);

  for (const transactions of [false, true]) {
    test(`cuenta sin verificar con el correo del OWNER: se borra y se crea la cuenta nueva (${transactions ? 'con' : 'sin'} transacción)`, async () => {
      const f = await readyFixture({ transactions });
      const stale = await unverifiedAccount(f, APPLICANT_EMAIL);
      const { result } = await approveFresh(f);
      assert.notEqual(result.ownerUserId, String(stale._id), 'no se liga a la cuenta del atacante');
      assert.equal(await f.User.findById(stale._id), null);
      const owners = f.User.docs.filter(u => u.email === APPLICANT_EMAIL);
      assert.equal(owners.length, 1);
      assert.equal(String(owners[0]._id), result.ownerUserId);
      assert.deepEqual([owners[0].role, owners[0].emailVerified, owners[0].emailVerificationTokenHash], ['OWNER', true, undefined]);
      assert.equal(oldPasswordWorks(owners[0]), false, 'la contraseña del atacante ya no autentica');
      assert.deepEqual(result.notices, []);
      assert.equal(result.application.approval.ownerExistingAccount, false);
      const invitation = f.StoreInvitation.docs.find(i => i.kind === 'OWNER');
      assert.deepEqual([invitation.existingAccount, String(invitation.userId)], [false, result.ownerUserId]);
      assert.ok(f.graphCalls.some(c => c[0] === 'ensureUser' && c[1] === result.ownerUserId), 'rol OWNER en Neo4j para la cuenta nueva');
    });
  }

  test('cuenta sin verificar con el correo de un empleado: se borra y la invitación no se liga a ella', async () => {
    const f = await readyFixture();
    const stale = await unverifiedAccount(f, 'rita@frutas.test');
    const { result } = await approveFresh(f);
    assert.equal(await f.User.findById(stale._id), null);
    assert.equal(f.User.docs.some(u => u.email === 'rita@frutas.test'), false, 'la cuenta se crea al aceptar (PIC-149)');
    const invitation = f.StoreInvitation.docs.find(i => i.email === 'rita@frutas.test');
    assert.deepEqual([invitation.existingAccount, invitation.userId], [false, null]);
    assert.deepEqual(result.notices, []);
  });

  test('cuenta verificada pero desactivada: EMAIL_ALREADY_REGISTERED antes del reclamo, nada creado', async () => {
    const f = await readyFixture();
    await f.User.create([{ name: 'Rita', email: 'rita@frutas.test', role: 'CUSTOMER', emailVerified: true, isActive: false }]);
    const id = await f.inReview();
    await rejects(f.Mutation.approveStoreApplication(null, { id }, f.admin), 'EMAIL_ALREADY_REGISTERED', ext => assert.equal(ext.field, 'employees[1].email'));
    assert.equal((await f.StoreApplication.findById(id)).status, 'IN_REVIEW');
    assert.equal(f.Store.docs.length, 0);
    assert.equal(f.StoreInvitation.docs.length, 0);
  });

  test('sin transacción: dos aprobaciones simultáneas crean un solo OWNER, sin marcarlo como cuenta existente', async () => {
    const f = await readyFixture();
    const id = await f.inReview();
    // Las dos llegan a crear el OWNER sin verlo (ninguna lo encontró): una gana y la otra recibe E11000.
    const original = f.User.create.bind(f.User);
    let release;
    const bothArrived = new Promise(resolve => { release = resolve; });
    let ownerCreates = 0;
    f.User.create = async (docs, opts) => {
      if (docs[0]?.email === APPLICANT_EMAIL) {
        ownerCreates += 1;
        if (ownerCreates === 2) release();
        await Promise.race([bothArrived, new Promise(resolve => { setTimeout(resolve, 500); })]);
      }
      return original(docs, opts);
    };
    const [a, b] = await Promise.all([
      f.Mutation.approveStoreApplication(null, { id }, f.admin),
      f.Mutation.approveStoreApplication(null, { id }, f.admin),
    ]);
    assert.equal(ownerCreates, 2, 'las dos intentaron crear el OWNER');
    assert.equal(f.Store.docs.length, 2, 'una sucursal por sucursal de la solicitud');
    const owners = f.User.docs.filter(u => u.email === APPLICANT_EMAIL);
    assert.equal(owners.length, 1);
    const ownerId = String(owners[0]._id);
    for (const r of [a, b]) {
      assert.equal(r.ownerUserId, ownerId);
      assert.deepEqual(r.notices, []);
      assert.equal(r.application.approval.ownerExistingAccount, false);
    }
    const stored = await f.StoreApplication.findById(id);
    assert.equal(stored.approval.ownerExistingAccount, false);
    assert.equal(String(stored.approval.ownerUserId), ownerId);
    assert.equal(f.StoreInvitation.docs.length, 3);
    const invitation = f.StoreInvitation.docs.find(i => i.kind === 'OWNER');
    assert.deepEqual([invitation.existingAccount, String(invitation.userId)], [false, ownerId]);
    const [s0, s1] = stored.approval.storeIds.map(String);
    const has = call => f.graphCalls.some(c => JSON.stringify(c) === JSON.stringify(call));
    assert.ok(has(['ensureUser', ownerId, 'OWNER']));
    for (const s of [s0, s1]) {
      assert.ok(has(['setStoreOwner', ownerId, s]), `OWNS ${s}`);
      assert.ok(has(['assignStore', ownerId, s]), `WORKS_AT ${s}`);
    }
    assert.equal(f.eventTypes().filter(t => t === 'STORE_PROVISIONED').length, 1);
  });

  test('sin transacción: si alguien se registra con el correo en medio, se usa esa cuenta', async () => {
    const f = await readyFixture();
    const id = await f.inReview();
    const original = f.User.create.bind(f.User);
    let raced = false;
    f.User.create = async docs => {
      if (!raced && docs[0]?.email === APPLICANT_EMAIL) { raced = true; await original([{ name: 'Otra', email: APPLICANT_EMAIL, role: 'CUSTOMER' }]); }
      return original(docs);
    };
    const result = await f.Mutation.approveStoreApplication(null, { id }, f.admin);
    const existing = f.User.docs.find(u => u.email === APPLICANT_EMAIL);
    assert.equal(result.ownerUserId, String(existing._id));
    assert.equal(existing.role, 'CUSTOMER');
    assert.deepEqual(result.notices.map(n => n.code), ['OWNER_EXISTING_ACCOUNT']);
    assert.equal(result.application.approval.ownerExistingAccount, true);
  });

  test('si el correo falla, la aprobación queda hecha y se anota; npm run resend:store-invitations lo reintenta con un token nuevo', async () => {
    const f = await readyFixture();
    f.state.emailDown = true;
    const { result } = await approveFresh(f);
    assert.equal(result.application.status, 'APPROVED');
    assert.equal(result.provisioningComplete, true);
    assert.deepEqual(result.notices.map(n => [n.code, n.email]), [
      ['EMAIL_DELIVERY_FAILED', APPLICANT_EMAIL], ['EMAIL_DELIVERY_FAILED', 'mario@frutas.test'], ['EMAIL_DELIVERY_FAILED', 'rita@frutas.test'],
    ]);
    for (const inv of f.StoreInvitation.docs) {
      assert.equal(inv.emailStatus, 'FAILED');
      assert.equal(inv.emailError, 'EMAIL_DELIVERY_UNAVAILABLE');
      assert.equal(inv.emailAttempts, 1);
    }
    const failedHashes = f.StoreInvitation.docs.map(i => i.tokenHash);

    f.state.emailDown = false;
    const summary = await f.invitations.resendPendingInvitations();
    assert.deepEqual(summary, { sent: 3, failed: 0, skipped: 0 });
    for (const [i, inv] of f.StoreInvitation.docs.entries()) {
      assert.equal(inv.emailStatus, 'SENT');
      assert.equal(inv.emailAttempts, 2);
      assert.notEqual(inv.tokenHash, failedHashes[i], 'token nuevo en cada envío');
      assert.equal(inv.tokenHash, hashInvitationToken(f.tokensSentTo(inv.email).at(-1)));
    }
    assert.deepEqual(await f.invitations.resendPendingInvitations(), { sent: 0, failed: 0, skipped: 0 }, 'nada pendiente');
  });
});

describe('reenvío de invitaciones (resendPendingInvitations)', () => {
  async function pendingInvitation(f, fields = {}) {
    const [inv] = await f.StoreInvitation.create([{
      applicationId: 'a'.repeat(24), kind: 'EMPLOYEE', email: `e${seq}@x.test`, role: 'STAFF', storeIds: [], tradeName: 'Tienda',
      tokenHash: hashInvitationToken(`t${seq}`), expiresAt: new Date(NOW.getTime() + INVITATION_TTL_MS), status: 'PENDING',
      emailStatus: 'PENDING', emailAttempts: 0, emailLastAttemptAt: null, ...fields,
    }]);
    return inv;
  }

  test('una PENDING sin intento solo se toma pasados 10 minutos (el envío de la aprobación pudo estar en curso)', async () => {
    const f = await readyFixture();
    await pendingInvitation(f);
    assert.deepEqual(await f.invitations.resendPendingInvitations(), { sent: 0, failed: 0, skipped: 0 });
    f.advance(INVITATION_RESEND_STALE_MS + 1);
    assert.deepEqual(await f.invitations.resendPendingInvitations(), { sent: 1, failed: 0, skipped: 0 });
    assert.match(f.sent[0].text, /\/invitacion\/[A-Za-z0-9_-]{43}/);
    assert.equal(f.sent[0].subject, 'Te invitaron a Tienda en Pickaroo');
  });

  test('no toma las aceptadas ni las que agotaron sus intentos; un fallo vuelve a quedar FAILED', async () => {
    const f = await readyFixture();
    await pendingInvitation(f, { emailStatus: 'FAILED', status: 'ACCEPTED' });
    await pendingInvitation(f, { emailStatus: 'FAILED', emailAttempts: 10 });
    const retry = await pendingInvitation(f, { emailStatus: 'FAILED', emailAttempts: 3 });
    f.state.emailDown = true;
    assert.deepEqual(await f.invitations.resendPendingInvitations(), { sent: 0, failed: 1, skipped: 0 });
    const after = await f.StoreInvitation.findById(retry._id);
    assert.equal(after.emailStatus, 'FAILED');
    assert.equal(after.emailAttempts, 4);
  });

  test('dos envíos simultáneos de la misma invitación: solo uno sale', async () => {
    const f = await readyFixture();
    const inv = await pendingInvitation(f, { emailStatus: 'FAILED' });
    const outcomes = await Promise.all([f.invitations.deliver(inv), f.invitations.deliver(inv)]);
    assert.deepEqual(outcomes.sort(), ['SENT', 'SKIPPED']);
    assert.equal(f.sent.length, 1);
  });
});
