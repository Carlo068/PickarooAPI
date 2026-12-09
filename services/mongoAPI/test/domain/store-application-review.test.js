// Reglas puras de la revisión y el alta de tiendas (src/domain/store-application-review.js, PIC-146):
// transiciones, motivos, filtro de la cola (búsqueda escapada), paginación, vista enmascarada del
// revisor, avisos y el plan del alta (sucursales inactivas, OWNER e invitaciones).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  INVITATION_TTL_MS, REVIEW_LIMITS, applicationListFilter, applicationSummary, assertReviewTransition, escapeRegex, hashInvitationToken,
  invitationPlan, isApplicationId, isWellFormedInvitationToken, createInvitationToken, normalizeChangeReasons, normalizeRejectReason, pageArgs,
  provisioningNotices, reviewWarnings, reviewerApplicationView, scheduleText, storeAddress, storeDocumentsFor, timeZoneForState,
} from '../../src/domain/store-application-review.js';
import { APPLICANT_EMAIL, ISSUED_ON, NOW, uploadedDocuments } from '../support/store-application-fixture.js';

const rejects = (fn, code, check = () => {}) => assert.throws(fn, e => {
  assert.equal(e.extensions?.code, code, `${e.message} ${JSON.stringify(e.extensions)}`);
  check(e.extensions);
  return true;
});

// Solicitud guardada (como la deja el envío): CLABE y número de identificación cifrados.
async function storedApplication(overrides = {}) {
  return {
    _id: 'a'.repeat(24),
    status: 'SUBMITTED',
    applicantEmail: APPLICANT_EMAIL,
    revision: 4,
    company: { personType: 'MORAL', legalName: 'Frutería Éxito', tradeName: 'Frutas Éxito', rfc: 'EKU9003173C9', taxRegime: '601' },
    legalRepresentative: {
      firstName: 'Gabriela', lastName: 'Hernández', secondLastName: 'García', mobilePhone: '5512345678',
      idDocument: { type: 'INE', numberEncrypted: 'v1.kid.iv.tag.SECRETO', numberLast4: '7890' },
    },
    branches: [{
      name: 'Centro',
      address: { street: 'Madero', exteriorNumber: '5', interiorNumber: 'B', neighborhood: 'Centro', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06000', lat: 19.43, lng: -99.13 },
      phone: '5587654321',
      weeklySchedule: [{ dayOfWeek: 2, open: '09:00', close: '18:00' }, { dayOfWeek: 1, open: '08:00', close: '20:00' }],
      pickupEnabled: true, deliveryEnabled: true, deliveryFee: 35, freeDeliveryThreshold: 500,
    }, {
      name: 'Norte',
      address: { street: 'Juárez', exteriorNumber: '10', neighborhood: 'Norte', municipality: 'Chihuahua', state: 'CHH', postalCode: '31000', lat: 28.6, lng: -106.1 },
      phone: '6141234567', weeklySchedule: [], pickupEnabled: true, deliveryEnabled: false, deliveryFee: 50,
    }],
    bank: { bankName: 'Banamex', accountHolder: 'FRUTERIA EXITO', clabeEncrypted: 'v1.kid.iv.tag.CLABE', clabeLast4: '7771', bankCode: '002' },
    employees: [
      { name: 'Mario', email: 'mario@frutas.test', role: 'MANAGER', branchIndexes: [0, 1] },
      { name: 'Rita', email: 'rita@frutas.test', phone: '5511112222', role: 'DELIVERY', branchIndexes: [1], vehicleType: 'CAR', driverLicenseNumber: 'LIC-1' },
    ],
    documents: await uploadedDocuments('MORAL', 2),
    statusHistory: [
      { status: 'DRAFT', at: NOW, actorId: null, reason: null },
      { status: 'SUBMITTED', at: NOW, actorId: null, reason: null },
    ],
    submittedAt: NOW, createdAt: NOW, updatedAt: NOW,
    ...overrides,
  };
}

describe('transiciones de la revisión', () => {
  test('SUBMITTED → IN_REVIEW → CHANGES_REQUESTED | APPROVED | REJECTED', () => {
    assertReviewTransition('SUBMITTED', 'IN_REVIEW');
    for (const to of ['CHANGES_REQUESTED', 'APPROVED', 'REJECTED']) assertReviewTransition('IN_REVIEW', to);
  });
  test('lo demás es APPLICATION_INVALID_TRANSITION con from y to', () => {
    for (const [from, to] of [['SUBMITTED', 'APPROVED'], ['DRAFT', 'IN_REVIEW'], ['IN_REVIEW', 'IN_REVIEW'], ['APPROVED', 'REJECTED'], ['REJECTED', 'APPROVED'], ['CHANGES_REQUESTED', 'REJECTED']]) {
      rejects(() => assertReviewTransition(from, to), 'APPLICATION_INVALID_TRANSITION', ext => assert.deepEqual({ from: ext.from, to: ext.to }, { from, to }));
    }
  });
  test('isApplicationId: solo ObjectId en hex', () => {
    assert.equal(isApplicationId('a'.repeat(24)), true);
    for (const bad of ['', 'x'.repeat(24), 'a'.repeat(23), null, { $ne: null }]) assert.equal(isApplicationId(bad), false);
  });
});

describe('motivos', () => {
  test('cambios: al menos uno, con sección del catálogo y mensaje; se limpian los espacios', () => {
    assert.deepEqual(normalizeChangeReasons([{ section: 'COMPANY', field: ' company.rfc ', message: '  El RFC   no coincide ' }]), [
      { section: 'COMPANY', field: 'company.rfc', message: 'El RFC no coincide' },
    ]);
    rejects(() => normalizeChangeReasons([]), 'VALIDATION_ERROR', ext => assert.deepEqual(ext.violations, [{ field: 'reasons', rule: 'REQUIRED' }]));
    rejects(() => normalizeChangeReasons(null), 'VALIDATION_ERROR');
    rejects(() => normalizeChangeReasons([{ section: 'NOPE', message: ' ' }, { section: 'BANK', message: 'x'.repeat(REVIEW_LIMITS.reasonMessageMax + 1), field: 'y'.repeat(201) }]), 'VALIDATION_ERROR', ext => {
      assert.deepEqual(ext.violations.map(v => `${v.field}:${v.rule}`), [
        'reasons[0].section:INVALID_VALUE', 'reasons[0].message:REQUIRED', 'reasons[1].message:TOO_LONG', 'reasons[1].field:TOO_LONG',
      ]);
    });
    const many = Array.from({ length: REVIEW_LIMITS.maxReasons + 1 }, () => ({ section: 'OTHER', message: 'x' }));
    rejects(() => normalizeChangeReasons(many), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'TOO_MANY'));
  });
  test('rechazo: motivo obligatorio y acotado', () => {
    assert.equal(normalizeRejectReason('  RFC   duplicado '), 'RFC duplicado');
    rejects(() => normalizeRejectReason('   '), 'VALIDATION_ERROR', ext => assert.equal(ext.field, 'reason'));
    rejects(() => normalizeRejectReason(undefined), 'VALIDATION_ERROR');
    rejects(() => normalizeRejectReason('x'.repeat(REVIEW_LIMITS.rejectReasonMax + 1)), 'VALIDATION_ERROR', ext => assert.equal(ext.violations[0].rule, 'TOO_LONG'));
  });
});

