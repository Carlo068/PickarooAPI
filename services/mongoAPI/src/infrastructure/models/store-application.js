// STORE_APPLICATIONS (solicitudes públicas de alta de tienda) y
// STORE_APPLICATION_VERIFICATIONS (códigos de verificación del correo del solicitante).
//
// Un borrador se guarda por partes: ningún campo de las secciones es obligatorio
// aquí; la completitud se revisa al enviar (domain/store-application.js).
// La CLABE y el número de identificación se guardan cifrados (AES-256-GCM) junto
// con sus últimos 4 dígitos; el token del borrador y el código, solo como hash.
// Los documentos (PIC-145) están en Cloudinary con entrega "authenticated": aquí solo su
// public_id aleatorio, formato, tamaño y fecha; nunca una URL.
// Al aprobarla (PIC-146) la CLABE descifrada nunca sale de aquí: las sucursales creadas
// apuntan a la solicitud (Store.applicationId) para sus datos fiscales y bancarios.

import mongoose from 'mongoose';
import { main, sub, choice } from './helpers.js';
import { APPLICATION_STATUSES } from '../../domain/store-application.js';
import { REVIEW_SECTIONS } from '../../domain/store-application-review.js';
import { LEGAL_DOCUMENT_KINDS } from '../../domain/legal-documents.js';
import { DOCUMENT_SLOTS } from '../../domain/store-application-config.js';

const { Schema } = mongoose;

const addressFields = {
  street: String, exteriorNumber: String, interiorNumber: String, neighborhood: String,
  municipality: String, state: String, postalCode: String,
};

const company = sub({
  personType: String,
  legalName: String,
  tradeName: String,
  rfc: String,
  taxRegime: String,
  fiscalAddress: sub(addressFields),
  invoiceEmail: String,
  scianCode: String,
  website: String,
  socialLinks: { type: [String], default: undefined },
  incorporationDeed: sub({ deedNumber: String, notaryName: String, notaryNumber: String, date: String, mercantileFolio: String }),
});

const legalRepresentative = sub({
  firstName: String,
  lastName: String,
  secondLastName: String,
  curp: String,
  birthDate: String,
  position: String,
  mobilePhone: String,
  idDocument: sub({ type: { type: String }, numberEncrypted: String, numberLast4: String }),
  powerOfAttorney: sub({ deedNumber: String, notaryName: String, date: String }),
});

const branch = sub({
  name: String,
  address: sub({ ...addressFields, lat: Number, lng: Number }),
  phone: String,
  weeklySchedule: { type: [sub({ dayOfWeek: Number, open: String, close: String })], default: undefined },
  pickupEnabled: Boolean,
  deliveryEnabled: Boolean,
  deliveryFee: Number,
  freeDeliveryThreshold: Number,
  sanitaryPermit: sub({ type: { type: String }, number: String }),
});

const bank = sub({
  bankName: String,
  accountHolder: String,
  clabeEncrypted: String,
  clabeLast4: String,
  bankCode: String,
});

const employee = sub({
  name: String,
  email: String,
  phone: String,
  role: String,
  branchIndexes: { type: [Number], default: undefined },
  vehicleType: String,
  driverLicenseNumber: String,
});

// Lo que el revisor pide cambiar (CHANGES_REQUESTED, PIC-146).
const changeReason = sub({
  section: choice(REVIEW_SECTIONS),
  field: { type: String, default: null },
  message: { type: String, required: true },
});

const statusChange = sub({
  status: choice(APPLICATION_STATUSES),
  at: { type: Date, required: true },
  actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  reason: { type: String, default: null },
  reasons: { type: [changeReason], default: undefined },
});

// Avance del alta al aprobar (PIC-146, store-application-provisioning.js). Los ids de las
// sucursales y del OWNER se fijan al reclamar la aprobación: un reintento crea lo mismo.
const approval = sub({
  actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  startedAt: { type: Date, required: true },
  storeIds: { type: [Schema.Types.ObjectId], default: [] },
  ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  ownerExistingAccount: { type: Boolean, default: false },
  mongoCompletedAt: { type: Date, default: null },
  graphSyncedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
});

const legalAcceptance = sub({
  kind: choice(LEGAL_DOCUMENT_KINDS),
  version: { type: String, required: true },
  acceptedAt: { type: Date, required: true },
});

const DOCUMENT_KINDS = DOCUMENT_SLOTS.map(slot => slot.kind);
const RESOURCE_TYPES = ['image', 'raw'];

const documentSlot = sub({
  kind: choice(DOCUMENT_KINDS),
  branchIndex: { type: Number, default: null },
  status: choice(['MISSING', 'UPLOADED'], 'MISSING'),
  contentType: String,
  publicId: String,
  resourceType: { type: String, enum: RESOURCE_TYPES },
  format: String,
  bytes: Number,
  uploadedAt: Date,
  issuedOn: String, // YYYY-MM-DD declarada por el solicitante (constancia fiscal)
  ticketIssuedAt: Date, // cuándo se firmó su permiso de carga (ventana de la firma de Cloudinary)
});

