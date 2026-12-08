// Modelos de la solicitud de alta de tienda: índices y campos que no salen en consultas normales.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StoreApplication, StoreApplicationVerification } from '../../src/infrastructure/models/store-application.js';
import { models } from '../../src/infrastructure/models/index.js';

const indexOf = (model, field) => model.schema.indexes().find(([fields]) => Object.keys(fields)[0] === field && Object.keys(fields).length === 1);

test('una solicitud abierta por correo, token por hash único y cola por estado', () => {
  const [, open] = indexOf(StoreApplication, 'applicantEmail');
  assert.equal(open.unique, true);
  assert.deepEqual(open.partialFilterExpression, { isOpen: true });
  const [, token] = indexOf(StoreApplication, 'draftTokenHash');
  assert.equal(token.unique, true);
  assert.ok(StoreApplication.schema.indexes().some(([fields]) => fields.status === 1 && fields.submittedAt === 1));
  assert.equal(StoreApplication.schema.path('draftTokenHash').options.select, false);
  assert.equal(StoreApplication.collection.collectionName, 'store_applications');
});

test('no hay campos en claro para la CLABE ni el número de identificación', () => {
  assert.equal(StoreApplication.schema.path('bank.clabe'), undefined);
  assert.ok(StoreApplication.schema.path('bank.clabeEncrypted'));
  assert.equal(StoreApplication.schema.path('legalRepresentative.idDocument.number'), undefined);
  assert.ok(StoreApplication.schema.path('legalRepresentative.idDocument.numberEncrypted'));
});

test('los códigos de verificación: un documento por correo y MongoDB lo borra cuando ya no guarda nada vigente', () => {
  assert.equal(indexOf(StoreApplicationVerification, 'email')[1].unique, true);
  assert.equal(indexOf(StoreApplicationVerification, 'purgeAt')[1].expireAfterSeconds, 0);
  for (const path of ['codeHash', 'issuedAt', 'attempts', 'failures', 'failuresSince', 'lockedUntil', 'seq']) assert.ok(StoreApplicationVerification.schema.path(path), path);
  assert.equal(StoreApplicationVerification.collection.collectionName, 'store_application_verifications');
});

test('los dos modelos sincronizan sus índices al arrancar', () => {
  assert.ok(models.includes(StoreApplication));
  assert.ok(models.includes(StoreApplicationVerification));
});

test('los documentos guardan public_id, formato, tamaño y fecha, nunca una URL; índice para la retención', () => {
  const paths = Object.keys(StoreApplication.schema.path('documents').schema.paths);
  for (const field of ['publicId', 'resourceType', 'format', 'bytes', 'uploadedAt', 'issuedOn', 'contentType']) assert.ok(paths.includes(field), field);
  const all = [
    ...paths,
    ...Object.keys(StoreApplication.schema.path('pendingUploads').schema.paths),
    ...Object.keys(StoreApplication.schema.path('documentAccessLog').schema.paths),
  ];
  assert.ok(!all.some(p => /url/i.test(p)));
  assert.ok(StoreApplication.schema.indexes().some(([fields]) => fields.status === 1 && fields.updatedAt === 1));
});
