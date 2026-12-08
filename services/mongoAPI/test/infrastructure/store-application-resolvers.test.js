// Flujo público de alta de tienda (infrastructure/store-application-resolvers.js) con
// MongoDB, Redis y correo simulados: código por correo, canje por token, borrador por
// partes, envío, consulta enmascarada, límites, vencimientos y evento de auditoría.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DomainError } from '../../src/domain/errors.js';
import { createStoreApplicationResolvers } from '../../src/infrastructure/store-application-resolvers.js';
import { createStoreApplicationCipher } from '../../src/infrastructure/store-application-crypto.js';
import { STORE_APPLICATION_CONFIG } from '../../src/domain/store-application-config.js';
import { APPLICANT_EMAIL, NOW, bankInput, branchInput, companyInput, fullInput, representativeInput } from '../support/store-application-fixture.js';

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
  for (const [k, v] of Object.entries(update.$push ?? {})) doc[k] = [...(doc[k] ?? []), clone(v)];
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

function fixture({ failEmail = false, disabled = false } = {}) {
  let now = new Date(NOW);
  const sent = [];
  const events = [];
  const counts = new Map();
  const StoreApplication = collection(() => ({
    isOpen: true, branches: [], employees: [], acceptedLegalTexts: [], submittedAt: null, createdAt: new Date(now), updatedAt: new Date(now),
  }));
  const StoreApplicationVerification = collection();
  const cipher = disabled ? null : createStoreApplicationCipher(randomBytes(32));
  const { Query, Mutation } = createStoreApplicationResolvers({
    StoreApplication,
    StoreApplicationVerification,
    cipher,
    enforceRateLimit: async (action, ctx, limit, subject = ctx.ip) => {
      const key = `${action}:${subject}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count > limit) throw new DomainError('Intenta de nuevo más tarde.', 'RATE_LIMITED', { retryAfterSeconds: 3600 });
    },
    sendEmail: async mail => { if (failEmail) throw new Error('provider down'); sent.push(mail); },
    buildEmail: code => ({ text: `code ${code}`, html: `<p>${code}</p>` }),
    emitEvent: (event, ctx) => events.push({ event, ctx }),
    clock: () => new Date(now),
  });
  const ctx = { ip: '203.0.113.7', userAgent: 'tests' };
  const lastCode = () => /code (\d{6})/.exec(sent.at(-1).text)[1];

  async function openDraft(email = APPLICANT_EMAIL) {
    await Mutation.startStoreApplication(null, { email }, ctx);
    await tick();
    return Mutation.verifyStoreApplicationEmail(null, { email, code: lastCode() }, ctx);
  }

  return {
    Query, Mutation, StoreApplication, StoreApplicationVerification, cipher, sent, events, ctx, lastCode, openDraft,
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
