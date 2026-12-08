// Flujo público de alta de tienda (infrastructure/store-application-resolvers.js) con
// MongoDB, Redis y correo simulados: código por correo, canje por token, borrador por
// partes, envío, consulta enmascarada, límites, vencimientos y evento de auditoría.
// Documentos (PIC-145) con un almacenamiento falso en lugar de Cloudinary.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DomainError } from '../../src/domain/errors.js';
import { createStoreApplicationResolvers } from '../../src/infrastructure/store-application-resolvers.js';
import { createStoreApplicationCipher } from '../../src/infrastructure/store-application-crypto.js';
import { STORE_APPLICATION_CONFIG } from '../../src/domain/store-application-config.js';
import { APPLICANT_EMAIL, ISSUED_ON, NOW, bankInput, branchInput, companyInput, fullInput, representativeInput } from '../support/store-application-fixture.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const clone = value => structuredClone(value);
const sameValue = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() === new Date(b).getTime() : String(a) === String(b));

function matches(doc, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      if ('$gt' in expected) return actual != null && actual > expected.$gt;
      if ('$lt' in expected) return actual != null && actual < expected.$lt;
      if ('$in' in expected) return expected.$in.includes(actual);
    }
    return actual !== undefined && sameValue(actual, expected);
  });
}

function applyUpdate(doc, update) {
  for (const [k, v] of Object.entries(update.$set ?? {})) doc[k] = clone(v);
  for (const k of Object.keys(update.$unset ?? {})) delete doc[k];
  for (const [k, v] of Object.entries(update.$inc ?? {})) doc[k] = (doc[k] ?? 0) + v;
  for (const [k, v] of Object.entries(update.$push ?? {})) {
    const items = v && typeof v === 'object' && '$each' in v ? v.$each : [v];
    doc[k] = [...(doc[k] ?? []), ...clone(items)];
    if (v?.$slice) doc[k] = doc[k].slice(v.$slice);
  }
  for (const [k, v] of Object.entries(update.$pull ?? {})) {
    const [[field, cond]] = Object.entries(v);
    doc[k] = (doc[k] ?? []).filter(item => !cond.$in.includes(item[field]));
  }
}

