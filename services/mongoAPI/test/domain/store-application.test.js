// Reglas de la solicitud de alta de tienda (domain/store-application.js): estados y
// transiciones, código y token, enmascarado, validación del borrador (solo lo presente)
// frente a la del envío (todo lo obligatorio), consentimientos y espacios de documentos.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DomainError } from '../../src/domain/errors.js';
import {
  APPLICATION_STATUSES, APPLICATION_TRANSITIONS, applicationView, applyConsents, assertApplicationEditable,
  assertApplicationTransition, assertSubmittable, assertValidDraft, canApplicationTransition, createDraftToken,
  createVerificationCode, documentSlots, draftTokenExpiresAt, employeeForStorage, hashDraftToken, isDraftTokenLive,
  isWellFormedDraftToken, isWellFormedVerificationCode, maskLast4, mergeSection, missingFields, normalizeApplicationInput, pruneEmployeeBranches, withoutNulls,
  verificationCodeExpiresAt,
} from '../../src/domain/store-application.js';
import { STORE_APPLICATION_CONFIG } from '../../src/domain/store-application-config.js';
import { LEGAL_DOCUMENTS, LEGAL_DOCUMENT_KINDS } from '../../src/domain/legal-documents.js';
import {
  APPLICANT_EMAIL, NOW, bankInput, branchInput, companyInput, consentsInput, employeesInput, fullInput, representativeInput, uploadedDocuments,
} from '../support/store-application-fixture.js';

const MORAL_DOCUMENTS = await uploadedDocuments('MORAL', 1);

const expectError = (fn, code, check = () => {}) => assert.throws(fn, e => {
  assert.ok(e instanceof DomainError, `debe ser DomainError: ${e?.message}`);
  assert.equal(e.extensions.code, code, JSON.stringify(e.extensions));
  check(e.extensions);
  return true;
});

const draft = (input, options = {}) => assertValidDraft(normalizeApplicationInput(input), { applicantEmail: APPLICANT_EMAIL, now: NOW, ...options });

