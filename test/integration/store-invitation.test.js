// Aceptación y reenvío de las invitaciones de una tienda aprobada (PIC-149, README sección 2
// "Invitaciones de la tienda"), de punta a punta por el gateway: vista pública por token,
// aceptación de un empleado sin cuenta (sesión como la del login, rol y sucursal en Neo4j),
// un solo uso, doble envío, vencida, reenvío por ADMIN (el token anterior deja de servir) y aceptación del
// OWNER con su cuenta existente (correo distinto: INVITATION_EMAIL_MISMATCH). El token solo
// viaja en el correo: la prueba fija uno conocido en la invitación (su SHA-256), como el envío.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok, fails, uid, tokenOf, newUser, login } from './client.js';
import { documentSlots } from '../../services/mongoAPI/src/domain/store-application-documents.js';
import { EMPLOYEE_PRIVACY_NOTICE } from '../../services/mongoAPI/src/domain/legal-documents.js';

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

// Una solicitud SUBMITTED como la deja submitStoreApplication (ver store-application-review.test.js).
async function submittedApplication({ email, employees }) {
  const _id = new ObjectId();
  const now = new Date();
  await withDb(db => db.collection('store_applications').insertOne({
    _id, applicantEmail: email, status: 'SUBMITTED', isOpen: true, revision: 3,
    company: { personType: 'MORAL', legalName: 'Frutería Éxito', tradeName: `Frutas ${uid()}`, rfc: 'EKU9003173C9', taxRegime: '601' },
    legalRepresentative: { firstName: 'Gabriela', lastName: 'Hernández', idDocument: { type: 'INE', numberEncrypted: 'v1.x.y.z.w', numberLast4: '7890' } },
    branches: [{
      name: 'Centro',
      address: { street: 'Madero', exteriorNumber: '1', neighborhood: 'Centro', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06000', lat: 19.43, lng: -99.13 },
      phone: '5587654321', weeklySchedule: [{ dayOfWeek: 1, open: '08:00', close: '20:00' }], pickupEnabled: true, deliveryEnabled: false,
    }],
    bank: { bankName: 'Banamex', accountHolder: 'FRUTERIA EXITO', clabeEncrypted: 'v1.x.y.z.w', clabeLast4: '7771', bankCode: '002' },
    employees,
    acceptedLegalTexts: [],
    documents: documentSlots('MORAL', 1).map((slot, i) => ({
      ...slot, status: 'UPLOADED', contentType: 'application/pdf', publicId: `pickaroo/private/store-applications/it-invite-${i}.pdf`,
      resourceType: 'raw', format: 'pdf', bytes: 1024, uploadedAt: now,
    })),
    pendingUploads: [], discardedAssets: [], documentAccessLog: [],
    statusHistory: [{ status: 'DRAFT', at: now, actorId: null, reason: null }, { status: 'SUBMITTED', at: now, actorId: null, reason: null }],
    submittedAt: now, createdAt: now, updatedAt: now,
  }));
  return String(_id);
}

async function approvedStore({ ownerEmail, employeeEmail }) {
  const admin = await tokenOf('ADMIN');
  const id = await submittedApplication({ email: ownerEmail, employees: [{ name: 'Rita Mostrador', email: employeeEmail, role: 'STAFF', branchIndexes: [0] }] });
  await ok('mutation($id: ID!) { startStoreApplicationReview(id: $id) { id } }', { id }, admin);
  const { approveStoreApplication } = await ok('mutation($id: ID!) { approveStoreApplication(id: $id) { storeIds ownerUserId } }', { id }, admin);
  return { id, storeId: approveStoreApplication.storeIds[0] };
}

// Fija un token conocido en la invitación de ese correo (solo su SHA-256, como el envío).
async function knownToken(applicationId, email, extra = {}) {
  const token = randomBytes(32).toString('base64url');
  await withDb(db => db.collection('store_invitations').updateOne(
    { applicationId: new ObjectId(applicationId), email },
    { $set: { tokenHash: createHash('sha256').update(token).digest('hex'), ...extra } },
  ));
  return token;
}

const PREVIEW = `query($t: String!) { storeInvitation(token: $t) {
  kind role email name tradeName stores { id name } accountExists privacyNoticeRequired privacyNoticeVersion expiresAt } }`;
const AUTH = 'token refreshToken expiresIn user { id email role } access { role stores { id } }';
const ACCEPT = `mutation($i: AcceptStoreInvitationInput!) { acceptStoreInvitation(input: $i) { ${AUTH} } }`;
const ACCEPT_MINE = `mutation($t: String!, $p: LegalConsentInput) { acceptStoreInvitationForAccount(token: $t, privacyNotice: $p) { ${AUTH} } }`;
const LIST = 'query($s: ID!) { storeInvitations(storeId: $s) { id kind role email status expired emailStatus } }';
const REISSUE = 'mutation($id: ID!) { reissueStoreInvitation(id: $id) { id status expired expiresAt emailStatus } }';
const PRIVACY = { accepted: true, version: EMPLOYEE_PRIVACY_NOTICE.version };

test('empleado sin cuenta: vista pública, aceptación con sesión, un solo uso, vencida y reenvío', async () => {
  const ownerEmail = `duena-${uid()}@frutas.test`;
  const employeeEmail = `rita-${uid()}@frutas.test`;
  const { id, storeId } = await approvedStore({ ownerEmail, employeeEmail });
  const token = await knownToken(id, employeeEmail);

  const preview = (await ok(PREVIEW, { t: token })).storeInvitation;
  assert.equal(preview.kind, 'EMPLOYEE');
  assert.equal(preview.role, 'STAFF');
  assert.equal(preview.email, employeeEmail);
  assert.equal(preview.name, 'Rita Mostrador');
  assert.deepEqual(preview.stores.map(s => s.id), [storeId]);
  assert.equal(preview.accountExists, false);
  assert.equal(preview.privacyNoticeRequired, true);
  assert.equal(preview.privacyNoticeVersion, EMPLOYEE_PRIVACY_NOTICE.version);
  await fails('INVITATION_NOT_FOUND', PREVIEW, { t: randomBytes(32).toString('base64url') });

  const input = { token, name: 'Rita M.', password: 'Mostrador123', privacyNotice: PRIVACY };
  await fails('VALIDATION_ERROR', ACCEPT, { i: { ...input, privacyNotice: null } });
  await fails('PASSWORD_TOO_SHORT', ACCEPT, { i: { ...input, password: 'corta' } });
  const session = (await ok(ACCEPT, { i: input })).acceptStoreInvitation;
  assert.equal(session.user.email, employeeEmail);
  assert.equal(session.access.role, 'STAFF');
  assert.deepEqual(session.access.stores.map(s => s.id), [storeId]);
  assert.ok(session.refreshToken);
  assert.equal((await ok('query { me { email } }', {}, session.token)).me.email, employeeEmail);
  assert.equal((await login(employeeEmail, 'Mostrador123')).access.role, 'STAFF', 'la contraseña elegida sirve para el login');
  await fails('INVITATION_USED', ACCEPT, { i: { ...input, password: 'OtraClave1234' } });
  await fails('INVITATION_USED', PREVIEW, { t: token });

  await withDb(async db => {
    const user = await db.collection('users').findOne({ email: employeeEmail });
    assert.equal(user.emailVerified, true);
    const invitation = await db.collection('store_invitations').findOne({ applicationId: new ObjectId(id), email: employeeEmail });
    assert.equal(invitation.status, 'ACCEPTED');
    assert.equal(String(invitation.acceptedUserId), String(user._id));
    assert.ok(invitation.completedAt);
    assert.equal(invitation.privacyNoticeVersion, EMPLOYEE_PRIVACY_NOTICE.version);
  });

  // La del OWNER, vencida: el ADMIN la reenvía y el token anterior deja de servir.
  const admin = await tokenOf('ADMIN');
  const expired = await knownToken(id, ownerEmail, { expiresAt: new Date(Date.now() - 1000) });
  await fails('INVITATION_EXPIRED', PREVIEW, { t: expired });
  const listed = (await ok(LIST, { s: storeId }, admin)).storeInvitations;
  const ownerInvitation = listed.find(i => i.kind === 'OWNER');
  assert.equal(ownerInvitation.expired, true);
  assert.equal(listed.find(i => i.kind === 'EMPLOYEE').status, 'ACCEPTED');
  const reissued = (await ok(REISSUE, { id: ownerInvitation.id }, admin)).reissueStoreInvitation;
  assert.equal(reissued.expired, false);
  assert.ok(new Date(reissued.expiresAt).getTime() > Date.now() + 6 * 24 * 60 * 60_000);
  await fails('INVITATION_NOT_FOUND', PREVIEW, { t: expired });
  const usedId = listed.find(i => i.kind === 'EMPLOYEE').id;
  await fails('INVITATION_USED', REISSUE, { id: usedId }, admin);
  const ext = await fails('FORBIDDEN', REISSUE, { id: ownerInvitation.id }, await tokenOf('MANAGER'));
  assert.equal(ext.reason, 'PERMISSION_REQUIRED');
});

test('OWNER con cuenta existente: otro correo INVITATION_EMAIL_MISMATCH; el suyo suma OWNER y la sucursal con sesión nueva', async () => {
  const existing = await newUser('CUSTOMER');
  const { id, storeId } = await approvedStore({ ownerEmail: existing.email, employeeEmail: `rita-${uid()}@frutas.test` });
  const token = await knownToken(id, existing.email);
  const preview = (await ok(PREVIEW, { t: token })).storeInvitation;
  assert.equal(preview.accountExists, true);
  assert.equal(preview.privacyNoticeRequired, false);
  await fails('INVITATION_ACCOUNT_EXISTS', ACCEPT, { i: { token, name: 'X', password: 'Cualquiera123' } });
  await fails('UNAUTHENTICATED', ACCEPT_MINE, { t: token });

  const other = await newUser('CUSTOMER');
  await fails('INVITATION_EMAIL_MISMATCH', ACCEPT_MINE, { t: token }, (await login(other.email, other.password)).token);

  const before = await login(existing.email, existing.password);
  const session = (await ok(ACCEPT_MINE, { t: token }, before.token)).acceptStoreInvitationForAccount;
  assert.equal(session.user.id, existing.id);
  assert.equal(session.access.role, 'OWNER');
  assert.deepEqual(session.access.stores.map(s => s.id), [storeId]);
  await fails('UNAUTHENTICATED', 'query { me { id } }', {}, before.token); // la sesión anterior se revocó
  assert.equal((await ok('query { me { id } }', {}, session.token)).me.id, existing.id);
  // Doble envío: la misma cuenta recibe otra sesión y la primera sigue sirviendo.
  const again = (await ok(ACCEPT_MINE, { t: token }, session.token)).acceptStoreInvitationForAccount;
  assert.equal(again.user.id, existing.id);
  assert.equal((await ok('query { me { id } }', {}, session.token)).me.id, existing.id);
  await fails('INVITATION_USED', ACCEPT_MINE, { t: token }, (await login(other.email, other.password)).token);
  assert.ok((await ok(LIST, { s: storeId }, session.token)).storeInvitations.length >= 2, 'el OWNER ve las invitaciones de su sucursal');
});
