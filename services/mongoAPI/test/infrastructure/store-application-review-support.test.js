// Piezas de apoyo de la revisión y el alta de tiendas (PIC-146): modelos (invitaciones, avance
// de la aprobación, sucursal ligada a la solicitud), detección de transacciones de MongoDB,
// correos (escapado y ligas) y eventos de auditoría (solo ids).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { StoreInvitation } from '../../src/infrastructure/models/store-invitation.js';
import { StoreApplication } from '../../src/infrastructure/models/store-application.js';
import { Store } from '../../src/infrastructure/models/store.js';
import { models } from '../../src/infrastructure/models/index.js';
import { createTransactionRunner } from '../../src/infrastructure/mongo-transaction.js';
import {
  buildChangesRequestedEmail, buildInvitationEmail, buildRejectedEmail, invitationUrl, statusPageUrl,
} from '../../src/infrastructure/store-application-review-email-templates.js';
import {
  storeApplicationApprovedEvent, storeApplicationChangesRequestedEvent, storeApplicationRejectedEvent, storeApplicationReviewStartedEvent,
  storeProvisionedEvent,
} from '../../src/infrastructure/security-events.js';
import { buildEventMessage } from '../../src/infrastructure/events.js';

const indexNamed = (model, name) => model.schema.indexes().find(([, options]) => options.name === name);

describe('modelos', () => {
  test('invitaciones: una por correo y solicitud, token solo como hash único y no seleccionable', () => {
    const [fields, options] = indexNamed(StoreInvitation, 'one_invitation_per_application_email');
    assert.deepEqual(fields, { applicationId: 1, email: 1 });
    assert.equal(options.unique, true);
    assert.ok(StoreInvitation.schema.indexes().some(([f, o]) => f.tokenHash === 1 && o.unique));
    assert.equal(StoreInvitation.schema.path('tokenHash').options.select, false);
    assert.equal(StoreInvitation.schema.path('token'), undefined);
    assert.deepEqual(StoreInvitation.schema.path('status').enumValues, ['PENDING', 'ACCEPTED', 'REVOKED']);
    assert.deepEqual(StoreInvitation.schema.path('emailStatus').enumValues, ['PENDING', 'SENT', 'FAILED']);
    assert.deepEqual(StoreInvitation.schema.path('role').enumValues, ['OWNER', 'MANAGER', 'STAFF', 'DELIVERY']);
    assert.equal(StoreInvitation.collection.collectionName, 'store_invitations');
    assert.ok(models.includes(StoreInvitation));
  });

  test('una sucursal por sucursal de la solicitud (índice único parcial)', () => {
    const [fields, options] = indexNamed(Store, 'one_store_per_application_branch');
    assert.deepEqual(fields, { applicationId: 1, branchIndex: 1 });
    assert.equal(options.unique, true);
    assert.deepEqual(options.partialFilterExpression, { applicationId: { $exists: true } });
  });

  test('la solicitud guarda el revisor, los motivos de cambio y el avance de la aprobación', () => {
    assert.ok(StoreApplication.schema.path('reviewerId'));
    for (const path of ['actorId', 'startedAt', 'storeIds', 'ownerUserId', 'ownerExistingAccount', 'mongoCompletedAt', 'graphSyncedAt', 'completedAt']) {
      assert.ok(StoreApplication.schema.path(`approval.${path}`), path);
    }
    const reasons = StoreApplication.schema.path('statusHistory').schema.path('reasons');
    assert.ok(reasons.schema.path('section').enumValues.includes('BANK'));
  });
});

describe('transacciones de MongoDB', () => {
  function fakeConnection(hello) {
    const log = [];
    return {
      log,
      db: { admin: () => ({ command: async () => { log.push('hello'); if (hello instanceof Error) throw hello; return hello; } }) },
      startSession: async () => ({
        withTransaction: async fn => { log.push('begin'); await fn(); log.push('commit'); },
        endSession: async () => { log.push('end'); },
      }),
    };
  }

  test('réplica (setName) o mongos (isdbgrid): con sesión y transacción; se pregunta una sola vez', async () => {
    for (const hello of [{ setName: 'rs0' }, { msg: 'isdbgrid' }]) {
      const conn = fakeConnection(hello);
      const { withTransaction } = createTransactionRunner(conn);
      assert.equal(await withTransaction(async session => (session ? 'con sesión' : 'sin')), 'con sesión');
      await withTransaction(async () => null);
      assert.deepEqual(conn.log, ['hello', 'begin', 'commit', 'end', 'begin', 'commit', 'end']);
    }
  });

  test('MongoDB suelto: sin sesión (null)', async () => {
    const conn = fakeConnection({ isWritablePrimary: true });
    const { withTransaction, supportsTransactions } = createTransactionRunner(conn);
    assert.equal(await withTransaction(async session => session), null);
    assert.equal(await supportsTransactions(), false);
  });

  test('si hello falla, sin transacción esta vez y se vuelve a preguntar', async () => {
    const conn = fakeConnection(new Error('caído'));
    const { supportsTransactions } = createTransactionRunner(conn);
    assert.equal(await supportsTransactions(), false);
    assert.equal(await supportsTransactions(), false);
    assert.deepEqual(conn.log, ['hello', 'hello']);
  });

  test('un error dentro de la transacción se propaga y la sesión se cierra', async () => {
    const conn = fakeConnection({ setName: 'rs0' });
    const { withTransaction } = createTransactionRunner(conn);
    await assert.rejects(withTransaction(async () => { throw new Error('falla'); }), /falla/);
    assert.equal(conn.log.at(-1), 'end');
  });
});

