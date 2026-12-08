// ============================================================
// SOLICITUD PÚBLICA DE ALTA DE TIENDA — resolvers (PIC-144)
//
//   startStoreApplication(email)              código de 6 dígitos por correo; siempre { accepted: true }
//   verifyStoreApplicationEmail(email, code)  canjea el código por un token opaco del borrador (30 días)
//   saveStoreApplicationDraft(token, input)   guarda por partes (DRAFT o CHANGES_REQUESTED)
//   submitStoreApplication(token)             validación completa → SUBMITTED + evento de auditoría
//   storeApplicationStatus(token)             estado, historial y datos enmascarados
//
// Documentos (PIC-145), privados en Cloudinary (store-application-storage.js):
//   requestStoreApplicationUpload(token, kind, branchIndex?, contentType, size, issuedOn?)
//                                             permiso de carga firmado (10 min) con public_id aleatorio
//   confirmStoreApplicationUpload(token, uploadId)
//                                             comprueba el archivo con la Admin API → espacio UPLOADED
//                                             (reemplazar borra el archivo anterior)
//   removeStoreApplicationDocument(token, kind, branchIndex?)
//                                             vuelve el espacio a MISSING y borra el archivo
// Sin Cloudinary (`storage` null) esas tres responden SERVICE_UNAVAILABLE
// (STORE_APPLICATION_DOCUMENTS); el resto del alta sigue funcionando, pero sin documentos
// no se puede enviar. Todo archivo que la solicitud suelta se anota en `discardedAssets` en
// la misma escritura (tombstoneFor), se borra enseguida si se puede y su entrada se quita con
// $pull; lo pendiente lo termina la retención (store-application-document-retention.js).
//
// Sin cuenta ni sesión: el token del borrador es la credencial. Se guarda solo su
// SHA-256; el código, como HMAC (store-application-crypto.js), con 15 min y 5 intentos.
// Mientras haya un código vigente, pedir otro antes de 60 s no hace nada; 10 códigos
// incorrectos en 24 h bloquean el correo 24 h (RATE_LIMITED).
// Sin llave de cifrado (`cipher` null) todo responde SERVICE_UNAVAILABLE (STORE_APPLICATION).
// Las dependencias llegan explícitas para probar sin MongoDB ni Redis.
// ============================================================

import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/errors.js';
import { STORE_APPLICATION_CONFIG as CONFIG } from '../domain/store-application-config.js';
import {
  EDITABLE_STATUSES, applicationView, applyConsents, assertApplicationEditable, assertApplicationTransition,
  assertSubmittable, assertValidDraft, createDraftToken, createVerificationCode, documentSlots, draftTokenExpiresAt,
  employeeForStorage, hashDraftToken, isWellFormedApplicantEmail, isWellFormedDraftToken, isWellFormedVerificationCode,
  lastFour, mergeSection, normalizeApplicantEmail, normalizeApplicationInput, pruneEmployeeBranches, statusHistoryEntry,
  tokenInvalidError, verificationCodeExpiresAt, withoutNulls,
} from '../domain/store-application.js';
import {
  OTHER_RESOURCE_TYPE, assertDocumentTarget, assertDocumentFile, documentsDroppedWarnings, droppedDocumentSlots, isPdfHeader,
  isTombstoneDue, isUploadLive, issueDateFor, missingSlot, newPendingUpload, prunePendingUploads, slotKey, tombstoneFor,
  uploadMismatch, uploadedSlot,
} from '../domain/store-application-documents.js';
import { ENCRYPTED_FIELDS } from './store-application-crypto.js';
import { documentsUnavailableError } from './store-application-storage.js';
import { storeApplicationSubmittedEvent } from './security-events.js';

const MAX_WRITE_ATTEMPTS = 3;
const LIMITS = CONFIG.rateLimits;
const CODE_FIELDS = { codeHash: 1, issuedAt: 1, expiresAt: 1 };