// Colección en memoria con la parte de la API de Mongoose que usan los resolvers.
function collection(defaults = () => ({})) {
  const docs = [];
  let nextId = 1;
  return {
    docs,
    async findOne(filter) { const d = docs.find(x => matches(x, filter)); return d ? clone(d) : null; },
    async findById(id) { const d = docs.find(x => String(x._id) === String(id)); return d ? clone(d) : null; },
    async findOneAndUpdate(filter, update, options = {}) {
      let doc = docs.find(x => matches(x, filter));
      if (!doc) {
        if (!options.upsert) return null;
        const equality = Object.fromEntries(Object.entries(filter).filter(([, v]) => typeof v !== 'object' || v instanceof Date));
        doc = { _id: `id${nextId++}`, ...defaults(), ...equality, ...clone(update.$setOnInsert ?? {}) };
        docs.push(doc);
      }
      applyUpdate(doc, update);
      return clone(doc);
    },
    async updateOne(filter, update) {
      const doc = docs.find(x => matches(x, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      applyUpdate(doc, update);
      doc.updatedAt = new Date();
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter) {
      const index = docs.findIndex(x => matches(x, filter));
      if (index < 0) return { deletedCount: 0 };
      docs.splice(index, 1);
      return { deletedCount: 1 };
    },
  };
}

// Cloudinary falso: `put` simula la subida del cliente con los campos del permiso. Los archivos
// se guardan por tipo de recurso (la firma de carga no lo fija) con su contenido.
function fakeStorage() {
  const assets = new Map();
  const deleted = [];
  const key = (resourceType, publicId) => `${resourceType}:${publicId}`;
  return {
    assets,
    deleted,
    failDeletes: false,
    has: publicId => assets.has(key('raw', publicId)) || assets.has(key('image', publicId)),
    signUpload(upload) {
      return {
        url: `https://api.cloudinary.test/v1_1/demo/${upload.resourceType}/upload`,
        fields: { timestamp: '1796700000', public_id: upload.publicId, type: 'authenticated', overwrite: 'false', api_key: 'key', signature: 'sig' },
      };
    },
    put(ticket, { contentType = 'application/pdf', bytes, type = 'authenticated', format, resourceType, content } = {}) {
      const publicId = ticket.fields.find(f => f.name === 'public_id').value;
      const raw = contentType === 'application/pdf';
      const asset = {
        public_id: publicId, resource_type: resourceType ?? (raw ? 'raw' : 'image'), type, bytes,
        content: Buffer.from(content ?? (raw ? '%PDF-1.7 ...' : 'img')),
        ...(raw ? {} : { format: format ?? (contentType === 'image/png' ? 'png' : 'jpg') }),
      };
      assets.set(key(asset.resource_type, publicId), asset);
      return publicId;
    },
    async fetchAsset({ publicId, resourceType }) {
      const asset = assets.get(key(resourceType, publicId));
      if (!asset) return null;
      const { content: _content, ...meta } = asset;
      return meta;
    },
    async readHead({ publicId, resourceType }, length) { return assets.get(key(resourceType, publicId)).content.subarray(0, length); },
    async deleteEverywhere(publicId) {
      if (this.failDeletes) throw new DomainError('caído', 'SERVICE_UNAVAILABLE', { service: 'STORE_APPLICATION_DOCUMENTS' });
      deleted.push(publicId);
      assets.delete(key('raw', publicId));
      assets.delete(key('image', publicId));
    },
  };
}

function fixture({ failEmail = false, disabled = false, noStorage = false } = {}) {
  let now = new Date(NOW);
  const sent = [];
  const events = [];
  const counts = new Map();
  const StoreApplication = collection(() => ({
    isOpen: true, branches: [], employees: [], acceptedLegalTexts: [], submittedAt: null, createdAt: new Date(now), updatedAt: new Date(now),
  }));
  const StoreApplicationVerification = collection();
  const cipher = disabled ? null : createStoreApplicationCipher(randomBytes(32));
  const storage = noStorage ? null : fakeStorage();
  const rateLimitCalls = [];
  const { Query, Mutation } = createStoreApplicationResolvers({
    StoreApplication,
    StoreApplicationVerification,
    cipher,
    enforceRateLimit: async (action, ctx, limit, subject = ctx.ip) => {
      rateLimitCalls.push({ action, limit, subject });
      const key = `${action}:${subject}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count > limit) throw new DomainError('Intenta de nuevo más tarde.', 'RATE_LIMITED', { retryAfterSeconds: 3600 });
    },
    sendEmail: async mail => { if (failEmail) throw new Error('provider down'); sent.push(mail); },
    buildEmail: code => ({ text: `code ${code}`, html: `<p>${code}</p>` }),
    emitEvent: (event, ctx) => events.push({ event, ctx }),
    storage,
    clock: () => new Date(now),
  });
  const ctx = { ip: '203.0.113.7', userAgent: 'tests' };
  const lastCode = () => /code (\d{6})/.exec(sent.at(-1).text)[1];

  async function openDraft(email = APPLICANT_EMAIL) {
    await Mutation.startStoreApplication(null, { email }, ctx);
    await tick();
    return Mutation.verifyStoreApplicationEmail(null, { email, code: lastCode() }, ctx);
  }

  // Pide, sube y confirma un documento; devuelve la vista y el public_id.
  async function upload(token, kind, { branchIndex = null, contentType = 'application/pdf', size = 2048, issuedOn, bytes = size, ...asset } = {}) {
    const ticket = await Mutation.requestStoreApplicationUpload(null, {
      token, kind, branchIndex, contentType, size, issuedOn: issuedOn ?? (kind === 'TAX_STATUS_CERTIFICATE' ? ISSUED_ON : null),
    }, ctx);
    const publicId = storage.put(ticket, { contentType, bytes, ...asset });
    const view = await Mutation.confirmStoreApplicationUpload(null, { token, uploadId: ticket.uploadId }, ctx);
    return { view, publicId, ticket };
  }

  // Todos los documentos obligatorios de la solicitud guardada.
  async function uploadRequired(token) {
    const view = await Query.storeApplicationStatus(null, { token }, ctx);
    for (const slot of view.documents.filter(d => d.required && d.status === 'MISSING')) {
      await upload(token, slot.kind, { branchIndex: slot.branchIndex });
    }
  }

  return {
    Query, Mutation, StoreApplication, StoreApplicationVerification, cipher, sent, events, ctx, lastCode, openDraft,
    storage, rateLimitCalls, upload, uploadRequired,
    advance: ms => { now = new Date(now.getTime() + ms); },
  };
}

const rejects = (promise, code, check = () => {}) => assert.rejects(promise, e => {
  assert.equal(e.extensions?.code, code, `${e.message} ${JSON.stringify(e.extensions)}`);
  check(e.extensions);
  return true;
});

describe('startStoreApplication', () => {
  test('envía un código de 6 dígitos y guarda solo su HMAC, con 15 min y 0 intentos', async () => {
    const f = fixture();
    assert.deepEqual(await f.Mutation.startStoreApplication(null, { email: '  Duena@Frutas.TEST ' }, f.ctx), { accepted: true });
    await tick();
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].to, APPLICANT_EMAIL);
    const [record] = f.StoreApplicationVerification.docs;
    assert.equal(record.email, APPLICANT_EMAIL);
    assert.equal(record.attempts, 0);
    assert.ok(!JSON.stringify(record).includes(f.lastCode()));
    assert.ok(f.cipher.verificationCodeMatches(APPLICANT_EMAIL, f.lastCode(), record.codeHash));
    assert.equal(record.expiresAt.getTime() - NOW.getTime(), STORE_APPLICATION_CONFIG.verificationCodeTtlMs);
    assert.ok(!f.sent[0].idempotencyKey.includes(f.lastCode()));
  });

  test('siempre accepted: correo mal formado o proveedor caído', async () => {
    const f = fixture({ failEmail: true });
    assert.deepEqual(await f.Mutation.startStoreApplication(null, { email: 'no-es-correo' }, f.ctx), { accepted: true });
    assert.equal(f.StoreApplicationVerification.docs.length, 0);
    assert.deepEqual(await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx), { accepted: true });
    await tick();
  });

  test('con un código vigente de menos de 60 s no se genera, no se envía ni se reinician los intentos', async () => {
    const f = fixture();
    await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx);
    await tick();
    const first = f.lastCode();
    const wrong = first === '000000' ? '111111' : '000000';
    await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: wrong }, f.ctx), 'VERIFICATION_CODE_INVALID');
    f.advance(STORE_APPLICATION_CONFIG.verificationResendCooldownMs - 1);
    assert.deepEqual(await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx), { accepted: true });
    await tick();
    assert.equal(f.sent.length, 1);
    assert.equal(f.StoreApplicationVerification.docs[0].attempts, 1);
    assert.ok(f.cipher.verificationCodeMatches(APPLICANT_EMAIL, first, f.StoreApplicationVerification.docs[0].codeHash));
  });

  test('pasados 60 s, un código nuevo reemplaza al anterior y reinicia los intentos', async () => {
    const f = fixture();
    await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx);
    await tick();
    const first = f.lastCode();
    const wrong = first === '000000' ? '111111' : '000000';
    await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: wrong }, f.ctx), 'VERIFICATION_CODE_INVALID');
    f.advance(STORE_APPLICATION_CONFIG.verificationResendCooldownMs);
    await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx);
    await tick();
    assert.equal(f.sent.length, 2);
    assert.equal(f.StoreApplicationVerification.docs.length, 1);
    assert.equal(f.StoreApplicationVerification.docs[0].attempts, 0);
    assert.notEqual(f.sent[0].idempotencyKey, f.sent[1].idempotencyKey, 'una llave de idempotencia aleatoria por envío');
    if (first !== f.lastCode()) {
      await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: first }, f.ctx), 'VERIFICATION_CODE_INVALID');
    }
  });

  test('límite por correo (aunque cambie la IP) y por IP (aunque cambie el correo)', async () => {
    const { startEmail, startIp } = STORE_APPLICATION_CONFIG.rateLimits;
    const f = fixture();
    for (let i = 0; i < startEmail; i += 1) await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, { ip: `198.51.100.${i}` });
    await rejects(f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, { ip: '198.51.100.250' }), 'RATE_LIMITED');

    const g = fixture();
    for (let i = 0; i < startIp; i += 1) await g.Mutation.startStoreApplication(null, { email: `c${i}@x.test` }, g.ctx);
    await rejects(g.Mutation.startStoreApplication(null, { email: 'otro@x.test' }, g.ctx), 'RATE_LIMITED');
    await tick();
  });
});

describe('verifyStoreApplicationEmail', () => {
  test('canjea el código por un token opaco (30 días) y abre un borrador DRAFT', async () => {
    const f = fixture();
    const access = await f.openDraft();
    assert.match(access.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(access.expiresAt.getTime() - NOW.getTime(), STORE_APPLICATION_CONFIG.draftTokenTtlMs);
    const [app] = f.StoreApplication.docs;
    assert.equal(app.status, 'DRAFT');
    assert.equal(app.applicantEmail, APPLICANT_EMAIL);
    assert.notEqual(app.draftTokenHash, access.token);
    assert.ok(!JSON.stringify(app).includes(access.token));
    assert.deepEqual(app.statusHistory.map(h => [h.status, h.actorId, h.reason]), [['DRAFT', null, null]]);
    assert.equal(f.StoreApplicationVerification.docs[0].codeHash, undefined, 'el código es de un solo uso');
    await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: f.lastCode() }, f.ctx), 'VERIFICATION_CODE_INVALID');
  });

  test('código incorrecto: VERIFICATION_CODE_INVALID con intentos restantes; tras 5, VERIFICATION_CODE_EXPIRED', async () => {
    const f = fixture();
    await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx);
    await tick();
    const wrong = f.lastCode() === '000000' ? '111111' : '000000';
    const max = STORE_APPLICATION_CONFIG.verificationCodeMaxAttempts;
    for (let i = 1; i <= max; i += 1) {
      await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: wrong }, f.ctx), 'VERIFICATION_CODE_INVALID', ext => assert.equal(ext.attemptsRemaining, max - i));
    }
    await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: f.lastCode() }, f.ctx), 'VERIFICATION_CODE_EXPIRED');
  });

  test('sin código: VERIFICATION_CODE_INVALID sin attemptsRemaining; código vencido: VERIFICATION_CODE_EXPIRED', async () => {
    const f = fixture();
    await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: '123456' }, f.ctx), 'VERIFICATION_CODE_INVALID', ext => assert.deepEqual(ext, { code: 'VERIFICATION_CODE_INVALID' }));
    await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx);
    await tick();
    f.advance(STORE_APPLICATION_CONFIG.verificationCodeTtlMs);
    await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: f.lastCode() }, f.ctx), 'VERIFICATION_CODE_EXPIRED');
  });

  test('10 códigos incorrectos en 24 h bloquean el correo 24 h (RATE_LIMITED con retryAfterSeconds)', async () => {
    const f = fixture();
    const { maxFailedVerifications, verificationLockoutMs, verificationResendCooldownMs, verificationCodeMaxAttempts } = STORE_APPLICATION_CONFIG;
    let failures = 0;
    let locked;
    while (!locked) {
      f.advance(verificationResendCooldownMs);
      await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, { ip: `198.51.100.${failures}` });
      await tick();
      const wrong = f.lastCode() === '000000' ? '111111' : '000000';
      for (let i = 0; i < verificationCodeMaxAttempts && !locked; i += 1) {
        try {
          await f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: wrong }, { ip: `198.51.100.${failures}` });
        } catch (e) {
          failures += 1;
          if (e.extensions.code === 'RATE_LIMITED') locked = e.extensions;
          else assert.equal(e.extensions.code, 'VERIFICATION_CODE_INVALID');
        }
      }
    }
    assert.equal(failures, maxFailedVerifications);
    assert.equal(locked.retryAfterSeconds, verificationLockoutMs / 1000);
    const [record] = f.StoreApplicationVerification.docs;
    assert.equal(record.codeHash, undefined, 'el código vigente se anula');

    // Bloqueado: start no envía nada; verify responde RATE_LIMITED aunque el código fuera correcto.
    const sentBefore = f.sent.length;
    f.advance(verificationResendCooldownMs);
    assert.deepEqual(await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, { ip: '192.0.2.1' }), { accepted: true });
    await tick();
    assert.equal(f.sent.length, sentBefore);
    await rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: '123456' }, { ip: '192.0.2.1' }), 'RATE_LIMITED');

    // Pasadas 24 h se puede volver a empezar.
    f.advance(verificationLockoutMs);
    const access = await f.openDraft();
    assert.ok(access.token);
  });

  test('si abrir la solicitud falla, el código no se gasta', async () => {
    const f = fixture();
    await f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx);
    await tick();
    const original = f.StoreApplication.findOneAndUpdate.bind(f.StoreApplication);
    f.StoreApplication.findOneAndUpdate = async () => { throw new Error('mongo down'); };
    await assert.rejects(f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: f.lastCode() }, f.ctx), /mongo down/);
    f.StoreApplication.findOneAndUpdate = original;
    const access = await f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: f.lastCode() }, f.ctx);
    assert.ok(access.token);
  });

  test('volver a verificar retoma la misma solicitud abierta y el token anterior deja de servir', async () => {
    const f = fixture();
    const first = await f.openDraft();
    await f.Mutation.saveStoreApplicationDraft(null, { token: first.token, input: { company: { legalName: 'Frutería Éxito' } } }, f.ctx);
    const second = await f.openDraft();
    assert.equal(f.StoreApplication.docs.length, 1);
    await rejects(f.Query.storeApplicationStatus(null, { token: first.token }, f.ctx), 'APPLICATION_TOKEN_INVALID');
    const view = await f.Query.storeApplicationStatus(null, { token: second.token }, f.ctx);
    assert.equal(view.company.legalName, 'Frutería Éxito');
  });
});

describe('borrador, envío y consulta', () => {
  test('token mal formado, desconocido o vencido: APPLICATION_TOKEN_INVALID', async () => {
    const f = fixture();
    await rejects(f.Query.storeApplicationStatus(null, { token: 'x' }, f.ctx), 'APPLICATION_TOKEN_INVALID');
    await rejects(f.Query.storeApplicationStatus(null, { token: 'A'.repeat(43) }, f.ctx), 'APPLICATION_TOKEN_INVALID');
    const { token } = await f.openDraft();
    assert.equal((await f.Query.storeApplicationStatus(null, { token }, f.ctx)).status, 'DRAFT');
    f.advance(STORE_APPLICATION_CONFIG.draftTokenTtlMs);
    await rejects(f.Query.storeApplicationStatus(null, { token }, f.ctx), 'APPLICATION_TOKEN_INVALID');
    await rejects(f.Mutation.saveStoreApplicationDraft(null, { token, input: {} }, f.ctx), 'APPLICATION_TOKEN_INVALID');
  });

  test('guardado por partes: campo por campo en las secciones objeto, null borra', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    const save = input => f.Mutation.saveStoreApplicationDraft(null, { token, input }, f.ctx);
    await save({ company: { personType: 'MORAL', legalName: 'Frutería Éxito' } });
    let view = await save({ company: { rfc: 'EKU9003173C9', tradeName: 'Frutas' } });
    assert.equal(view.company.legalName, 'Frutería Éxito');
    assert.equal(view.company.rfc, 'EKU9003173C9');
    assert.ok(view.documents.some(d => d.kind === 'INCORPORATION_DEED'), 'espacios de persona moral');
    // El RFC guardado se cruza con el personType nuevo.
    await rejects(save({ company: { personType: 'FISICA' } }), 'INVALID_RFC', ext => assert.equal(ext.reason, 'PERSON_TYPE'));
    view = await save({ company: { tradeName: null } });
    assert.equal(view.company.tradeName, undefined);
    assert.equal(view.company.rfc, 'EKU9003173C9');
  });

  test('CLABE e identificación: cifradas en la base, solo los últimos 4 en la respuesta', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    const view = await f.Mutation.saveStoreApplicationDraft(null, { token, input: { bank: bankInput(), legalRepresentative: representativeInput() } }, f.ctx);
    const [stored] = f.StoreApplication.docs;
    const json = JSON.stringify(stored);
    assert.ok(!json.includes('002010077777777771'));
    assert.ok(!json.includes('IDMEX1234567890'));
    const applicationId = String(stored._id);
    assert.equal(f.cipher.decrypt(stored.bank.clabeEncrypted, { applicationId, field: 'bank.clabe' }), '002010077777777771');
    assert.equal(f.cipher.decrypt(stored.legalRepresentative.idDocument.numberEncrypted, { applicationId, field: 'legalRepresentative.idDocument.number' }), 'IDMEX1234567890');
    assert.equal(f.cipher.decrypt(stored.bank.clabeEncrypted, { applicationId: 'otra', field: 'bank.clabe' }), null);
    assert.equal(view.bank.clabeMasked, '**************7771');
    assert.deepEqual(view.bank.resolvedBank, { code: '002', name: 'BANAMEX' });
    assert.equal(view.legalRepresentative.idDocument.numberMasked, '****7890');
    assert.ok(!JSON.stringify(view).includes('IDMEX1234567890'));

    // Cambiar solo el tipo de identificación conserva el número cifrado.
    const again = await f.Mutation.saveStoreApplicationDraft(null, { token, input: { legalRepresentative: { idDocument: { type: 'PASSPORT' } } } }, f.ctx);
    assert.deepEqual(again.legalRepresentative.idDocument, { type: 'PASSPORT', numberMasked: '****7890' });
    // null borra la CLABE.
    const cleared = await f.Mutation.saveStoreApplicationDraft(null, { token, input: { bank: { clabe: null } } }, f.ctx);
    assert.equal(cleared.bank.clabeMasked, null);
    assert.equal(cleared.bank.bankName, 'Banamex');
  });

  test('un error de validación no guarda nada', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    await rejects(f.Mutation.saveStoreApplicationDraft(null, { token, input: { company: { ...companyInput(), rfc: 'XAXX010101000' } } }, f.ctx), 'INVALID_RFC');
    assert.equal(f.StoreApplication.docs[0].company, undefined);
    assert.equal(f.StoreApplication.docs[0].revision, 0);
  });

  test('enviar incompleto: APPLICATION_INCOMPLETE con la lista de campos', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    await f.Mutation.saveStoreApplicationDraft(null, { token, input: { company: companyInput() } }, f.ctx);
    await rejects(f.Mutation.submitStoreApplication(null, { token }, f.ctx), 'APPLICATION_INCOMPLETE', ({ fields }) => {
      assert.ok(fields.includes('legalRepresentative.curp'));
      assert.ok(fields.includes('branches'));
      assert.ok(!fields.some(field => field.startsWith('company.')));
    });
    assert.equal(f.events.length, 0);
  });

  test('envío completo: SUBMITTED, IP y user-agent, historial y evento con solo el id; después ya no se edita', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    await f.Mutation.saveStoreApplicationDraft(null, { token, input: fullInput() }, f.ctx);
    await f.uploadRequired(token);
    const view = await f.Mutation.submitStoreApplication(null, { token }, f.ctx);
    assert.equal(view.status, 'SUBMITTED');
    assert.equal(view.editable, false);
    assert.deepEqual(view.statusHistory.map(h => h.status), ['DRAFT', 'SUBMITTED']);
    const [stored] = f.StoreApplication.docs;
    assert.equal(stored.submittedFromIp, f.ctx.ip);
    assert.equal(stored.submittedUserAgent, 'tests');
    assert.equal(stored.isOpen, true);

    assert.equal(f.events.length, 1);
    const { event } = f.events[0];
    assert.equal(event.type, 'STORE_APPLICATION_SUBMITTED');
    assert.equal(event.category, 'ADMIN');
    assert.equal(String(event.targetId), String(stored._id));
    const json = JSON.stringify(event);
    for (const secret of ['EKU9003173C9', 'HEGG560427MVZRRL04', '002010077777777771', APPLICANT_EMAIL]) assert.ok(!json.includes(secret), secret);

    await rejects(f.Mutation.saveStoreApplicationDraft(null, { token, input: { company: { tradeName: 'Otra' } } }, f.ctx), 'APPLICATION_NOT_EDITABLE', ext => assert.equal(ext.status, 'SUBMITTED'));
    await rejects(f.Mutation.submitStoreApplication(null, { token }, f.ctx), 'APPLICATION_NOT_EDITABLE');
    // La consulta sigue sirviendo con el mismo token.
    assert.equal((await f.Query.storeApplicationStatus(null, { token }, f.ctx)).status, 'SUBMITTED');
  });

  test('CHANGES_REQUESTED se edita y se vuelve a enviar; el motivo del revisor se ve en el historial', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    await f.Mutation.saveStoreApplicationDraft(null, { token, input: fullInput() }, f.ctx);
    await f.uploadRequired(token);
    await f.Mutation.submitStoreApplication(null, { token }, f.ctx);
    // Lo que hará la revisión (PIC-146).
    const [stored] = f.StoreApplication.docs;
    stored.status = 'CHANGES_REQUESTED';
    stored.statusHistory.push({ status: 'IN_REVIEW', at: NOW, actorId: 'admin1', reason: null }, { status: 'CHANGES_REQUESTED', at: NOW, actorId: 'admin1', reason: 'Falta el número interior' });
    const edited = await f.Mutation.saveStoreApplicationDraft(null, { token, input: { company: { fiscalAddress: { ...companyInput().fiscalAddress, interiorNumber: '4B' } } } }, f.ctx);
    assert.equal(edited.statusHistory.at(-1).reason, 'Falta el número interior');
    assert.ok(!('actorId' in edited.statusHistory.at(-1)));
    const resubmitted = await f.Mutation.submitStoreApplication(null, { token }, f.ctx);
    assert.equal(resubmitted.status, 'SUBMITTED');
    assert.equal(f.events.length, 2);
  });

  test('una escritura concurrente entre la lectura y el guardado se reintenta sobre la revisión nueva', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    const original = f.StoreApplication.updateOne.bind(f.StoreApplication);
    let raced = false;
    f.StoreApplication.updateOne = async (filter, update) => {
      if (!raced) { raced = true; f.StoreApplication.docs[0].revision += 1; }
      return original(filter, update);
    };
    const view = await f.Mutation.saveStoreApplicationDraft(null, { token, input: { company: { legalName: 'Frutería Éxito' } } }, f.ctx);
    assert.equal(view.company.legalName, 'Frutería Éxito');
    assert.equal(f.StoreApplication.docs[0].revision, 2);
  });
});

describe('función desactivada, nulls y sucursales', () => {
  test('sin llave de cifrado las 5 operaciones responden SERVICE_UNAVAILABLE (STORE_APPLICATION)', async () => {
    const f = fixture({ disabled: true });
    const token = 'A'.repeat(43);
    const calls = [
      f.Mutation.startStoreApplication(null, { email: APPLICANT_EMAIL }, f.ctx),
      f.Mutation.verifyStoreApplicationEmail(null, { email: APPLICANT_EMAIL, code: '123456' }, f.ctx),
      f.Mutation.saveStoreApplicationDraft(null, { token, input: {} }, f.ctx),
      f.Mutation.submitStoreApplication(null, { token }, f.ctx),
      f.Query.storeApplicationStatus(null, { token }, f.ctx),
    ];
    for (const call of calls) {
      await rejects(call, 'SERVICE_UNAVAILABLE', ext => assert.deepEqual(ext, { code: 'SERVICE_UNAVAILABLE', service: 'STORE_APPLICATION' }));
    }
    assert.equal(f.StoreApplicationVerification.docs.length, 0);
  });

  test('null borra sin guardar null; los hijos objeto se mezclan un nivel', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    const save = input => f.Mutation.saveStoreApplicationDraft(null, { token, input }, f.ctx);
    await save({ company: companyInput() });
    const view = await save({ company: { fiscalAddress: { postalCode: '06700', exteriorNumber: null }, incorporationDeed: { notaryNumber: '' } } });
    assert.equal(view.company.fiscalAddress.street, 'Av. Reforma');
    assert.equal(view.company.fiscalAddress.postalCode, '06700');
    assert.ok(!('exteriorNumber' in view.company.fiscalAddress));
    assert.equal(view.company.incorporationDeed.deedNumber, '1234');
    const hasNull = value => value === null || (typeof value === 'object' && value !== null && !(value instanceof Date) && Object.values(value).some(hasNull));
    const [stored] = f.StoreApplication.docs;
    assert.ok(!hasNull({ company: stored.company, branches: stored.branches, employees: stored.employees }));
    // La identificación: cambiar solo el número lo vuelve a cifrar y conserva el tipo; null lo borra.
    await save({ legalRepresentative: representativeInput() });
    const renumbered = await save({ legalRepresentative: { idDocument: { number: 'ABC123456' } } });
    assert.deepEqual(renumbered.legalRepresentative.idDocument, { type: 'INE', numberMasked: '****3456' });
    const cleared = await save({ legalRepresentative: { idDocument: { number: null } } });
    assert.deepEqual(cleared.legalRepresentative.idDocument, { type: 'INE', numberMasked: null });
  });

  test('al quitar sucursales, los empleados pierden esos índices y la respuesta lo avisa', async () => {
    const f = fixture();
    const { token } = await f.openDraft();
    const save = input => f.Mutation.saveStoreApplicationDraft(null, { token, input }, f.ctx);
    const employees = [
      { name: 'Ana', email: 'ana@x.test', role: 'STAFF', branchIndexes: [0, 1] },
      { name: 'Beto', email: 'beto@x.test', role: 'STAFF', branchIndexes: [0] },
    ];
    const first = await save({ branches: [branchInput(), branchInput()], employees });
    assert.deepEqual(first.warnings, []);
    const second = await save({ branches: [branchInput()] });
    assert.deepEqual(second.warnings, [{ code: 'EMPLOYEE_BRANCHES_PRUNED', field: 'employees[0].branchIndexes' }]);
    assert.deepEqual(second.employees.map(e => e.branchIndexes), [[0], [0]]);
    assert.deepEqual((await f.Query.storeApplicationStatus(null, { token }, f.ctx)).warnings, []);
  });
});

describe('documentos de la solicitud (PIC-145)', () => {
  const MB = 1024 * 1024;
  async function draftWith(f, input = fullInput()) {
    const { token } = await f.openDraft();
    await f.Mutation.saveStoreApplicationDraft(null, { token, input }, f.ctx);
    return token;
  }
  const request = (f, args) => f.Mutation.requestStoreApplicationUpload(null, { contentType: 'application/pdf', size: 2048, ...args }, f.ctx);

  test('el permiso de carga: privado, public_id aleatorio en la carpeta privada, 10 minutos', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const ticket = await request(f, { token, kind: 'ID_FRONT', contentType: 'image/jpeg', size: 3 * MB });
    assert.equal(ticket.maxBytes, 10 * MB);
    assert.equal(new Date(ticket.expiresAt).getTime() - NOW.getTime(), 10 * 60_000);
    const fields = Object.fromEntries(ticket.fields.map(({ name, value }) => [name, value]));
    assert.equal(fields.type, 'authenticated');
    assert.ok(ticket.fields.every(({ value }) => typeof value === 'string'));
    const [pending] = f.StoreApplication.docs[0].pendingUploads;
    assert.equal(pending.uploadId, ticket.uploadId);
    assert.equal(pending.resourceType, 'image');
    assert.match(pending.publicId, /^pickaroo\/private\/store-applications\/[0-9a-f]{32}$/);
    const pdf = await request(f, { token, kind: 'BANK_STATEMENT' });
    assert.match(f.StoreApplication.docs[0].pendingUploads.find(u => u.uploadId === pdf.uploadId).publicId, /^pickaroo\/private\/store-applications\/[0-9a-f]{32}\.pdf$/);
    assert.notEqual(pdf.uploadId, ticket.uploadId);
  });

  test('tipo, tamaño, sucursal, tipo de persona y fecha de la constancia se validan con violations', async () => {
    const f = fixture();
    const token = await draftWith(f);
    await rejects(request(f, { token, kind: 'ID_FRONT', contentType: 'image/gif' }), 'INVALID_DOCUMENT_TYPE', ext => {
      assert.deepEqual(ext.allowed, ['application/pdf', 'image/jpeg', 'image/png']);
      assert.deepEqual(ext.violations, [{ field: 'contentType', rule: 'INVALID_DOCUMENT_TYPE' }]);
    });
    await rejects(request(f, { token, kind: 'ID_FRONT', size: 10 * MB + 1 }), 'DOCUMENT_TOO_LARGE', ext => assert.equal(ext.maxBytes, 10 * MB));
    await rejects(request(f, { token, kind: 'ID_FRONT', size: 0 }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_SIZE'));
    await rejects(request(f, { token, kind: 'SANITARY_PERMIT' }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_BRANCH_INDEX'));
    await rejects(request(f, { token, kind: 'SANITARY_PERMIT', branchIndex: 1 }), 'VALIDATION_ERROR', ext => assert.equal(ext.field, 'branchIndex'));
    await rejects(request(f, { token, kind: 'ID_FRONT', branchIndex: 0 }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_BRANCH_INDEX'));
    await rejects(request(f, { token, kind: 'TAX_STATUS_CERTIFICATE' }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'issuedOn', rule: 'REQUIRED' }]));
    await rejects(request(f, { token, kind: 'TAX_STATUS_CERTIFICATE', issuedOn: '2026-08-01' }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'DOCUMENT_EXPIRED'));
    await rejects(request(f, { token, kind: 'TAX_STATUS_CERTIFICATE', issuedOn: '2026-12-09' }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_DATE'));
    assert.equal((f.StoreApplication.docs[0].pendingUploads ?? []).length, 0);

    // Persona física: acta y poder no aplican.
    const g = fixture();
    const fisica = await draftWith(g, { company: { personType: 'FISICA' } });
    await rejects(request(g, { token: fisica, kind: 'INCORPORATION_DEED' }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'kind', rule: 'DOCUMENT_NOT_APPLICABLE' }]));
  });

  test('confirmar: el espacio queda UPLOADED con tamaño y fecha, sin public_id en la respuesta; un solo uso', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const { view, publicId, ticket } = await f.upload(token, 'TAX_STATUS_CERTIFICATE', { size: 4096 });
    const slot = view.documents.find(d => d.kind === 'TAX_STATUS_CERTIFICATE');
    assert.deepEqual(slot, {
      kind: 'TAX_STATUS_CERTIFICATE', branchIndex: null, status: 'UPLOADED', required: true,
      contentType: 'application/pdf', bytes: 4096, issuedOn: ISSUED_ON, uploadedAt: NOW,
    });
    assert.ok(!JSON.stringify(view).includes(publicId));
    assert.ok(!JSON.stringify(view).includes('pickaroo/private'));
    const stored = f.StoreApplication.docs[0];
    assert.equal(stored.documents.find(d => d.kind === 'TAX_STATUS_CERTIFICATE').publicId, publicId);
    assert.deepEqual(stored.pendingUploads, []);
    await rejects(f.Mutation.confirmStoreApplicationUpload(null, { token, uploadId: ticket.uploadId }, f.ctx), 'UPLOAD_NOT_FOUND');
    // Permiso de sucursal.
    const permit = await f.upload(token, 'SANITARY_PERMIT', { branchIndex: 0, contentType: 'image/png', size: 900 });
    assert.equal(permit.view.documents.find(d => d.kind === 'SANITARY_PERMIT' && d.branchIndex === 0).contentType, 'image/png');
  });

  test('confirmar después de 10 minutos: UPLOAD_NOT_FOUND', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const ticket = await request(f, { token, kind: 'BANK_STATEMENT' });
    f.storage.put(ticket, { bytes: 2048 });
    f.advance(10 * 60_000 + 1);
    await rejects(f.Mutation.confirmStoreApplicationUpload(null, { token, uploadId: ticket.uploadId }, f.ctx), 'UPLOAD_NOT_FOUND');
    await rejects(f.Mutation.confirmStoreApplicationUpload(null, { token, uploadId: 'otro' }, f.ctx), 'UPLOAD_NOT_FOUND');
  });

  test('NOT_UPLOADED deja la carga vigente: se confirma al llegar el archivo', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const ticket = await request(f, { token, kind: 'BANK_STATEMENT' });
    const confirm = () => f.Mutation.confirmStoreApplicationUpload(null, { token, uploadId: ticket.uploadId }, f.ctx);
    await rejects(confirm(), 'UPLOAD_VERIFICATION_FAILED', ext => assert.deepEqual(ext, { code: 'UPLOAD_VERIFICATION_FAILED', reason: 'NOT_UPLOADED' }));
    assert.equal(f.StoreApplication.docs[0].pendingUploads.length, 1);
    assert.deepEqual(f.StoreApplication.docs[0].discardedAssets ?? [], []);
    f.storage.put(ticket, { bytes: 2048 });
    const view = await confirm();
    assert.equal(view.documents.find(d => d.kind === 'BANK_STATEMENT').status, 'UPLOADED');
  });

  test('un archivo que no coincide se descarta: SIZE, FORMAT, TYPE (también con el otro tipo de recurso) y CONTENT_MISMATCH', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const confirm = uploadId => f.Mutation.confirmStoreApplicationUpload(null, { token, uploadId }, f.ctx);

    const bigger = await request(f, { token, kind: 'BANK_STATEMENT', size: 2048 });
    const biggerId = f.storage.put(bigger, { bytes: 2049 });
    await rejects(confirm(bigger.uploadId), 'UPLOAD_VERIFICATION_FAILED', ext => assert.equal(ext.reason, 'SIZE_MISMATCH'));
    assert.ok(f.storage.deleted.includes(biggerId));
    assert.ok(!f.storage.has(biggerId));

    const jpeg = await request(f, { token, kind: 'ID_FRONT', contentType: 'image/jpeg' });
    f.storage.put(jpeg, { contentType: 'image/jpeg', bytes: 2048, format: 'png' });
    await rejects(confirm(jpeg.uploadId), 'UPLOAD_VERIFICATION_FAILED', ext => assert.equal(ext.reason, 'FORMAT_MISMATCH'));

    const publicUpload = await request(f, { token, kind: 'ID_BACK' });
    f.storage.put(publicUpload, { bytes: 2048, type: 'upload' });
    await rejects(confirm(publicUpload.uploadId), 'UPLOAD_VERIFICATION_FAILED', ext => assert.equal(ext.reason, 'TYPE_MISMATCH'));

    // La firma de una imagen usada en /raw/upload: el archivo aparece como raw y se borra.
    const wrongType = await request(f, { token, kind: 'ID_BACK', contentType: 'image/png' });
    const wrongId = f.storage.put(wrongType, { contentType: 'image/png', bytes: 2048, resourceType: 'raw' });
    await rejects(confirm(wrongType.uploadId), 'UPLOAD_VERIFICATION_FAILED', ext => assert.equal(ext.reason, 'TYPE_MISMATCH'));
    assert.ok(!f.storage.has(wrongId));

    // Un "PDF" que no empieza con %PDF-.
    const fake = await request(f, { token, kind: 'TAX_STATUS_CERTIFICATE', issuedOn: ISSUED_ON });
    const fakeId = f.storage.put(fake, { bytes: 2048, content: 'MZ\x90\x00 not a pdf' });
    await rejects(confirm(fake.uploadId), 'UPLOAD_VERIFICATION_FAILED', ext => assert.equal(ext.reason, 'CONTENT_MISMATCH'));
    assert.ok(!f.storage.has(fakeId));

    const stored = f.StoreApplication.docs[0];
    assert.deepEqual(stored.pendingUploads, []);
    assert.ok(stored.documents.every(d => d.status === 'MISSING'));
    // Descartados con su ventana de firma (se vuelven a borrar al cerrarse); nada se perdió.
    assert.deepEqual(stored.discardedAssets.map(d => d.publicId).sort(), [biggerId, fakeId, wrongId, ...[jpeg, publicUpload].map(t => t.fields.find(x => x.name === 'public_id').value)].sort());
    assert.ok(stored.discardedAssets.every(d => d.notBefore.getTime() === NOW.getTime() + 65 * 60_000));
    await rejects(confirm(bigger.uploadId), 'UPLOAD_NOT_FOUND');
  });

  test('reemplazar un documento borra el archivo anterior; quitarlo lo vuelve MISSING y lo borra', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const first = await f.upload(token, 'ID_FRONT');
    const second = await f.upload(token, 'ID_FRONT', { size: 5000 });
    assert.notEqual(first.publicId, second.publicId);
    assert.deepEqual(f.storage.deleted, [first.publicId]);
    assert.equal(second.view.documents.find(d => d.kind === 'ID_FRONT').bytes, 5000);

    const removed = await f.Mutation.removeStoreApplicationDocument(null, { token, kind: 'ID_FRONT' }, f.ctx);
    assert.deepEqual(removed.documents.find(d => d.kind === 'ID_FRONT'), {
      kind: 'ID_FRONT', branchIndex: null, status: 'MISSING', required: true, contentType: null, bytes: null, issuedOn: null, uploadedAt: null,
    });
    assert.deepEqual(f.storage.deleted, [first.publicId, second.publicId]);
    assert.ok(!f.StoreApplication.docs[0].documents.find(d => d.kind === 'ID_FRONT').publicId);
    // Quitar uno que falta no hace nada.
    const again = await f.Mutation.removeStoreApplicationDocument(null, { token, kind: 'ID_FRONT' }, f.ctx);
    assert.equal(again.documents.find(d => d.kind === 'ID_FRONT').status, 'MISSING');
    assert.equal(f.storage.deleted.length, 2);
  });

  test('si el borrado en Cloudinary falla, el archivo queda en discardedAssets para la retención', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const { publicId } = await f.upload(token, 'BANK_STATEMENT');
    f.storage.failDeletes = true;
    const view = await f.Mutation.removeStoreApplicationDocument(null, { token, kind: 'BANK_STATEMENT' }, f.ctx);
    assert.equal(view.documents.find(d => d.kind === 'BANK_STATEMENT').status, 'MISSING');
    assert.deepEqual(f.StoreApplication.docs[0].discardedAssets, [{ publicId, resourceType: 'raw', notBefore: new Date(NOW.getTime() + 65 * 60_000) }]);
  });

  test('un descartado cuya ventana de firma ya cerró se quita de discardedAssets al borrarse', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const { publicId } = await f.upload(token, 'BANK_STATEMENT');
    f.advance(66 * 60_000);
    await f.Mutation.removeStoreApplicationDocument(null, { token, kind: 'BANK_STATEMENT' }, f.ctx);
    assert.deepEqual(f.storage.deleted, [publicId]);
    assert.deepEqual(f.StoreApplication.docs[0].discardedAssets, []);
  });

  test('cambiar a persona física o quitar sucursales borra los archivos de los espacios que desaparecen', async () => {
    const f = fixture();
    const token = await draftWith(f, { ...fullInput(), branches: [branchInput(), branchInput()] });
    const deed = await f.upload(token, 'INCORPORATION_DEED');
    const permit = await f.upload(token, 'SANITARY_PERMIT', { branchIndex: 1 });
    const bank = await f.upload(token, 'BANK_STATEMENT');
    const view = await f.Mutation.saveStoreApplicationDraft(null, {
      token, input: { company: { personType: 'FISICA', rfc: 'GODE561231GR8', taxRegime: '612' }, branches: [branchInput()] },
    }, f.ctx);
    assert.deepEqual(f.storage.deleted.sort(), [deed.publicId, permit.publicId].sort());
    assert.deepEqual(view.warnings, [
      { code: 'DOCUMENTS_DROPPED', field: 'documents.INCORPORATION_DEED' },
      { code: 'DOCUMENTS_DROPPED', field: 'documents.SANITARY_PERMIT[1]' },
    ]);
    assert.deepEqual(f.StoreApplication.docs[0].discardedAssets.map(d => d.publicId).sort(), [deed.publicId, permit.publicId].sort());
    assert.ok(!view.documents.some(d => d.kind === 'INCORPORATION_DEED' || d.branchIndex === 1));
    assert.equal(view.documents.find(d => d.kind === 'BANK_STATEMENT').status, 'UPLOADED');
    assert.ok(f.storage.has(bank.publicId));
  });

  test('confirmar una carga cuyo espacio ya no existe la descarta con el error de validación', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const ticket = await request(f, { token, kind: 'POWER_OF_ATTORNEY' });
    const publicId = f.storage.put(ticket, { bytes: 2048 });
    await f.Mutation.saveStoreApplicationDraft(null, { token, input: { company: { personType: 'FISICA', rfc: 'GODE561231GR8', taxRegime: '612' } } }, f.ctx);
    await rejects(f.Mutation.confirmStoreApplicationUpload(null, { token, uploadId: ticket.uploadId }, f.ctx), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'DOCUMENT_NOT_APPLICABLE'));
    assert.deepEqual(f.storage.deleted, [publicId]);
    assert.deepEqual(f.StoreApplication.docs[0].pendingUploads, []);
  });

  test('enviar exige los documentos obligatorios; el comprobante de domicilio de sucursal es opcional y el reverso no aplica al pasaporte', async () => {
    const f = fixture();
    const token = await draftWith(f);
    await rejects(f.Mutation.submitStoreApplication(null, { token }, f.ctx), 'APPLICATION_INCOMPLETE', ({ fields }) => {
      assert.deepEqual(fields, [
        'documents.TAX_STATUS_CERTIFICATE', 'documents.ID_FRONT', 'documents.ID_BACK', 'documents.BANK_STATEMENT',
        'documents.INCORPORATION_DEED', 'documents.POWER_OF_ATTORNEY', 'documents.SANITARY_PERMIT[0]',
      ]);
    });
    await f.Mutation.saveStoreApplicationDraft(null, { token, input: { legalRepresentative: { idDocument: { type: 'PASSPORT' } } } }, f.ctx);
    await rejects(f.Mutation.submitStoreApplication(null, { token }, f.ctx), 'APPLICATION_INCOMPLETE', ({ fields }) => assert.ok(!fields.includes('documents.ID_BACK')));
    await f.uploadRequired(token);
    assert.equal((await f.Mutation.submitStoreApplication(null, { token }, f.ctx)).status, 'SUBMITTED');
    // Ya enviada: no se cargan ni quitan documentos.
    await rejects(request(f, { token, kind: 'ID_BACK' }), 'APPLICATION_NOT_EDITABLE');
    await rejects(f.Mutation.removeStoreApplicationDocument(null, { token, kind: 'ID_FRONT' }, f.ctx), 'APPLICATION_NOT_EDITABLE');
  });

  test('límites: la carga cuenta por IP y por token (solo su hash); confirmar y quitar, por IP', async () => {
    const f = fixture();
    const token = await draftWith(f);
    await f.upload(token, 'ID_FRONT');
    await f.Mutation.removeStoreApplicationDocument(null, { token, kind: 'ID_FRONT' }, f.ctx);
    const calls = f.rateLimitCalls.filter(c => /upload|confirm|remove/.test(c.action));
    assert.deepEqual(calls.map(c => [c.action, c.limit]), [
      ['store-application-upload', STORE_APPLICATION_CONFIG.rateLimits.uploadIp],
      ['store-application-upload-token', STORE_APPLICATION_CONFIG.rateLimits.uploadToken],
      ['store-application-confirm', STORE_APPLICATION_CONFIG.rateLimits.confirmIp],
      ['store-application-confirm-token', STORE_APPLICATION_CONFIG.rateLimits.confirmToken],
      ['store-application-remove', STORE_APPLICATION_CONFIG.rateLimits.removeIp],
      ['store-application-remove-token', STORE_APPLICATION_CONFIG.rateLimits.removeToken],
    ]);
    for (const call of calls.filter(c => c.action.endsWith('-token'))) {
      assert.notEqual(call.subject, token);
      assert.match(call.subject, /^[0-9a-f]{64}$/);
    }
  });

  test('las cargas pendientes vencidas pasan a discardedAssets hasta que cierre la ventana de su firma', async () => {
    const f = fixture();
    const token = await draftWith(f);
    const old = await request(f, { token, kind: 'ID_FRONT' });
    const oldId = f.storage.put(old, { bytes: 2048 });
    f.advance(11 * 60_000);
    await request(f, { token, kind: 'ID_FRONT' });
    const stored = f.StoreApplication.docs[0];
    assert.equal(stored.pendingUploads.length, 1);
    assert.deepEqual(stored.discardedAssets, [{ publicId: oldId, resourceType: 'raw', notBefore: new Date(NOW.getTime() + 65 * 60_000) }]);
    assert.deepEqual(f.storage.deleted, []); // lo borra la retención a partir de notBefore
  });

  test('sin Cloudinary las tres operaciones responden SERVICE_UNAVAILABLE (STORE_APPLICATION_DOCUMENTS); el resto sigue', async () => {
    const f = fixture({ noStorage: true });
    const token = await draftWith(f);
    const calls = [
      request(f, { token, kind: 'ID_FRONT' }),
      f.Mutation.confirmStoreApplicationUpload(null, { token, uploadId: 'x' }, f.ctx),
      f.Mutation.removeStoreApplicationDocument(null, { token, kind: 'ID_FRONT' }, f.ctx),
    ];
    for (const call of calls) {
      await rejects(call, 'SERVICE_UNAVAILABLE', ext => assert.deepEqual(ext, { code: 'SERVICE_UNAVAILABLE', service: 'STORE_APPLICATION_DOCUMENTS' }));
    }
    assert.equal((await f.Query.storeApplicationStatus(null, { token }, f.ctx)).status, 'DRAFT');
  });
});
