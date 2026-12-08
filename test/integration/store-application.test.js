// Solicitud pública de alta de tienda (PIC-144, README sección 2 "Alta de tiendas"):
// código por correo → token del borrador → guardado por partes → envío → consulta.
// Sin correo real en las pruebas: el código se fija en store_application_verifications
// con el mismo HMAC que usa la API (llave de desarrollo, STORE_APPLICATION_ALLOW_DEV_KEY=true).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok, fails, uid } from './client.js';
import { createStoreApplicationCipher, resolveStoreApplicationKey } from '../../services/mongoAPI/src/infrastructure/store-application-crypto.js';
import { LEGAL_DOCUMENTS } from '../../services/mongoAPI/src/domain/legal-documents.js';

const MONGO_API = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'services', 'mongoAPI');
const mongoose = createRequire(path.join(MONGO_API, 'package.json'))('mongoose');
// Misma llave que la API de pruebas: stack.js le pasa solo STORE_APPLICATION_ALLOW_DEV_KEY=true.
const cipher = createStoreApplicationCipher(resolveStoreApplicationKey({ STORE_APPLICATION_ALLOW_DEV_KEY: 'true' }).key);

async function withDb(fn) {
  const conn = await mongoose.createConnection(process.env.IT_MONGO_URI, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    return await fn(conn.db);
  } finally {
    await conn.close();
  }
}

const START = 'mutation($e: String!) { startStoreApplication(email: $e) { accepted } }';
const VERIFY = 'mutation($e: String!, $c: String!) { verifyStoreApplicationEmail(email: $e, code: $c) { token expiresAt } }';
const VIEW = `id status editable applicantEmail statusHistory { status reason }
  company { personType legalName rfc taxRegime fiscalAddress { state postalCode } }
  legalRepresentative { email curp idDocument { type numberMasked } }
  branches { name address { lat lng } }
  bank { clabeMasked resolvedBank { code name } accountHolder }
  employees { email role vehicleType }
  consents { kind currentVersion upToDate }
  documents { kind branchIndex status }`;
const SAVE = `mutation($t: String!, $i: StoreApplicationInput!) { saveStoreApplicationDraft(token: $t, input: $i) { ${VIEW} } }`;
const SUBMIT = `mutation($t: String!) { submitStoreApplication(token: $t) { ${VIEW} } }`;
const STATUS = `query($t: String!) { storeApplicationStatus(token: $t) { ${VIEW} } }`;