// Carga pedida y aún sin confirmar (vence a los 10 minutos).
const pendingUpload = sub({
  uploadId: { type: String, required: true },
  kind: choice(DOCUMENT_KINDS),
  branchIndex: { type: Number, default: null },
  contentType: String,
  size: Number,
  issuedOn: String,
  publicId: { type: String, required: true },
  resourceType: { type: String, enum: RESOURCE_TYPES },
  format: String,
  ticketIssuedAt: Date,
  expiresAt: { type: Date, required: true },
});

// Archivo que la solicitud dejó de usar (reemplazado, quitado, carga vencida o rechazada, retención).
// Se anota en la misma escritura que lo suelta y se quita al borrarlo; mientras siga aquí, la
// retención lo reintenta a partir de `notBefore` (cierre de la ventana de la firma de carga).
const discardedAsset = sub({
  publicId: { type: String, required: true },
  resourceType: { type: String, enum: RESOURCE_TYPES },
  notBefore: Date,
});

// Quién vio qué documento y cuándo (revisión, PIC-146).
const documentAccess = sub({
  actorId: { type: String, required: true },
  kind: choice(DOCUMENT_KINDS),
  branchIndex: { type: Number, default: null },
  at: { type: Date, required: true },
});

const storeApplication = main({
  applicantEmail: { type: String, required: true, trim: true, lowercase: true },
  status: choice(APPLICATION_STATUSES, 'DRAFT'),
  // true mientras la solicitud no esté APPROVED ni REJECTED: una abierta por correo (índice parcial).
  isOpen: { type: Boolean, default: true },
  statusHistory: { type: [statusChange], default: [] },
  company: { type: company, default: undefined },
  legalRepresentative: { type: legalRepresentative, default: undefined },
  branches: { type: [branch], default: [] },
  bank: { type: bank, default: undefined },
  employees: { type: [employee], default: [] },
  acceptedLegalTexts: { type: [legalAcceptance], default: [] },
  documents: { type: [documentSlot], default: [] },
  pendingUploads: { type: [pendingUpload], default: [] },
  discardedAssets: { type: [discardedAsset], default: [] },
  documentAccessLog: { type: [documentAccess], default: [] },
  // Cuándo la retención borró sus archivos (store-application-document-retention.js).
  documentsPurgedAt: { type: Date, default: null },
  // Token opaco del borrador: solo su SHA-256 y su vencimiento.
  draftTokenHash: { type: String, select: false },
  draftTokenExpiresAt: { type: Date },
  // Cada guardado o envío la incrementa: una escritura solo aplica sobre la revisión que validó.
  revision: { type: Number, default: 0 },
  submittedAt: { type: Date, default: null },
  submittedFromIp: { type: String, default: null },
  submittedUserAgent: { type: String, default: null },
  // Revisión (PIC-146): quién la tomó y el avance del alta al aprobarla.
  reviewerId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  approval: { type: approval, default: undefined },
});

storeApplication.index({ applicantEmail: 1 }, { unique: true, partialFilterExpression: { isOpen: true }, name: 'one_open_application_per_email' });
storeApplication.index({ draftTokenHash: 1 }, { unique: true, sparse: true });
storeApplication.index({ status: 1, submittedAt: 1 }); // cola de revisión (PIC-146)
storeApplication.index({ applicantEmail: 1, createdAt: -1 });
storeApplication.index({ status: 1, updatedAt: 1 }); // retención de documentos

export const StoreApplication = mongoose.model('StoreApplication', storeApplication, 'store_applications');

// Un documento por correo: el código vigente (si hay) y el conteo de intentos fallidos
// que bloquea el correo 24 h. Sobrevive al canje del código para que el bloqueo no se
// evada pidiendo códigos nuevos.
const verification = new Schema({
  email: { type: String, required: true, trim: true, lowercase: true },
  codeHash: { type: String }, // HMAC del código vigente; ausente si no hay código
  issuedAt: { type: Date },
  expiresAt: { type: Date },
  attempts: { type: Number, default: 0 }, // intentos con el código vigente
  failures: { type: Number, default: 0 }, // códigos incorrectos desde failuresSince
  failuresSince: { type: Date },
  lockedUntil: { type: Date },
  seq: { type: Number, default: 0 }, // cada código nuevo la incrementa (escritura condicionada)
  purgeAt: { type: Date, required: true },
}, { timestamps: true });

verification.index({ email: 1 }, { unique: true });
// MongoDB borra el documento cuando ya no guarda nada vigente (código, ventana o bloqueo).
verification.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

export const StoreApplicationVerification = mongoose.model('StoreApplicationVerification', verification, 'store_application_verifications');