describe('cola de revisión', () => {
  test('sin estado: todo menos DRAFT; con estado: ese', () => {
    assert.deepEqual(applicationListFilter({}).status, { $in: ['SUBMITTED', 'IN_REVIEW', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED'] });
    assert.deepEqual(applicationListFilter({ status: 'DRAFT' }), { status: 'DRAFT' });
  });
  test('la búsqueda se escapa: los metacaracteres se buscan como texto', () => {
    const hostile = 'a.b*(c)+[x]?^$|{1}\\';
    const filter = applicationListFilter({ search: `  ${hostile} ` });
    assert.equal(filter.$or.length, 4);
    assert.deepEqual(filter.$or.map(c => Object.keys(c)[0]), ['company.tradeName', 'company.legalName', 'company.rfc', 'applicantEmail']);
    const { $regex, $options } = filter.$or[0]['company.tradeName'];
    assert.equal($options, 'i');
    const re = new RegExp($regex, $options);
    assert.ok(re.test(`Tienda ${hostile.toUpperCase()} SA`));
    assert.ok(!re.test('aXbbbc)x?'));
    assert.equal(escapeRegex('.*'), '\\.\\*');
  });
  test('una búsqueda vacía no filtra y una larga se recorta a 100 caracteres', () => {
    assert.equal(applicationListFilter({ search: '   ' }).$or, undefined);
    assert.equal(applicationListFilter({ search: 'x'.repeat(500) }).$or[3].applicantEmail.$regex.length, 100);
  });
  test('limit entre 1 y 100 (por omisión 20), offset no negativo', () => {
    assert.deepEqual(pageArgs({}), { limit: 20, offset: 0 });
    assert.deepEqual(pageArgs({ limit: 1000, offset: -5 }), { limit: 100, offset: 0 });
    assert.deepEqual(pageArgs({ limit: 0, offset: 7.9 }), { limit: 1, offset: 7 });
  });
  test('resumen con el nombre del revisor', async () => {
    const app = await storedApplication({ reviewerId: 'r'.repeat(24) });
    const summary = applicationSummary(app, new Map([['r'.repeat(24), 'Ana Admin']]));
    assert.deepEqual({ ...summary, createdAt: undefined, updatedAt: undefined, submittedAt: undefined }, {
      id: 'a'.repeat(24), status: 'SUBMITTED', applicantEmail: APPLICANT_EMAIL, tradeName: 'Frutas Éxito', legalName: 'Frutería Éxito',
      rfc: 'EKU9003173C9', personType: 'MORAL', branchCount: 2, employeeCount: 2, reviewer: { id: 'r'.repeat(24), name: 'Ana Admin' },
      createdAt: undefined, updatedAt: undefined, submittedAt: undefined,
    });
  });
});

describe('vista del revisor', () => {
  test('CLABE y número de identificación enmascarados (últimos 4) con el banco resuelto; nada cifrado sale', async () => {
    const app = await storedApplication();
    const view = reviewerApplicationView(app);
    assert.equal(view.bank.clabeMasked, '**************7771');
    assert.deepEqual(view.bank.resolvedBank, { code: '002', name: 'BANAMEX' });
    assert.equal(view.legalRepresentative.idDocument.numberMasked, '****7890');
    const json = JSON.stringify(view);
    for (const secret of ['clabeEncrypted', 'numberEncrypted', 'SECRETO', 'CLABE', 'publicId', 'pickaroo/private']) assert.ok(!json.includes(secret), secret);
  });
  test('historial con quién hizo cada cambio, el revisor, los motivos y el avance de la aprobación', async () => {
    const adminId = 'b'.repeat(24);
    const app = await storedApplication({
      status: 'APPROVED',
      reviewerId: adminId,
      statusHistory: [
        { status: 'SUBMITTED', at: NOW, actorId: null, reason: null },
        { status: 'IN_REVIEW', at: NOW, actorId: adminId, reason: null },
        { status: 'CHANGES_REQUESTED', at: NOW, actorId: adminId, reason: null, reasons: [{ section: 'BANK', field: null, message: 'Otra carátula' }] },
      ],
      approval: { startedAt: NOW, storeIds: ['s1', 's2'], ownerUserId: 'u1', ownerExistingAccount: false, completedAt: null },
    });
    const view = reviewerApplicationView(app, { names: new Map([[adminId, 'Ana Admin']]), warnings: [{ code: 'X', field: 'y' }] });
    assert.deepEqual(view.statusHistory.map(e => [e.status, e.actorId, e.actorName, e.reasons.length]), [
      ['SUBMITTED', null, null, 0], ['IN_REVIEW', adminId, 'Ana Admin', 0], ['CHANGES_REQUESTED', adminId, 'Ana Admin', 1],
    ]);
    assert.deepEqual(view.reviewer, { id: adminId, name: 'Ana Admin' });
    assert.deepEqual(view.approval, { startedAt: NOW, completedAt: null, complete: false, storeIds: ['s1', 's2'], ownerUserId: 'u1', ownerExistingAccount: false });
    assert.deepEqual(view.warnings, [{ code: 'X', field: 'y' }]);
  });
  test('avisos: constancia vencida, cuentas existentes y RFC ya aprobado', async () => {
    const app = await storedApplication();
    assert.deepEqual(reviewWarnings(app, { now: NOW }), []);
    const later = new Date(new Date(`${ISSUED_ON}T12:00:00Z`).getTime() + 120 * 86_400_000);
    assert.deepEqual(reviewWarnings(app, { now: later, existingEmails: new Set([APPLICANT_EMAIL, 'rita@frutas.test']), duplicateRfc: true }), [
      { code: 'DOCUMENT_EXPIRED', field: 'documents.TAX_STATUS_CERTIFICATE.issuedOn' },
      { code: 'APPLICANT_HAS_ACCOUNT', field: 'legalRepresentative.email' },
      { code: 'EMPLOYEE_HAS_ACCOUNT', field: 'employees[1].email' },
      { code: 'RFC_ALREADY_APPROVED', field: 'company.rfc' },
    ]);
  });
});

describe('plan del alta', () => {
  test('una sucursal inactiva por sucursal, con dirección, horario, envío y la referencia a la solicitud', async () => {
    const app = await storedApplication();
    const [centro, norte] = storeDocumentsFor(app, ['s1', 's2']);
    assert.deepEqual(centro, {
      _id: 's1',
      name: 'Frutas Éxito - Centro',
      address: { street: 'Madero 5 Int. B, Centro', city: 'Cuauhtémoc', state: 'Ciudad de México', zipCode: '06000', lat: 19.43, lng: -99.13 },
      phone: '5587654321',
      schedule: 'Lun 08:00-20:00; Mar 09:00-18:00',
      isActive: false,
      deliveryFee: 35,
      freeDeliveryThreshold: 500,
      pickupConfig: {
        enabled: true, timeZone: 'America/Mexico_City',
        hours: [{ dayOfWeek: 2, open: '09:00', close: '18:00' }, { dayOfWeek: 1, open: '08:00', close: '20:00' }],
      },
      applicationId: app._id,
      branchIndex: 0,
    });
    assert.equal(norte.isActive, false);
    assert.equal(norte.deliveryFee, 0, 'sin reparto: sin costo de envío');
    assert.equal(norte.freeDeliveryThreshold, null);
    assert.equal(norte.pickupConfig.enabled, false, 'sin horario no se activan los turnos');
    assert.equal(norte.pickupConfig.timeZone, 'America/Chihuahua');
    const json = JSON.stringify([centro, norte]);
    for (const absent of ['EKU9003173C9', '601', 'CLABE', 'Frutería']) assert.ok(!json.includes(absent), `${absent} no se copia a la sucursal`);
  });
  test('horario, dirección y zona horaria', () => {
    assert.equal(scheduleText(Array.from({ length: 21 }, (_, i) => ({ dayOfWeek: (i % 7) + 1, open: '08:00', close: '20:00' }))).length, 200);
    assert.equal(storeAddress({ street: 'X', exteriorNumber: '1' }).street, 'X 1');
    assert.equal(timeZoneForState('BCN'), 'America/Tijuana');
    assert.equal(timeZoneForState('JAL'), 'America/Mexico_City');
  });
  test('invitaciones: OWNER con todas las sucursales y cada empleado con las suyas, 7 días, cuentas existentes marcadas', async () => {
    const app = await storedApplication();
    const plan = invitationPlan(app, {
      storeIds: ['s1', 's2'], ownerUserId: 'u1', ownerExistingAccount: false, accounts: new Map([['rita@frutas.test', 'u9']]), now: NOW,
    });
    assert.deepEqual(plan.map(i => [i.kind, i.email, i.role, i.storeIds, i.userId, i.existingAccount]), [
      ['OWNER', APPLICANT_EMAIL, 'OWNER', ['s1', 's2'], 'u1', false],
      ['EMPLOYEE', 'mario@frutas.test', 'MANAGER', ['s1', 's2'], null, false],
      ['EMPLOYEE', 'rita@frutas.test', 'DELIVERY', ['s2'], 'u9', true],
    ]);
    for (const inv of plan) {
      assert.equal(inv.status, 'PENDING');
      assert.equal(inv.emailStatus, 'PENDING');
      assert.equal(inv.expiresAt.getTime() - NOW.getTime(), INVITATION_TTL_MS);
      assert.match(inv.tokenHash, /^[0-9a-f]{64}$/);
      assert.equal(inv.applicationId, app._id);
    }
    assert.equal(plan[0].name, 'Gabriela Hernández García');
    assert.equal(plan[2].vehicleType, 'CAR');
    assert.equal(new Set(plan.map(i => i.tokenHash)).size, 3);
  });
  test('token de invitación: 256 bits en base64url; solo se guarda su SHA-256', () => {
    const token = createInvitationToken();
    assert.ok(isWellFormedInvitationToken(token));
    assert.equal(hashInvitationToken(token).length, 64);
    assert.notEqual(hashInvitationToken(token), hashInvitationToken(createInvitationToken()));
    assert.equal(isWellFormedInvitationToken('corto'), false);
  });
  test('avisos de la aprobación', () => {
    assert.deepEqual(provisioningNotices([
      { kind: 'OWNER', email: 'o@x.test', role: 'OWNER', existingAccount: true, emailStatus: 'SENT' },
      { kind: 'EMPLOYEE', email: 'e@x.test', role: 'STAFF', existingAccount: true, emailStatus: 'FAILED' },
      { kind: 'EMPLOYEE', email: 'n@x.test', role: 'STAFF', existingAccount: false, emailStatus: 'SENT' },
    ]), [
      { code: 'OWNER_EXISTING_ACCOUNT', email: 'o@x.test', role: 'OWNER' },
      { code: 'EMPLOYEE_EXISTING_ACCOUNT', email: 'e@x.test', role: 'STAFF' },
      { code: 'EMAIL_DELIVERY_FAILED', email: 'e@x.test', role: 'STAFF' },
    ]);
  });
});
