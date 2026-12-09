// ============================================================
// REVISIÓN DE LAS SOLICITUDES DE ALTA DE TIENDA — resolvers (PIC-146)
//
// Todo exige sesión (UNAUTHENTICATED) y el permiso store_applications:review (FORBIDDEN;
// solo ADMIN). Consultas:
//   storeApplications(status?, search?, limit, offset)   la cola: { items, total }
//   storeApplication(id)                                  detalle completo, sensibles enmascarados
//   pendingStoreApplicationsCount                         SUBMITTED + IN_REVIEW
//   storeApplicationDocumentUrl(id, kind, branchIndex?)   URL firmada de 5 min (relee la
//                                                         solicitud y deja el registro de acceso)
// Mutaciones (escritura condicionada a la revisión leída; hasta 3 intentos):
//   startStoreApplicationReview(id)             SUBMITTED → IN_REVIEW (anota al revisor)
//   requestStoreApplicationChanges(id, reasons) IN_REVIEW → CHANGES_REQUESTED + correo
//   rejectStoreApplication(id, reason)          IN_REVIEW → REJECTED (cerrada) + correo
//   approveStoreApplication(id)                 IN_REVIEW → APPROVED (cerrada) + alta de la
//                                               tienda (store-application-provisioning.js);
//                                               sobre una APPROVED retoma o repite el resultado
// Los correos al solicitante no se esperan para responder bien: si fallan, solo un aviso.
// Ni la URL firmada ni los motivos van a logs ni a la bitácora.
// ============================================================

import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/errors.js';
import { statusHistoryEntry } from '../domain/store-application.js';
import {
  PENDING_REVIEW_STATUSES, REVIEW_QUEUE_SORT, actorIdsOf, applicationListFilter, applicationNotFoundError, applicationSummary,
  assertReviewTransition, isApplicationId, normalizeChangeReasons, normalizeRejectReason, pageArgs, reviewWarnings, reviewerApplicationView,
} from '../domain/store-application-review.js';
import {
  storeApplicationChangesRequestedEvent, storeApplicationRejectedEvent, storeApplicationReviewStartedEvent,
} from './security-events.js';

const MAX_WRITE_ATTEMPTS = 3;
const busyError = () => new DomainError('La solicitud cambió mientras se revisaba; inténtalo de nuevo.', 'SERVICE_UNAVAILABLE', { service: 'STORE_APPLICATION' });