// Solicitud guardada completa (lo que escriben los resolvers: secretos cifrados + últimos 4).
function storedApplication(overrides = {}) {
  const s = normalizeApplicationInput(fullInput());
  const { idDocument, ...rep } = s.legalRepresentative;
  const { clabe, ...bank } = s.bank;
  return {
    _id: 'app1',
    applicantEmail: APPLICANT_EMAIL,
    status: 'DRAFT',
    statusHistory: [{ status: 'DRAFT', at: NOW, actorId: null, reason: null }],
    company: s.company,
    legalRepresentative: { ...rep, idDocument: { type: idDocument.type, numberEncrypted: 'v1.x', numberLast4: idDocument.number.slice(-4) } },
    branches: s.branches,
    bank: { ...bank, clabeEncrypted: 'v1.y', clabeLast4: clabe.slice(-4), bankCode: clabe.slice(0, 3) },
    employees: s.employees.map(employeeForStorage),
    acceptedLegalTexts: applyConsents([], s.consents, NOW),
    documents: structuredClone(MORAL_DOCUMENTS),
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('estados y transiciones', () => {
  test('la tabla cubre todos los estados y solo apunta a estados existentes', () => {
    assert.deepEqual(Object.keys(APPLICATION_TRANSITIONS).sort(), [...APPLICATION_STATUSES].sort());
    for (const targets of Object.values(APPLICATION_TRANSITIONS)) for (const t of targets) assert.ok(APPLICATION_STATUSES.includes(t));
  });

  test('DRAFT → SUBMITTED → IN_REVIEW → CHANGES_REQUESTED → SUBMITTED … → APPROVED | REJECTED', () => {
    for (const [from, to] of [['DRAFT', 'SUBMITTED'], ['SUBMITTED', 'IN_REVIEW'], ['IN_REVIEW', 'CHANGES_REQUESTED'],
      ['CHANGES_REQUESTED', 'SUBMITTED'], ['IN_REVIEW', 'APPROVED'], ['IN_REVIEW', 'REJECTED']]) {
      assert.ok(canApplicationTransition(from, to), `${from} → ${to}`);
      assert.doesNotThrow(() => assertApplicationTransition(from, to));
    }
  });

  test('las transiciones no previstas se rechazan con INVALID_STATUS_TRANSITION', () => {
    for (const [from, to] of [['DRAFT', 'APPROVED'], ['SUBMITTED', 'APPROVED'], ['APPROVED', 'SUBMITTED'], ['REJECTED', 'DRAFT'], ['DRAFT', 'DRAFT']]) {
      assert.ok(!canApplicationTransition(from, to));
      expectError(() => assertApplicationTransition(from, to), 'INVALID_STATUS_TRANSITION', ext => assert.deepEqual(ext, { code: 'INVALID_STATUS_TRANSITION', from, to }));
    }
  });

  test('solo DRAFT y CHANGES_REQUESTED se editan (APPLICATION_NOT_EDITABLE con status)', () => {
    assert.doesNotThrow(() => assertApplicationEditable('DRAFT'));
    assert.doesNotThrow(() => assertApplicationEditable('CHANGES_REQUESTED'));
    for (const status of ['SUBMITTED', 'IN_REVIEW', 'APPROVED', 'REJECTED']) {
      expectError(() => assertApplicationEditable(status), 'APPLICATION_NOT_EDITABLE', ext => assert.equal(ext.status, status));
    }
  });
});

describe('código de verificación y token del borrador', () => {
  test('código de 6 dígitos con ceros a la izquierda', () => {
    for (let i = 0; i < 50; i += 1) assert.ok(isWellFormedVerificationCode(createVerificationCode()));
    assert.ok(!isWellFormedVerificationCode('12345'));
    assert.ok(!isWellFormedVerificationCode('12345a'));
    assert.ok(!isWellFormedVerificationCode(123456));
  });

  test('token opaco de 256 bits; se guarda solo su SHA-256', () => {
    const token = createDraftToken();
    assert.ok(isWellFormedDraftToken(token));
    assert.notEqual(createDraftToken(), token);
    assert.match(hashDraftToken(token), /^[0-9a-f]{64}$/);
    assert.notEqual(hashDraftToken(token), token);
    assert.equal(hashDraftToken(token), hashDraftToken(token));
    assert.ok(!isWellFormedDraftToken('corto'));
  });

  test('vencimientos: código 15 min, token 30 días; el token vencido deja de servir', () => {
    assert.equal(verificationCodeExpiresAt(NOW).getTime() - NOW.getTime(), 15 * 60_000);
    const expiresAt = draftTokenExpiresAt(NOW);
    assert.equal(expiresAt.getTime() - NOW.getTime(), 30 * 24 * 3600_000);
    assert.ok(isDraftTokenLive({ draftTokenExpiresAt: expiresAt }, NOW));
    assert.ok(!isDraftTokenLive({ draftTokenExpiresAt: expiresAt }, expiresAt));
    assert.ok(!isDraftTokenLive(null, NOW));
  });
});

describe('enmascarado', () => {
  test('solo los últimos 4', () => {
    assert.equal(maskLast4('7771', 18), '**************7771');
    assert.equal(maskLast4('7890'), '****7890');
    assert.equal(maskLast4(null), null);
  });

  test('la vista nunca lleva la CLABE ni el número de identificación', () => {
    const view = applicationView(storedApplication());
    const json = JSON.stringify(view);
    assert.ok(!json.includes('002010077777777771'));
    assert.ok(!json.includes('IDMEX1234567890'));
    assert.ok(!json.includes('v1.'));
    assert.equal(view.bank.clabeMasked, '**************7771');
    assert.deepEqual(view.bank.resolvedBank, { code: '002', name: 'BANAMEX' });
    assert.deepEqual(view.legalRepresentative.idDocument, { type: 'INE', numberMasked: '****7890' });
    assert.equal(view.legalRepresentative.email, APPLICANT_EMAIL);
    assert.equal(view.editable, true);
    assert.ok(view.consents.every(c => c.upToDate));
  });
});

describe('borrador: valida solo lo presente', () => {
  test('secciones parciales válidas pasan aunque falte casi todo', () => {
    assert.doesNotThrow(() => draft({ company: { legalName: 'Frutería' } }));
    assert.doesNotThrow(() => draft({ legalRepresentative: { firstName: 'Ana' } }));
    assert.doesNotThrow(() => draft({ branches: [{ name: 'Centro' }] }));
    assert.doesNotThrow(() => draft({ bank: { bankName: 'Banamex' } }));
    assert.doesNotThrow(() => draft({ employees: [] }));
    assert.doesNotThrow(() => draft(fullInput()));
  });

  test('normaliza: recorta, pasa a mayúsculas RFC/CURP, quita espacios de la CLABE y el teléfono; "" borra', () => {
    const s = normalizeApplicationInput({
      company: { rfc: ' eku9003173c9 ', legalName: '  Frutería   Éxito ', tradeName: '' },
      legalRepresentative: { mobilePhone: '+52 55 1234 5678' },
      bank: { clabe: '002 010 077777777771' },
    });
    assert.equal(s.company.rfc, 'EKU9003173C9');
    assert.equal(s.company.legalName, 'Frutería Éxito');
    assert.equal(s.company.tradeName, null);
    assert.equal(s.legalRepresentative.mobilePhone, '5512345678');
    assert.equal(s.bank.clabe, '002010077777777771');
    assert.ok(!('branches' in s));
  });

  test('RFC: código INVALID_RFC con field y reason', () => {
    expectError(() => draft({ company: { rfc: 'EKU9003173C8' } }), 'INVALID_RFC', ext => assert.deepEqual(ext, {
      code: 'INVALID_RFC', field: 'company.rfc', reason: 'CHECK_DIGIT', violations: [{ field: 'company.rfc', rule: 'INVALID_RFC', reason: 'CHECK_DIGIT' }],
    }));
    expectError(() => draft({ company: { rfc: 'XAXX010101000' } }), 'INVALID_RFC', ext => assert.equal(ext.reason, 'GENERIC'));
    expectError(() => draft({ company: { personType: 'FISICA', rfc: 'EKU9003173C9' } }), 'INVALID_RFC', ext => assert.equal(ext.reason, 'PERSON_TYPE'));
  });

  test('régimen fiscal según el tipo de persona: INVALID_TAX_REGIME', () => {
    expectError(() => draft({ company: { personType: 'FISICA', taxRegime: '601' } }), 'INVALID_TAX_REGIME', ext => assert.equal(ext.reason, 'PERSON_TYPE'));
    expectError(() => draft({ company: { taxRegime: '000' } }), 'INVALID_TAX_REGIME', ext => assert.equal(ext.reason, 'UNKNOWN'));
    assert.doesNotThrow(() => draft({ company: { personType: 'FISICA', taxRegime: '626' } }));
  });

  test('código postal: INVALID_POSTAL_CODE (formato y entidad)', () => {
    const address = postalCode => ({ company: { fiscalAddress: { state: 'CHH', postalCode } } });
    expectError(() => draft(address('123')), 'INVALID_POSTAL_CODE', ext => {
      assert.equal(ext.field, 'company.fiscalAddress.postalCode');
      assert.equal(ext.reason, 'FORMAT');
    });
    expectError(() => draft(address('06600')), 'INVALID_POSTAL_CODE', ext => assert.equal(ext.reason, 'STATE_MISMATCH'));
    expectError(() => draft({ branches: [branchInput(), { address: { postalCode: '1' } }] }), 'INVALID_POSTAL_CODE', ext => assert.equal(ext.field, 'branches[1].address.postalCode'));
  });

  test('CURP y fecha de nacimiento: INVALID_CURP, UNDERAGE y BIRTH_DATE_MISMATCH', () => {
    expectError(() => draft({ legalRepresentative: { curp: 'HEGG560427MVZRRL05' } }), 'INVALID_CURP', ext => assert.equal(ext.reason, 'CHECK_DIGIT'));
    expectError(() => draft({ legalRepresentative: { birthDate: '2010-01-01' } }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'legalRepresentative.birthDate', rule: 'UNDERAGE' }]));
    expectError(() => draft({ legalRepresentative: { curp: 'HEGG560427MVZRRL04', birthDate: '1956-04-28' } }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'BIRTH_DATE_MISMATCH'));
    expectError(() => draft({ legalRepresentative: { birthDate: '1990-02-30' } }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_DATE'));
  });

  test('CLABE: INVALID_CLABE (dígito y banco)', () => {
    expectError(() => draft({ bank: { clabe: '002010077777777772' } }), 'INVALID_CLABE', ext => {
      assert.equal(ext.field, 'bank.clabe');
      assert.equal(ext.reason, 'CHECK_DIGIT');
    });
    expectError(() => draft({ bank: { clabe: '12345' } }), 'INVALID_CLABE', ext => assert.equal(ext.reason, 'FORMAT'));
  });

  test('los demás errores llegan juntos como VALIDATION_ERROR con violations', () => {
    expectError(() => draft({
      company: { invoiceEmail: 'no-es-correo', scianCode: '12', website: 'ftp://x' },
      legalRepresentative: { mobilePhone: '123' },
    }), 'VALIDATION_ERROR', ext => {
      assert.equal(ext.field, 'company.invoiceEmail');
      assert.deepEqual(ext.violations.map(v => v.rule), ['INVALID_EMAIL', 'INVALID_SCIAN', 'INVALID_URL', 'INVALID_PHONE']);
    });
  });

  test('el error lleva TODAS las violaciones; el código es el primer dedicado y field el suyo', () => {
    expectError(() => draft({
      company: { invoiceEmail: 'x', rfc: 'EKU9003173C8', fiscalAddress: { postalCode: '1' } },
      bank: { clabe: '1' },
    }), 'INVALID_RFC', ext => {
      assert.equal(ext.field, 'company.rfc');
      assert.equal(ext.reason, 'CHECK_DIGIT');
      assert.deepEqual(ext.violations, [
        { field: 'company.rfc', rule: 'INVALID_RFC', reason: 'CHECK_DIGIT' },
        { field: 'company.fiscalAddress.postalCode', rule: 'INVALID_POSTAL_CODE', reason: 'FORMAT' },
        { field: 'company.invoiceEmail', rule: 'INVALID_EMAIL' },
        { field: 'bank.clabe', rule: 'INVALID_CLABE', reason: 'FORMAT' },
      ]);
    });
  });

  test('sucursales: máximo 20, horario y coordenadas válidos', () => {
    const many = Array.from({ length: STORE_APPLICATION_CONFIG.branches.max + 1 }, () => branchInput());
    expectError(() => draft({ branches: many }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'branches', rule: 'TOO_MANY' }]));
    expectError(() => draft({ branches: [{ weeklySchedule: [{ dayOfWeek: 8, open: '09:00', close: '10:00' }] }] }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_SCHEDULE'));
    expectError(() => draft({ branches: [{ weeklySchedule: [{ dayOfWeek: 1, open: '20:00', close: '08:00' }] }] }), 'VALIDATION_ERROR');
    expectError(() => draft({ branches: [{ address: { lat: 0, lng: 0 } }] }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_LOCATION'));
    expectError(() => draft({ branches: [{ deliveryFee: -1 }] }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_AMOUNT'));
  });

  test('empleados: nunca ADMIN/OWNER, correos únicos y distintos al del representante, máximo 50', () => {
    expectError(() => draft({ employees: [{ role: 'OWNER' }] }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_ROLE'));
    expectError(() => draft({ employees: [{ role: 'ADMIN' }] }), 'VALIDATION_ERROR');
    expectError(() => draft({ employees: [{ email: 'a@x.test' }, { email: 'A@x.test' }] }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'employees[1].email', rule: 'DUPLICATE_EMAIL' }]));
    expectError(() => draft({ employees: [{ email: APPLICANT_EMAIL.toUpperCase() }] }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'REPRESENTATIVE_EMAIL'));
    expectError(() => draft({ employees: [{ branchIndexes: [0, 0] }] }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'INVALID_BRANCH_INDEX'));
    const many = Array.from({ length: STORE_APPLICATION_CONFIG.employees.max + 1 }, (_, i) => ({ email: `e${i}@x.test` }));
    expectError(() => draft({ employees: many }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'TOO_MANY'));
  });

  test('vehículo y licencia solo se guardan para repartidores', () => {
    assert.deepEqual(employeeForStorage({ name: 'A', role: 'STAFF', vehicleType: 'CAR', driverLicenseNumber: 'X' }), { name: 'A', role: 'STAFF' });
    assert.equal(employeeForStorage({ role: 'DELIVERY', vehicleType: 'CAR' }).vehicleType, 'CAR');
  });

  test('consentimientos: la versión aceptada debe ser la vigente', () => {
    expectError(() => draft({ consents: { privacyNotice: { accepted: true, version: 'v0' } } }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'consents.privacyNotice', rule: 'LEGAL_VERSION_MISMATCH' }]));
    assert.doesNotThrow(() => draft({ consents: { privacyNotice: { accepted: false } } }));
  });

  test('mergeSection: lo ausente se conserva, null lo borra', () => {
    assert.deepEqual(mergeSection({ a: 1, b: 2 }, { b: null, c: 3 }), { a: 1, c: 3 });
    assert.equal(mergeSection({ a: 1 }, null), null);
    assert.deepEqual(mergeSection(undefined, { a: 1 }), { a: 1 });
  });

  test('mergeSection: los hijos objeto se mezclan un nivel; las listas se reemplazan; nunca queda null', () => {
    const stored = { fiscalAddress: { street: 'Reforma', postalCode: '06600', state: 'CMX' }, socialLinks: ['a', 'b'], idDocument: { type: 'INE', numberEncrypted: 'v1.x' } };
    const merged = mergeSection(stored, { fiscalAddress: { postalCode: '06700', street: null }, socialLinks: ['c'], idDocument: { type: 'PASSPORT' } });
    assert.deepEqual(merged, { fiscalAddress: { postalCode: '06700', state: 'CMX' }, socialLinks: ['c'], idDocument: { type: 'PASSPORT', numberEncrypted: 'v1.x' } });
    // Un hijo que queda vacío desaparece; un hijo nuevo con nulls se guarda sin ellos.
    assert.deepEqual(mergeSection({ deed: { n: '1' } }, { deed: { n: null }, other: { a: null, b: 'x' } }), { other: { b: 'x' } });
    assert.deepEqual(withoutNulls([{ a: null, b: 1 }, { c: { d: null } }]), [{ b: 1 }, {}]);
  });

  test('un cambio parcial de la dirección se valida contra lo guardado', () => {
    const stored = normalizeApplicationInput({ company: companyInput() }).company;
    const merged = mergeSection(stored, normalizeApplicationInput({ company: { fiscalAddress: { state: 'CHH' } } }).company);
    assert.equal(merged.fiscalAddress.street, 'Av. Reforma');
    expectError(() => assertValidDraft({ company: merged }, { applicantEmail: APPLICANT_EMAIL, now: NOW }), 'INVALID_POSTAL_CODE', ext => assert.equal(ext.reason, 'STATE_MISMATCH'));
  });

  test('pruneEmployeeBranches quita los índices de sucursales que ya no existen, con aviso', () => {
    const employees = [{ name: 'A', branchIndexes: [0, 2] }, { name: 'B', branchIndexes: [1] }, { name: 'C', branchIndexes: [0] }];
    const { employees: pruned, warnings } = pruneEmployeeBranches(employees, 1);
    assert.deepEqual(pruned.map(e => e.branchIndexes), [[0], [], [0]]);
    assert.deepEqual(warnings, [
      { code: 'EMPLOYEE_BRANCHES_PRUNED', field: 'employees[0].branchIndexes' },
      { code: 'EMPLOYEE_BRANCHES_PRUNED', field: 'employees[1].branchIndexes' },
    ]);
    assert.equal(pruned[2], employees[2]);
    assert.deepEqual(pruneEmployeeBranches(employees, 3).warnings, []);
  });
});

describe('consentimientos y documentos', () => {
  test('applyConsents registra la versión y la fecha; false la retira; repetir no cambia la fecha', () => {
    const later = new Date(NOW.getTime() + 60_000);
    const accepted = applyConsents([], consentsInput(), NOW);
    assert.deepEqual(accepted.map(a => a.kind), LEGAL_DOCUMENT_KINDS);
    assert.ok(accepted.every(a => a.acceptedAt === NOW && a.version === LEGAL_DOCUMENTS[a.kind].version));
    const again = applyConsents(accepted, { privacyNotice: { accepted: true, version: LEGAL_DOCUMENTS.PRIVACY_NOTICE.version } }, later);
    assert.equal(again.find(a => a.kind === 'PRIVACY_NOTICE').acceptedAt, NOW);
    const withdrawn = applyConsents(accepted, { merchantTerms: { accepted: false } }, later);
    assert.ok(!withdrawn.some(a => a.kind === 'MERCHANT_TERMS'));
  });

  test('espacios de documentos por tipo de persona y uno de permiso sanitario por sucursal', () => {
    const kinds = slots => slots.map(s => `${s.kind}${s.branchIndex ?? ''}`);
    assert.deepEqual(kinds(documentSlots('FISICA', 2)), [
      'TAX_STATUS_CERTIFICATE', 'ID_FRONT', 'ID_BACK', 'BANK_STATEMENT', 'SANITARY_PERMIT0', 'SANITARY_PERMIT1', 'BRANCH_ADDRESS_PROOF0', 'BRANCH_ADDRESS_PROOF1',
    ]);
    assert.ok(kinds(documentSlots('MORAL', 0)).includes('INCORPORATION_DEED'));
    assert.ok(kinds(documentSlots('MORAL', 0)).includes('POWER_OF_ATTORNEY'));
    assert.ok(!kinds(documentSlots(null, 0)).includes('INCORPORATION_DEED'));
    assert.ok(documentSlots('MORAL', 1).every(s => s.status === 'MISSING'));
    const kept = documentSlots('MORAL', 1, [{ kind: 'BANK_STATEMENT', branchIndex: null, status: 'UPLOADED' }]);
    assert.equal(kept.find(s => s.kind === 'BANK_STATEMENT').status, 'UPLOADED');
  });
});

describe('envío: todo lo obligatorio', () => {
  test('una solicitud completa y coherente se puede enviar', () => {
    assert.deepEqual(missingFields(storedApplication()), []);
    assert.doesNotThrow(() => assertSubmittable(storedApplication(), { now: NOW }));
  });

  test('un borrador vacío lista todo lo que falta en APPLICATION_INCOMPLETE.fields', () => {
    expectError(() => assertSubmittable({ applicantEmail: APPLICANT_EMAIL, branches: [], employees: [] }, { now: NOW }), 'APPLICATION_INCOMPLETE', ({ fields }) => {
      for (const f of ['company.personType', 'company.rfc', 'legalRepresentative.curp', 'legalRepresentative.idDocument.number', 'branches', 'bank.clabe', 'consents.privacyNotice', 'consents.employeeDataAuthorization']) {
        assert.ok(fields.includes(f), f);
      }
    });
  });

  test('persona moral exige acta constitutiva y poder; física no', () => {
    const moral = storedApplication({ company: { ...storedApplication().company, incorporationDeed: undefined } });
    assert.ok(missingFields(moral).includes('company.incorporationDeed'));
    const fisica = storedApplication({
      company: { ...normalizeApplicationInput({ company: companyInput() }).company, personType: 'FISICA', rfc: 'GODE561231GR8', taxRegime: '612', incorporationDeed: undefined, legalName: 'Frutería Éxito' },
      legalRepresentative: { ...storedApplication().legalRepresentative, powerOfAttorney: undefined },
    });
    assert.deepEqual(missingFields(fisica), []);
  });

  test('repartidor: vehículo y, en moto o auto, licencia', () => {
    const app = storedApplication({ employees: [{ name: 'R', email: 'r@x.test', role: 'DELIVERY', branchIndexes: [0], vehicleType: 'CAR' }] });
    assert.deepEqual(missingFields(app), ['employees[0].driverLicenseNumber']);
    app.employees[0].vehicleType = 'BICYCLE';
    assert.deepEqual(missingFields(app), []);
  });

  test('un consentimiento de una versión anterior cuenta como faltante', () => {
    const app = storedApplication();
    app.acceptedLegalTexts[0] = { ...app.acceptedLegalTexts[0], version: 'draft-2020-01' };
    assert.deepEqual(missingFields(app), ['consents.privacyNotice']);
  });

  test('reglas cruzadas: sucursal inexistente y titular distinto de la razón social', () => {
    const unknownBranch = storedApplication({ employees: [{ ...employeesInput()[0], branchIndexes: [3] }] });
    expectError(() => assertSubmittable(unknownBranch, { now: NOW }), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'employees[0].branchIndexes', rule: 'UNKNOWN_BRANCH' }]));
    const otherHolder = storedApplication({ bank: { ...storedApplication().bank, accountHolder: 'Otra Empresa' } });
    expectError(() => assertSubmittable(otherHolder, { now: NOW }), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'ACCOUNT_HOLDER_MISMATCH'));
    // Acentos y mayúsculas no cuentan.
    const sameHolder = storedApplication({ bank: { ...storedApplication().bank, accountHolder: 'fruteria  EXITO' } });
    assert.doesNotThrow(() => assertSubmittable(sameHolder, { now: NOW }));
  });

  test('al enviar se revalida el formato de lo guardado', () => {
    const app = storedApplication({ company: { ...storedApplication().company, rfc: 'EKU9003173C8' } });
    expectError(() => assertSubmittable(app, { now: NOW }), 'INVALID_RFC');
  });

  test('las secciones completas del ejemplo son válidas por separado', () => {
    assert.doesNotThrow(() => draft({ legalRepresentative: representativeInput() }));
    assert.doesNotThrow(() => draft({ bank: bankInput() }));
  });
});