const unavailableError = () => new DomainError('El alta de tiendas no está disponible temporalmente.', 'SERVICE_UNAVAILABLE', { service: 'STORE_APPLICATION' });
const busyError = () => new DomainError('La solicitud cambió mientras se guardaba; inténtalo de nuevo.', 'SERVICE_UNAVAILABLE', { service: 'STORE_APPLICATION' });
const codeExpiredError = () => new DomainError('El código venció o ya no tiene intentos; solicita uno nuevo.', 'VERIFICATION_CODE_EXPIRED');
const codeInvalidError = attemptsRemaining => new DomainError(
  'El código no es correcto.',
  'VERIFICATION_CODE_INVALID',
  attemptsRemaining === undefined ? {} : { attemptsRemaining },
);
const lockedError = (lockedUntil, now) => new DomainError('Demasiados códigos incorrectos; intenta de nuevo más tarde.', 'RATE_LIMITED', {
  retryAfterSeconds: Math.max(Math.ceil((new Date(lockedUntil).getTime() - now.getTime()) / 1000), 1),
});

const uploadNotFoundError = () => new DomainError('La carga no existe o ya venció; pide otra.', 'UPLOAD_NOT_FOUND');
const uploadFailedError = reason => new DomainError('El archivo subido no coincide con la carga pedida.', 'UPLOAD_VERIFICATION_FAILED', { reason });

const isEmpty = value => value == null || (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length);

