// Revisión de solicitudes de alta de tienda y alta al aprobar (PIC-146, README sección 2
// "Revisión y aprobación"), de punta a punta por el gateway: permisos, transiciones, detalle
// enmascarado, aprobación con sucursales inactivas, OWNER en Neo4j e invitaciones, y que
// aprobar dos veces no duplica. La solicitud enviada se fija directo en la base (su flujo
// público lo cubre store-application.test.js). Sin proveedor de correo en el stack de pruebas
// los envíos quedan FAILED (notice EMAIL_DELIVERY_FAILED); con uno configurado, SENT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok, fails, uid, tokenOf, newUser } from './client.js';
import { documentSlots } from '../../services/mongoAPI/src/domain/store-application-documents.js';

const MONGO_API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'services', 'mongoAPI');
const mongoose = createRequire(path.join(MONGO_API, 'package.json'))('mongoose');
const { ObjectId } = mongoose.Types;

async function withDb(fn) {
  const conn = await mongoose.createConnection(process.env.IT_MONGO_URI, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    return await fn(conn.db);
  } finally {
    await conn.close();
  }
}

// Una solicitud SUBMITTED como la deja submitStoreApplication (CLABE e identificación ya cifradas).
async function submittedApplication({ email = `tienda-${uid()}@frutas.test`, employees } = {}) {
  const _id = new ObjectId();
  const now = new Date();
  await withDb(db => db.collection('store_applications').insertOne({
    _id,
    applicantEmail: email,
    status: 'SUBMITTED',
    isOpen: true,
    revision: 3,
    company: { personType: 'MORAL', legalName: 'Frutería Éxito', tradeName: `Frutas ${uid()}`, rfc: 'EKU9003173C9', taxRegime: '601' },
    legalRepresentative: { firstName: 'Gabriela', lastName: 'Hernández', idDocument: { type: 'INE', numberEncrypted: 'v1.x.y.z.w', numberLast4: '7890' } },
    branches: [0, 1].map(i => ({
      name: `Sucursal ${i}`,
      address: { street: 'Madero', exteriorNumber: String(i + 1), neighborhood: 'Centro', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06000', lat: 19.43, lng: -99.13 },
      phone: '5587654321', weeklySchedule: [{ dayOfWeek: 1, open: '08:00', close: '20:00' }], pickupEnabled: true, deliveryEnabled: true, deliveryFee: 35,
    })),
    bank: { bankName: 'Banamex', accountHolder: 'FRUTERIA EXITO', clabeEncrypted: 'v1.x.y.z.w', clabeLast4: '7771', bankCode: '002' },
    employees: employees ?? [{ name: 'Rita Reparto', email: `rita-${uid()}@frutas.test`, role: 'DELIVERY', branchIndexes: [1], vehicleType: 'CAR', driverLicenseNumber: 'LIC-1' }],
    acceptedLegalTexts: [],
    documents: documentSlots('MORAL', 2).map((slot, i) => ({
      ...slot, status: 'UPLOADED', contentType: 'application/pdf', publicId: `pickaroo/private/store-applications/it-review-${i}.pdf`,
      resourceType: 'raw', format: 'pdf', bytes: 1024, uploadedAt: now,
    })),
    pendingUploads: [], discardedAssets: [], documentAccessLog: [],
    statusHistory: [{ status: 'DRAFT', at: now, actorId: null, reason: null }, { status: 'SUBMITTED', at: now, actorId: null, reason: null }],
    submittedAt: now, createdAt: now, updatedAt: now,
  }));
  return { id: String(_id), email };
}

const REVIEW = `id status statusHistory { status actorName reason reasons { section field message } }
  bank { clabeMasked resolvedBank { code name } } legalRepresentative { idDocument { numberMasked } }
  reviewer { id name } warnings { code field } approval { complete storeIds ownerUserId ownerExistingAccount }`;
const LIST = 'query($s: StoreApplicationStatus, $q: String, $l: Int) { storeApplications(status: $s, search: $q, limit: $l) { total items { id status tradeName } } }';
const DETAIL = `query($id: ID!) { storeApplication(id: $id) { ${REVIEW} } }`;
const PENDING = 'query { pendingStoreApplicationsCount }';
const START = `mutation($id: ID!) { startStoreApplicationReview(id: $id) { ${REVIEW} } }`;
const CHANGES = `mutation($id: ID!, $r: [StoreApplicationChangeReasonInput!]!) { requestStoreApplicationChanges(id: $id, reasons: $r) { ${REVIEW} } }`;
const REJECT = `mutation($id: ID!, $r: String!) { rejectStoreApplication(id: $id, reason: $r) { ${REVIEW} } }`;
const APPROVE = `mutation($id: ID!) { approveStoreApplication(id: $id) { storeIds ownerUserId provisioningComplete notices { code email role } application { ${REVIEW} } } }`;
const DOCUMENT_URL = 'query($id: ID!) { storeApplicationDocumentUrl(id: $id, kind: ID_FRONT) { url expiresAt } }';
const USER_ACCESS = 'query($u: ID!) { userAccess(userId: $u) { role stores { id } } }';

test('permisos: sin sesión UNAUTHENTICATED; sin store_applications:review FORBIDDEN (PERMISSION_REQUIRED)', async () => {
  const { id } = await submittedApplication();
  await fails('UNAUTHENTICATED', LIST, {});
  await fails('UNAUTHENTICATED', DETAIL, { id });
  await fails('UNAUTHENTICATED', APPROVE, { id });
  for (const role of ['MANAGER', 'CUSTOMER']) {
    const token = await tokenOf(role);
    for (const [query, vars] of [[LIST, {}], [DETAIL, { id }], [PENDING, {}], [START, { id }], [APPROVE, { id }], [DOCUMENT_URL, { id }]]) {
      const ext = await fails('FORBIDDEN', query, vars, token);
      assert.equal(ext.reason, 'PERMISSION_REQUIRED');
      assert.equal(ext.permission, 'store_applications:review');
    }
  }
});

test('ruta y menú: /admin/solicitudes solo para ADMIN', async () => {
  const route = 'query { canAccessRoute(path: "/admin/solicitudes") }';
  assert.equal((await ok(route, {}, await tokenOf('ADMIN'))).canAccessRoute, true);
  assert.equal((await ok(route, {}, await tokenOf('MANAGER'))).canAccessRoute, false);
  const menu = (await ok('query { myMenu { id children { id path } } }', {}, await tokenOf('ADMIN'))).myMenu;
  assert.ok(menu.find(m => m.id === 'administracion').children.some(c => c.id === 'solicitudes-tiendas' && c.path === '/admin/solicitudes'));
});

test('cola, búsqueda escapada, detalle enmascarado y transiciones con motivos', async () => {
  const admin = await tokenOf('ADMIN');
  const { id } = await submittedApplication();
  const before = (await ok(PENDING, {}, admin)).pendingStoreApplicationsCount;
  assert.ok(before >= 1);
  const listed = (await ok(LIST, { s: 'SUBMITTED', l: 1000 }, admin)).storeApplications;
  assert.ok(listed.items.some(i => i.id === id));
  assert.ok(listed.items.length <= 100);
  assert.equal((await ok(LIST, { q: '.*' }, admin)).storeApplications.total, 0, 'la búsqueda no es una expresión regular');

  const detail = (await ok(DETAIL, { id }, admin)).storeApplication;
  assert.equal(detail.bank.clabeMasked, '**************7771');
  assert.deepEqual(detail.bank.resolvedBank, { code: '002', name: 'BANAMEX' });
  assert.equal(detail.legalRepresentative.idDocument.numberMasked, '****7890');
  await fails('APPLICATION_NOT_FOUND', DETAIL, { id: String(new ObjectId()) }, admin);
  await fails('APPLICATION_INVALID_TRANSITION', APPROVE, { id }, admin);

  const started = (await ok(START, { id }, admin)).startStoreApplicationReview;
  assert.equal(started.status, 'IN_REVIEW');
  assert.ok(started.reviewer.name);
  assert.ok(started.statusHistory.at(-1).actorName);
  await fails('APPLICATION_INVALID_TRANSITION', START, { id }, admin);
  await fails('VALIDATION_ERROR', CHANGES, { id, r: [] }, admin);
  const changed = (await ok(CHANGES, { id, r: [{ section: 'BANK', field: 'bank.clabe', message: 'Sube otra carátula' }] }, admin)).requestStoreApplicationChanges;
  assert.equal(changed.status, 'CHANGES_REQUESTED');
  assert.deepEqual(changed.statusHistory.at(-1).reasons, [{ section: 'BANK', field: 'bank.clabe', message: 'Sube otra carátula' }]);

  const other = await submittedApplication();
  await ok(START, { id: other.id }, admin);
  const rejected = (await ok(REJECT, { id: other.id, r: 'RFC de otra empresa' }, admin)).rejectStoreApplication;
  assert.equal(rejected.status, 'REJECTED');
  await withDb(async db => assert.equal((await db.collection('store_applications').findOne({ _id: new ObjectId(other.id) })).isOpen, false));
});

test('aprobar: sucursales inactivas, OWNER sin contraseña con OWNS en Neo4j, invitaciones; dos veces no duplica', async () => {
  const admin = await tokenOf('ADMIN');
  const { id, email } = await submittedApplication();
  await ok(START, { id }, admin);
  const first = (await ok(APPROVE, { id }, admin)).approveStoreApplication;
  assert.equal(first.provisioningComplete, true);
  assert.equal(first.application.status, 'APPROVED');
  assert.equal(first.application.approval.complete, true);
  assert.equal(first.storeIds.length, 2);

  await withDb(async db => {
    const stores = await db.collection('stores').find({ applicationId: new ObjectId(id) }).sort({ branchIndex: 1 }).toArray();
    assert.deepEqual(stores.map(s => [String(s._id), s.isActive, s.branchIndex]), [[first.storeIds[0], false, 0], [first.storeIds[1], false, 1]]);
    assert.ok(!JSON.stringify(stores).includes('EKU9003173C9'));
    const owner = await db.collection('users').findOne({ email });
    assert.equal(String(owner._id), first.ownerUserId);
    assert.equal(owner.role, 'OWNER');
    assert.equal(owner.emailVerified, true);
    assert.equal(owner.passwordHash, undefined);
    const invitations = await db.collection('store_invitations').find({ applicationId: new ObjectId(id) }).toArray();
    assert.deepEqual(invitations.map(i => i.kind).sort(), ['EMPLOYEE', 'OWNER']);
    for (const inv of invitations) {
      assert.match(inv.tokenHash, /^[0-9a-f]{64}$/);
      assert.ok(['SENT', 'FAILED'].includes(inv.emailStatus));
      if (inv.emailStatus === 'FAILED') assert.ok(first.notices.some(n => n.code === 'EMAIL_DELIVERY_FAILED' && n.email === inv.email));
    }
  });

  const access = (await ok(USER_ACCESS, { u: first.ownerUserId }, admin)).userAccess;
  assert.equal(access.role, 'OWNER');
  assert.deepEqual(access.stores.map(s => s.id).sort(), [...first.storeIds].sort());

  const again = (await ok(APPROVE, { id }, admin)).approveStoreApplication;
  assert.deepEqual(again.storeIds, first.storeIds);
  assert.equal(again.ownerUserId, first.ownerUserId);
  await withDb(async db => {
    assert.equal(await db.collection('stores').countDocuments({ applicationId: new ObjectId(id) }), 2);
    assert.equal(await db.collection('users').countDocuments({ email }), 1);
    assert.equal(await db.collection('store_invitations').countDocuments({ applicationId: new ObjectId(id) }), 2);
  });
});

test('aprobar con un correo que ya tiene cuenta: no la duplica ni le cambia el rol (notice)', async () => {
  const admin = await tokenOf('ADMIN');
  const existing = await newUser('CUSTOMER');
  const { id } = await submittedApplication({ email: existing.email, employees: [] });
  await ok(START, { id }, admin);
  const result = (await ok(APPROVE, { id }, admin)).approveStoreApplication;
  assert.equal(result.ownerUserId, existing.id);
  assert.ok(result.notices.some(n => n.code === 'OWNER_EXISTING_ACCOUNT' && n.email === existing.email));
  assert.equal(result.application.approval.ownerExistingAccount, true);
  assert.equal((await ok(USER_ACCESS, { u: existing.id }, admin)).userAccess.role, 'CUSTOMER');
});