/** Builds the reviewer-side store-application operations with explicit dependencies. */
export function createStoreApplicationReviewResolvers({
  StoreApplication, User, authorize, documentAccess, provisioning, sendEmail, emails, emitEvent, clock = () => new Date(),
}) {
  async function load(id) {
    if (!isApplicationId(id)) throw applicationNotFoundError(id);
    const app = await StoreApplication.findById(id, null, { lean: true });
    if (!app) throw applicationNotFoundError(id);
    return app;
  }

  async function namesOf(ids) {
    if (!ids.length) return new Map();
    const users = await User.find({ _id: { $in: ids } }, { name: 1 }, { lean: true });
    return new Map(users.map(u => [String(u._id), u.name ?? null]));
  }

  async function detail(app) {
    const emailsToCheck = [app.applicantEmail, ...(app.employees ?? []).map(e => e.email).filter(Boolean)];
    const [names, accounts, duplicateRfc] = await Promise.all([
      namesOf(actorIdsOf(app)),
      User.find({ email: { $in: emailsToCheck } }, { email: 1 }, { lean: true }),
      app.company?.rfc
        ? StoreApplication.countDocuments({ _id: { $ne: app._id }, status: 'APPROVED', 'company.rfc': app.company.rfc })
        : 0,
    ]);
    const warnings = reviewWarnings(app, { now: clock(), existingEmails: new Set(accounts.map(u => u.email)), duplicateRfc: duplicateRfc > 0 });
    return reviewerApplicationView(app, { names, warnings });
  }

  // Correo al solicitante tras un cambio ya guardado: nunca hace fallar la operación.
  async function notifyApplicant(app, mail) {
    try {
      await sendEmail({ to: app.applicantEmail, ...mail, idempotencyKey: `store-application-review:${randomUUID()}` });
    } catch {
      console.warn('No se pudo enviar al solicitante el correo de la revisión de su solicitud de alta de tienda.');
    }
  }

  // Lee, valida la transición y escribe condicionado a la revisión y al estado leídos.
  async function transition(id, to, buildUpdate) {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      const app = await load(id);
      assertReviewTransition(app.status, to);
      const result = await StoreApplication.updateOne(
        { _id: app._id, revision: app.revision, status: app.status },
        { ...buildUpdate(app, clock()), $inc: { revision: 1 } },
      );
      if (result.matchedCount) return load(id);
    }
    throw busyError();
  }

  return {
    Query: {
      storeApplications: async (_, { status = null, search = null, limit, offset }, ctx) => {
        authorize(ctx);
        const filter = applicationListFilter({ status, search });
        const page = pageArgs({ limit, offset });
        const [apps, total] = await Promise.all([
          StoreApplication.find(filter, null, { lean: true, sort: REVIEW_QUEUE_SORT, skip: page.offset, limit: page.limit }),
          StoreApplication.countDocuments(filter),
        ]);
        const names = await namesOf([...new Set(apps.map(a => a.reviewerId).filter(Boolean).map(String))]);
        return { items: apps.map(app => applicationSummary(app, names)), total };
      },

      storeApplication: async (_, { id }, ctx) => {
        authorize(ctx);
        return detail(await load(id));
      },

      pendingStoreApplicationsCount: async (_, __, ctx) => {
        authorize(ctx);
        return StoreApplication.countDocuments({ status: { $in: [...PENDING_REVIEW_STATUSES] } });
      },

      // Siempre sobre la solicitud recién leída: el documento pudo reemplazarse o purgarse.
      storeApplicationDocumentUrl: async (_, { id, kind, branchIndex = null }, ctx) => {
        const actor = authorize(ctx);
        const app = await load(id);
        const { url, expiresAt } = await documentAccess.signedDocumentUrl(app, kind, branchIndex ?? null, { actor, ctx });
        return { url, expiresAt };
      },
    },

    Mutation: {
      startStoreApplicationReview: async (_, { id }, ctx) => {
        const actor = authorize(ctx);
        const app = await transition(id, 'IN_REVIEW', (_app, now) => ({
          $set: { status: 'IN_REVIEW', reviewerId: actor.id },
          $push: { statusHistory: statusHistoryEntry('IN_REVIEW', now, { actorId: actor.id }) },
        }));
        emitEvent(storeApplicationReviewStartedEvent({ applicationId: app._id }), ctx);
        return detail(app);
      },

      requestStoreApplicationChanges: async (_, { id, reasons }, ctx) => {
        const actor = authorize(ctx);
        const clean = normalizeChangeReasons(reasons);
        const app = await transition(id, 'CHANGES_REQUESTED', (_app, now) => ({
          $set: { status: 'CHANGES_REQUESTED' },
          $push: { statusHistory: { ...statusHistoryEntry('CHANGES_REQUESTED', now, { actorId: actor.id }), reasons: clean } },
        }));
        emitEvent(storeApplicationChangesRequestedEvent({ applicationId: app._id }), ctx);
        await notifyApplicant(app, emails.changesRequested({ tradeName: app.company?.tradeName ?? null, reasons: clean }));
        return detail(app);
      },

      rejectStoreApplication: async (_, { id, reason }, ctx) => {
        const actor = authorize(ctx);
        const text = normalizeRejectReason(reason);
        const app = await transition(id, 'REJECTED', (_app, now) => ({
          $set: { status: 'REJECTED', isOpen: false },
          $push: { statusHistory: statusHistoryEntry('REJECTED', now, { actorId: actor.id, reason: text }) },
        }));
        emitEvent(storeApplicationRejectedEvent({ applicationId: app._id }), ctx);
        await notifyApplicant(app, emails.rejected({ tradeName: app.company?.tradeName ?? null, reason: text }));
        return detail(app);
      },

      approveStoreApplication: async (_, { id }, ctx) => {
        const actor = authorize(ctx);
        for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
          const app = await load(id);
          let result;
          if (app.status === 'APPROVED' && app.approval) {
            result = await provisioning.resume(app, ctx);
          } else {
            assertReviewTransition(app.status, 'APPROVED');
            result = await provisioning.approve(app, actor, ctx);
            if (!result) continue;
          }
          const { applicationId, ...rest } = result;
          return { ...rest, application: await detail(await load(String(applicationId))) };
        }
        throw busyError();
      },
    },
  };
}