/** Builds the public store-application operations with explicit infrastructure dependencies. */
export function createStoreApplicationResolvers({
  StoreApplication,
  StoreApplicationVerification,
  cipher,
  enforceRateLimit,
  sendEmail,
  buildEmail,
  emitEvent,
  storage = null,
  clock = () => new Date(),
}) {
  const requireEnabled = () => { if (!cipher) throw unavailableError(); };
  const requireDocuments = () => { requireEnabled(); if (!storage) throw documentsUnavailableError(); };
  const purgeAt = now => new Date(now.getTime() + CONFIG.failedVerificationWindowMs);

  async function retryOnDuplicate(work) {
    try {
      return await work();
    } catch (error) {
      if (error?.code !== 11000) throw error;
      return work(); // dos peticiones simultáneas del mismo correo: la segunda encuentra la primera
    }
  }

  async function loadByToken(token, now) {
    if (!isWellFormedDraftToken(token)) throw tokenInvalidError();
    const app = await StoreApplication.findOne(
      { draftTokenHash: hashDraftToken(token), draftTokenExpiresAt: { $gt: now } },
      null,
      { lean: true },
    );
    if (!app) throw tokenInvalidError();
    return app;
  }

  const reloadView = async (id, options) => applicationView(await StoreApplication.findById(id, null, { lean: true }), options);

  // Después de anotarlos en `discardedAssets`: los borra (image y raw) y quita con $pull las
  // entradas ya vencidas que se borraron. Nunca falla la operación que lo llamó.
  async function purgeDiscarded(applicationId, tombstones, now) {
    if (!storage || !tombstones.length) return;
    const done = [];
    for (const entry of tombstones) {
      try {
        await storage.deleteEverywhere(entry.publicId);
        if (isTombstoneDue(entry, now)) done.push(entry.publicId);
      } catch {
        console.warn('No se pudo borrar un documento descartado de una solicitud de alta de tienda; queda para la retención.');
      }
    }
    if (!done.length) return;
    await StoreApplication.updateOne({ _id: applicationId }, { $pull: { discardedAssets: { publicId: { $in: done } } } })
      .catch(() => console.warn('No se pudo actualizar los documentos descartados de una solicitud de alta de tienda.'));
  }

  const discard = tombstones => ({ discardedAssets: { $each: tombstones } });
  const rateLimitToken = (action, ctx, limit, token) => enforceRateLimit(action, ctx, limit, hashDraftToken(token));

  // El archivo subido contra la carga pedida. La firma de carga no fija el tipo de recurso: si
  // aparece con el otro tipo es TYPE_MISMATCH. Un PDF se comprueba por su contenido (%PDF-);
  // en las imágenes basta el formato que detecta Cloudinary.
  async function verifyUpload(upload, now) {
    const [asset, other] = await Promise.all([
      storage.fetchAsset(upload),
      storage.fetchAsset({ publicId: upload.publicId, resourceType: OTHER_RESOURCE_TYPE[upload.resourceType] }),
    ]);
    if (other) return { asset, reason: 'TYPE_MISMATCH' };
    const reason = uploadMismatch(asset, upload);
    if (reason) return { asset, reason };
    if (upload.resourceType === 'raw' && !isPdfHeader(await storage.readHead(upload, 5, now))) return { asset, reason: 'CONTENT_MISMATCH' };
    return { asset, reason: null };
  }

  const currentSlots = app => documentSlots(app.company?.personType ?? null, (app.branches ?? []).length, app.documents ?? []);
  const writeGuarded = (app, update) => StoreApplication.updateOne(
    { _id: app._id, revision: app.revision, status: { $in: EDITABLE_STATUSES } },
    { ...update, $inc: { revision: 1 } },
  );

  // Lo validado se convierte a lo que se guarda: CLABE y número de identificación cifrados,
  // atados a la solicitud y al campo (AAD).
  function representativeForStorage(applicationId, merged, patch) {
    if (!merged?.idDocument) return merged;
    const { number, ...idDocument } = merged.idDocument;
    if (patch?.idDocument?.number === null) {
      delete idDocument.numberEncrypted;
      delete idDocument.numberLast4;
    } else if (number) {
      idDocument.numberEncrypted = cipher.encrypt(number, { applicationId, field: ENCRYPTED_FIELDS.ID_NUMBER });
      idDocument.numberLast4 = lastFour(number);
    }
    return withoutNulls({ ...merged, idDocument });
  }

  function bankForStorage(applicationId, merged, patch) {
    if (!merged) return merged;
    const { clabe, ...out } = merged;
    if (patch?.clabe === null) {
      delete out.clabeEncrypted;
      delete out.clabeLast4;
      delete out.bankCode;
    } else if (clabe) {
      out.clabeEncrypted = cipher.encrypt(clabe, { applicationId, field: ENCRYPTED_FIELDS.CLABE });
      out.clabeLast4 = lastFour(clabe);
      out.bankCode = clabe.slice(0, 3);
    }
    return out;
  }

  return {
    Query: {
      storeApplicationStatus: async (_, { token }, ctx) => {
        requireEnabled();
        await enforceRateLimit('store-application-status', ctx, LIMITS.statusIp);
        return applicationView(await loadByToken(token, clock()));
      },
    },

    Mutation: {
      startStoreApplication: async (_, { email }, ctx) => {
        requireEnabled();
        const normalized = normalizeApplicantEmail(email).slice(0, 320);
        await enforceRateLimit('store-application-start', ctx, LIMITS.startIp);
        await enforceRateLimit('store-application-start-email', ctx, LIMITS.startEmail, normalized);
        if (!isWellFormedApplicantEmail(normalized)) return { accepted: true };

        const now = clock();
        const current = await StoreApplicationVerification.findOne({ email: normalized }, null, { lean: true });
        // Bloqueado, o con un código vigente de hace menos de 60 s: no se genera ni se envía nada.
        if (current?.lockedUntil && current.lockedUntil > now) return { accepted: true };
        const live = current?.codeHash && current.expiresAt > now;
        if (live && current.issuedAt && now.getTime() - new Date(current.issuedAt).getTime() < CONFIG.verificationResendCooldownMs) {
          return { accepted: true };
        }

        const code = createVerificationCode();
        const codeHash = cipher.hashVerificationCode(normalized, code);
        const fresh = { codeHash, issuedAt: now, expiresAt: verificationCodeExpiresAt(now), attempts: 0, purgeAt: purgeAt(now) };
        let written;
        if (!current) {
          const created = await StoreApplicationVerification.findOneAndUpdate(
            { email: normalized },
            { $setOnInsert: { ...fresh, failures: 0, seq: 1 } },
            { upsert: true, new: true, lean: true },
          ).catch(error => { if (error?.code === 11000) return null; throw error; });
          written = created?.codeHash === codeHash; // otra petición simultánea ganó: no se envía
        } else {
          // Solo si nadie generó otro código desde la lectura.
          const result = await StoreApplicationVerification.updateOne(
            { email: normalized, seq: current.seq ?? 0 },
            { $set: fresh, $inc: { seq: 1 } },
          );
          written = result.matchedCount === 1;
        }
        if (!written) return { accepted: true };

        // El envío no se espera: la respuesta no depende del proveedor de correo.
        void Promise.resolve()
          .then(() => sendEmail({
            to: normalized,
            subject: 'Tu código para vender en Pickaroo',
            ...buildEmail(code),
            idempotencyKey: `store-application-code:${randomUUID()}`,
          }))
          .catch(() => console.warn('No se pudo entregar un código de solicitud de alta de tienda.'));
        return { accepted: true };
      },

      verifyStoreApplicationEmail: async (_, { email, code }, ctx) => {
        requireEnabled();
        const normalized = normalizeApplicantEmail(email).slice(0, 320);
        await enforceRateLimit('store-application-verify', ctx, LIMITS.verifyIp);
        await enforceRateLimit('store-application-verify-email', ctx, LIMITS.verifyEmail, normalized);
        const now = clock();
        const max = CONFIG.verificationCodeMaxAttempts;

        const record = await StoreApplicationVerification.findOne({ email: normalized }, null, { lean: true });
        if (record?.lockedUntil && record.lockedUntil > now) throw lockedError(record.lockedUntil, now);
        if (!record?.codeHash) throw codeInvalidError(); // nunca hubo código (o ya se usó)
        if (!(record.expiresAt > now) || record.attempts >= max) throw codeExpiredError();

        // Cada intento se cuenta ANTES de comparar (atómico): 5 intentos aunque lleguen a la vez.
        const counted = await StoreApplicationVerification.findOneAndUpdate(
          { _id: record._id, codeHash: record.codeHash, expiresAt: { $gt: now }, attempts: { $lt: max } },
          { $inc: { attempts: 1 } },
          { new: true, lean: true },
        );
        if (!counted) throw codeExpiredError();

        if (!isWellFormedVerificationCode(code) || !cipher.verificationCodeMatches(normalized, code, record.codeHash)) {
          const windowOpen = record.failuresSince
            && now.getTime() - new Date(record.failuresSince).getTime() < CONFIG.failedVerificationWindowMs;
          const failed = await StoreApplicationVerification.findOneAndUpdate(
            { _id: record._id },
            windowOpen ? { $inc: { failures: 1 } } : { $set: { failures: 1, failuresSince: now } },
            { new: true, lean: true },
          );
          if (failed && failed.failures >= CONFIG.maxFailedVerifications) {
            const lockedUntil = new Date(now.getTime() + CONFIG.verificationLockoutMs);
            await StoreApplicationVerification.updateOne(
              { _id: record._id },
              { $set: { lockedUntil, purgeAt: lockedUntil, attempts: 0 }, $unset: CODE_FIELDS },
            );
            throw lockedError(lockedUntil, now);
          }
          throw codeInvalidError(Math.max(max - counted.attempts, 0));
        }

        // Una solicitud abierta por correo: se retoma la existente o se abre un borrador nuevo.
        // El token anterior deja de servir. Si esto falla, el código sigue vigente.
        const token = createDraftToken();
        const expiresAt = draftTokenExpiresAt(now);
        await retryOnDuplicate(() => StoreApplication.findOneAndUpdate(
          { applicantEmail: normalized, isOpen: true },
          {
            $set: { draftTokenHash: hashDraftToken(token), draftTokenExpiresAt: expiresAt },
            $setOnInsert: {
              status: 'DRAFT',
              statusHistory: [statusHistoryEntry('DRAFT', now)],
              documents: documentSlots(null, 0),
              revision: 0,
            },
          },
          { upsert: true, new: true, lean: true },
        ));
        // Recién ahora se consume el código (un solo uso) y se limpian los fallos.
        await StoreApplicationVerification.updateOne(
          { _id: record._id, codeHash: record.codeHash },
          { $set: { attempts: 0, failures: 0 }, $unset: { ...CODE_FIELDS, failuresSince: 1 } },
        );
        return { token, expiresAt };
      },

      saveStoreApplicationDraft: async (_, { token, input }, ctx) => {
        requireEnabled();
        await enforceRateLimit('store-application-save', ctx, LIMITS.saveIp);
        const sections = normalizeApplicationInput(input);
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          const now = clock();
          const app = await loadByToken(token, now);
          assertApplicationEditable(app.status);
          const applicationId = String(app._id);

          // Secciones objeto: campo por campo sobre lo guardado (así se cruzan RFC y régimen con
          // personType, o CURP con la fecha). Listas: se reemplazan completas.
          const merged = {};
          if ('company' in sections) merged.company = mergeSection(app.company, sections.company);
          if ('legalRepresentative' in sections) merged.legalRepresentative = mergeSection(app.legalRepresentative, sections.legalRepresentative);
          if ('branches' in sections) merged.branches = withoutNulls(sections.branches ?? []);
          if ('bank' in sections) merged.bank = mergeSection(app.bank, sections.bank);
          if ('employees' in sections) merged.employees = withoutNulls(sections.employees ?? []);
          if ('consents' in sections) merged.consents = sections.consents;
          assertValidDraft(merged, { applicantEmail: app.applicantEmail, now });

          const $set = {};
          const $unset = {};
          const put = (path, value) => { if (isEmpty(value)) $unset[path] = 1; else $set[path] = value; };
          if ('company' in merged) put('company', merged.company);
          if ('legalRepresentative' in merged) {
            put('legalRepresentative', representativeForStorage(applicationId, merged.legalRepresentative, sections.legalRepresentative));
          }
          if ('branches' in merged) $set.branches = merged.branches;
          if ('bank' in merged) put('bank', bankForStorage(applicationId, merged.bank, sections.bank));

          // Si cambiaron las sucursales, los empleados pierden los índices que ya no existen (con aviso).
          let employees = 'employees' in merged ? merged.employees : null;
          let warnings = [];
          if ('branches' in merged) {
            ({ employees, warnings } = pruneEmployeeBranches(employees ?? app.employees ?? [], merged.branches.length));
            if (!warnings.length && !('employees' in merged)) employees = null;
          }
          if (employees) $set.employees = employees.map(employeeForStorage);

          if ('consents' in merged) $set.acceptedLegalTexts = applyConsents(app.acceptedLegalTexts, merged.consents, now);
          const personType = ('company' in merged ? merged.company : app.company)?.personType ?? null;
          const branchCount = ('branches' in merged ? merged.branches : app.branches ?? []).length;
          $set.documents = documentSlots(personType, branchCount, app.documents);
          // Los documentos cargados de espacios que desaparecen se descartan (con aviso).
          const dropped = droppedDocumentSlots(app.documents, $set.documents);
          const tombstones = dropped.map(slot => tombstoneFor(slot, now));

          const update = { $set, $inc: { revision: 1 } };
          if (Object.keys($unset).length) update.$unset = $unset;
          if (tombstones.length) update.$push = discard(tombstones);
          const result = await StoreApplication.updateOne(
            { _id: app._id, revision: app.revision, status: { $in: EDITABLE_STATUSES } },
            update,
          );
          if (result.matchedCount) {
            await purgeDiscarded(app._id, tombstones, now);
            return reloadView(app._id, { warnings: [...warnings, ...documentsDroppedWarnings(dropped)] });
          }
        }
        throw busyError();
      },

      requestStoreApplicationUpload: async (_, { token, kind, branchIndex = null, contentType, size, issuedOn = null }, ctx) => {
        requireDocuments();
        await enforceRateLimit('store-application-upload', ctx, LIMITS.uploadIp);
        await rateLimitToken('store-application-upload-token', ctx, LIMITS.uploadToken, token);
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          const now = clock();
          const app = await loadByToken(token, now);
          assertApplicationEditable(app.status);
          assertDocumentTarget(app, kind, branchIndex);
          const type = assertDocumentFile({ contentType, size });
          const upload = newPendingUpload({ kind, branchIndex, contentType: type, size, issuedOn: issueDateFor(kind, issuedOn, now), now });
          // Las cargas vencidas salen; su archivo (si llegó) se borra al cerrarse la ventana de la firma.
          const { kept, discarded } = prunePendingUploads(app.pendingUploads ?? [], now);
          const update = { $set: { pendingUploads: [...kept, upload] } };
          if (discarded.length) update.$push = discard(discarded.map(u => tombstoneFor(u, now)));
          const result = await writeGuarded(app, update);
          if (!result.matchedCount) continue;
          const { url, fields } = storage.signUpload(upload, now);
          return {
            uploadId: upload.uploadId,
            uploadUrl: url,
            fields: Object.entries(fields).map(([name, value]) => ({ name, value: String(value) })),
            expiresAt: upload.expiresAt,
            maxBytes: CONFIG.documents.maxBytes,
          };
        }
        throw busyError();
      },

      confirmStoreApplicationUpload: async (_, { token, uploadId }, ctx) => {
        requireDocuments();
        await enforceRateLimit('store-application-confirm', ctx, LIMITS.confirmIp);
        await rateLimitToken('store-application-confirm-token', ctx, LIMITS.confirmToken, token);
        let checked; // Cloudinary se consulta una sola vez aunque haya reintentos: { asset, reason }
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          const now = clock();
          const app = await loadByToken(token, now);
          assertApplicationEditable(app.status);
          const pending = app.pendingUploads ?? [];
          const upload = typeof uploadId === 'string' ? pending.find(u => u.uploadId === uploadId) : null;
          if (!upload || !isUploadLive(upload, now)) throw uploadNotFoundError();
          const remaining = pending.filter(u => u !== upload);

          // El espacio pudo desaparecer desde que se pidió (otro tipo de persona, menos sucursales).
          let targetError = null;
          try { assertDocumentTarget(app, upload.kind, upload.branchIndex); } catch (error) { targetError = error; }
          if (!checked && !targetError) checked = await verifyUpload(upload, now);
          // Aún no llega: la carga sigue pendiente y se puede reintentar hasta que venza.
          if (!targetError && checked.reason === 'NOT_UPLOADED') throw uploadFailedError('NOT_UPLOADED');
          if (targetError || checked.reason) {
            const tombstones = [tombstoneFor(upload, now)];
            const result = await writeGuarded(app, { $set: { pendingUploads: remaining }, $push: discard(tombstones) });
            if (!result.matchedCount) continue;
            await purgeDiscarded(app._id, tombstones, now);
            throw targetError ?? uploadFailedError(checked.reason);
          }

          const slots = currentSlots(app);
          const index = slots.findIndex(slot => slotKey(slot.kind, slot.branchIndex) === slotKey(upload.kind, upload.branchIndex));
          const previous = slots[index];
          slots[index] = uploadedSlot(upload, checked.asset, now);
          const tombstones = previous.publicId && previous.publicId !== upload.publicId ? [tombstoneFor(previous, now)] : [];
          const update = { $set: { documents: slots, pendingUploads: remaining } };
          if (tombstones.length) update.$push = discard(tombstones); // reemplazo: el anterior se borra
          const result = await writeGuarded(app, update);
          if (!result.matchedCount) continue;
          await purgeDiscarded(app._id, tombstones, now);
          return reloadView(app._id);
        }
        throw busyError();
      },

      removeStoreApplicationDocument: async (_, { token, kind, branchIndex = null }, ctx) => {
        requireDocuments();
        await enforceRateLimit('store-application-remove', ctx, LIMITS.removeIp);
        await rateLimitToken('store-application-remove-token', ctx, LIMITS.removeToken, token);
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          const now = clock();
          const app = await loadByToken(token, now);
          assertApplicationEditable(app.status);
          assertDocumentTarget(app, kind, branchIndex);
          const slots = currentSlots(app);
          const index = slots.findIndex(slot => slotKey(slot.kind, slot.branchIndex) === slotKey(kind, branchIndex));
          const previous = slots[index];
          if (previous.status !== 'UPLOADED') return applicationView(app); // ya faltaba: nada que hacer
          slots[index] = missingSlot(previous);
          const tombstones = previous.publicId ? [tombstoneFor(previous, now)] : [];
          const update = { $set: { documents: slots } };
          if (tombstones.length) update.$push = discard(tombstones);
          const result = await writeGuarded(app, update);
          if (!result.matchedCount) continue;
          await purgeDiscarded(app._id, tombstones, now);
          return reloadView(app._id);
        }
        throw busyError();
      },

      submitStoreApplication: async (_, { token }, ctx) => {
        requireEnabled();
        await enforceRateLimit('store-application-submit', ctx, LIMITS.submitIp);
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          const now = clock();
          const app = await loadByToken(token, now);
          assertApplicationEditable(app.status);
          assertApplicationTransition(app.status, 'SUBMITTED');
          assertSubmittable(app, { now });

          // Solo si nadie guardó ni movió la solicitud desde que se validó.
          const result = await StoreApplication.updateOne(
            { _id: app._id, revision: app.revision, status: app.status },
            {
              $set: {
                status: 'SUBMITTED',
                submittedAt: now,
                submittedFromIp: String(ctx.ip ?? 'unknown').slice(0, 256),
                submittedUserAgent: String(ctx.userAgent ?? 'unknown').slice(0, 256),
              },
              $push: { statusHistory: statusHistoryEntry('SUBMITTED', now) },
              $inc: { revision: 1 },
            },
          );
          if (result.matchedCount) {
            emitEvent(storeApplicationSubmittedEvent({ applicationId: app._id }), ctx);
            return reloadView(app._id);
          }
        }
        throw busyError();
      },
    },
  };
}