const fullInput = () => ({
  company: {
    personType: 'MORAL', legalName: 'Frutería Éxito', tradeName: 'Frutas Éxito', rfc: 'EKU9003173C9', taxRegime: '601',
    fiscalAddress: { street: 'Av. Reforma', exteriorNumber: '100', neighborhood: 'Juárez', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06600' },
    invoiceEmail: 'facturas@frutas.test', scianCode: '461130',
    incorporationDeed: { deedNumber: '1234', notaryName: 'Lic. Notario', notaryNumber: '15', date: '2010-05-01', mercantileFolio: 'FME-998' },
  },
  legalRepresentative: {
    firstName: 'Gabriela', lastName: 'Hernández', curp: 'HEGG560427MVZRRL04', birthDate: '1956-04-27', position: 'Administradora',
    mobilePhone: '5512345678', idDocument: { type: 'INE', number: 'IDMEX1234567890' },
    powerOfAttorney: { deedNumber: '5678', notaryName: 'Lic. Notario', date: '2015-03-10' },
  },
  branches: [{
    name: 'Centro',
    address: { street: 'Madero', exteriorNumber: '5', neighborhood: 'Centro', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06000', lat: 19.4326, lng: -99.1332 },
    phone: '5587654321', weeklySchedule: [{ dayOfWeek: 1, open: '08:00', close: '20:00' }],
    pickupEnabled: true, deliveryEnabled: true, deliveryFee: 35, sanitaryPermit: { type: 'COFEPRIS_NOTICE', number: 'AV-1' },
  }],
  bank: { bankName: 'Banamex', clabe: '002010077777777771', accountHolder: 'FRUTERIA EXITO' },
  employees: [{ name: 'Rita Reparto', email: `rita-${uid()}@frutas.test`, role: 'DELIVERY', branchIndexes: [0], vehicleType: 'CAR', driverLicenseNumber: 'LIC-1' }],
  consents: Object.fromEntries(Object.values(LEGAL_DOCUMENTS).map(({ field, version }) => [field, { accepted: true, version }])),
});

// startStoreApplication y luego un código conocido en lugar del enviado por correo.
async function openDraft(email) {
  assert.deepEqual((await ok(START, { e: email })).startStoreApplication, { accepted: true });
  const code = '424242';
  await withDb(db => db.collection('store_application_verifications').updateOne(
    { email },
    { $set: { codeHash: cipher.hashVerificationCode(email, code), attempts: 0, issuedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) } },
  ));
  return (await ok(VERIFY, { e: email, c: code })).verifyStoreApplicationEmail.token;
}

test('flujo completo: verificar, guardar por partes, enviar y consultar enmascarado', async () => {
  const email = `tienda-${uid()}@frutas.test`;
  const token = await openDraft(email);

  const partial = (await ok(SAVE, { t: token, i: { company: { personType: 'MORAL', legalName: 'Frutería Éxito' } } })).saveStoreApplicationDraft;
  assert.equal(partial.status, 'DRAFT');
  assert.equal(partial.company.legalName, 'Frutería Éxito');

  await fails('APPLICATION_INCOMPLETE', SUBMIT, { t: token });
  await fails('INVALID_RFC', SAVE, { t: token, i: { company: { rfc: 'XAXX010101000' } } });
  await fails('INVALID_CLABE', SAVE, { t: token, i: { bank: { clabe: '002010077777777772' } } });

  const saved = (await ok(SAVE, { t: token, i: fullInput() })).saveStoreApplicationDraft;
  assert.equal(saved.bank.clabeMasked, '**************7771');
  assert.deepEqual(saved.bank.resolvedBank, { code: '002', name: 'BANAMEX' });
  assert.equal(saved.legalRepresentative.idDocument.numberMasked, '****7890');
  assert.equal(saved.legalRepresentative.email, email);

  const submitted = (await ok(SUBMIT, { t: token })).submitStoreApplication;
  assert.equal(submitted.status, 'SUBMITTED');
  assert.equal(submitted.editable, false);
  assert.deepEqual(submitted.statusHistory.map(h => h.status), ['DRAFT', 'SUBMITTED']);

  const status = (await ok(STATUS, { t: token })).storeApplicationStatus;
  assert.equal(status.id, submitted.id);
  await fails('APPLICATION_NOT_EDITABLE', SAVE, { t: token, i: { company: { tradeName: 'Otra' } } });

  // En la base: CLABE e identificación cifradas, token solo como hash, IP y user-agent del envío.
  await withDb(async db => {
    const doc = await db.collection('store_applications').findOne({ applicantEmail: email });
    const json = JSON.stringify(doc);
    assert.ok(!json.includes('002010077777777771'));
    assert.ok(!json.includes('IDMEX1234567890'));
    assert.ok(!json.includes(token));
    assert.equal(cipher.decrypt(doc.bank.clabeEncrypted, { applicationId: String(doc._id), field: 'bank.clabe' }), '002010077777777771');
    // Copiado a otro campo no se descifra (AAD).
    assert.equal(cipher.decrypt(doc.bank.clabeEncrypted, { applicationId: String(doc._id), field: 'legalRepresentative.idDocument.number' }), null);
    assert.equal(doc.submittedUserAgent, 'pickaroo-integration-tests');
    assert.ok(doc.submittedFromIp);
    const indexes = await db.collection('store_applications').indexes();
    assert.ok(indexes.some(i => i.name === 'one_open_application_per_email' && i.unique));
  });
});

test('código incorrecto, sin código y token inválido', async () => {
  const email = `tienda-${uid()}@frutas.test`;
  await openDraft(email);
  // El código ya se usó: no hay ninguno para ese correo.
  await fails('VERIFICATION_CODE_INVALID', VERIFY, { e: email, c: '424242' });
  await ok(START, { e: email });
  const ext = await fails('VERIFICATION_CODE_INVALID', VERIFY, { e: email, c: 'abcdef' });
  assert.equal(ext.attemptsRemaining, 4);
  await fails('APPLICATION_TOKEN_INVALID', STATUS, { t: 'A'.repeat(43) });
  const none = await fails('VERIFICATION_CODE_INVALID', VERIFY, { e: `nadie-${uid()}@frutas.test`, c: '123456' });
  assert.equal(none.attemptsRemaining, undefined);
});