describe('correos', () => {
  test('cambios pedidos: cada motivo con su sección, escapado en el HTML, y la liga al estado', () => {
    const mail = buildChangesRequestedEmail({ tradeName: 'Pan & Co', reasons: [{ section: 'BANK', field: 'bank.clabe', message: '<script>x</script>' }] });
    assert.match(mail.subject, /necesita cambios/);
    assert.match(mail.text, /Datos bancarios \(bank\.clabe\): <script>x<\/script>/);
    assert.ok(!mail.html.includes('<script>'));
    assert.match(mail.html, /&lt;script&gt;/);
    assert.match(mail.html, /Pan &amp; Co/);
    assert.ok(mail.text.includes(statusPageUrl()));
    assert.ok(statusPageUrl().endsWith('/registrar-tienda/estado'));
  });

  test('rechazo: con el motivo', () => {
    const mail = buildRejectedEmail({ tradeName: null, reason: 'RFC <b>ajeno</b>' });
    assert.match(mail.text, /RFC <b>ajeno<\/b>/);
    assert.match(mail.html, /RFC &lt;b&gt;ajeno&lt;\/b&gt;/);
    assert.match(mail.text, /tu negocio/);
  });

  test('aprobación (OWNER) e invitación (empleado) con /invitacion/<token>; cuenta nueva o existente', () => {
    const token = 'A'.repeat(43);
    const owner = buildInvitationEmail({ kind: 'OWNER', role: 'OWNER', tradeName: 'Frutas', existingAccount: false }, token);
    assert.equal(owner.subject, '¡Tu tienda fue aprobada en Pickaroo!');
    assert.ok(owner.text.includes(invitationUrl(token)));
    assert.ok(invitationUrl(token).endsWith(`/invitacion/${token}`));
    assert.match(owner.text, /Elige tu contraseña/);
    assert.match(buildInvitationEmail({ kind: 'OWNER', role: 'OWNER', existingAccount: true }, token).text, /cuenta actual/);
    const employee = buildInvitationEmail({ kind: 'EMPLOYEE', role: 'DELIVERY', tradeName: 'Frutas', existingAccount: false }, token);
    assert.match(employee.text, /como repartidor/);
    assert.match(employee.html, /Aceptar invitación/);
    assert.match(employee.text, /vence en 7 días/);
  });
});

describe('eventos de la revisión', () => {
  test('solo ids, categoría ADMIN, sobre la solicitud; el actor sale de la sesión', () => {
    const applicationId = 'a'.repeat(24);
    const ctx = { currentUser: { id: 'u1', role: 'ADMIN' }, ip: '1.1.1.1', userAgent: 't' };
    const cases = [
      [storeApplicationReviewStartedEvent, 'STORE_APPLICATION_REVIEW_STARTED'],
      [storeApplicationChangesRequestedEvent, 'STORE_APPLICATION_CHANGES_REQUESTED'],
      [storeApplicationRejectedEvent, 'STORE_APPLICATION_REJECTED'],
      [storeApplicationApprovedEvent, 'STORE_APPLICATION_APPROVED'],
    ];
    for (const [factory, type] of cases) {
      const event = factory({ applicationId });
      assert.deepEqual({ type: event.type, category: event.category, targetType: event.targetType, targetId: event.targetId, metadata: event.metadata }, {
        type, category: 'ADMIN', targetType: 'StoreApplication', targetId: applicationId, metadata: { applicationId },
      });
      const message = buildEventMessage(event, ctx);
      assert.equal(message.actorId, 'u1');
      assert.equal(message.actorRole, 'ADMIN');
    }
    assert.deepEqual(storeProvisionedEvent({ applicationId, storeIds: ['s1'], ownerUserId: 'o1' }).metadata, { applicationId, storeIds: ['s1'], ownerUserId: 'o1' });
  });
});
