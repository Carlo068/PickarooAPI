// ============================================================
// ALTA DE TIENDAS: decisiones de producto en un solo lugar (PIC-143)
//
// Las preguntas de producto siguen abiertas en PIC-150. Estos son los valores
// por omisión acordados; cambiar una decisión es cambiar este archivo:
//   · solo México (catálogos del SAT, Banxico y estados en mx-catalogs.js);
//   · se aceptan personas físicas y morales;
//   · la CLABE es obligatoria para enviar la solicitud;
//   · los repartidores son empleados de la tienda (rol DELIVERY en la solicitud).
// ============================================================

export const STORE_APPLICATION_CONFIG = Object.freeze({
  country: 'MX',
  personTypes: Object.freeze(['FISICA', 'MORAL']),
  clabeRequired: true,
  // Roles que puede declarar la solicitud para sus empleados iniciales. Nunca ADMIN ni OWNER:
  // el OWNER es el representante legal y ADMIN solo lo asigna Pickaroo. Quitar DELIVERY
  // si los repartidores dejan de ser empleados de la tienda.
  employeeRoles: Object.freeze(['MANAGER', 'STAFF', 'DELIVERY']),
  branches: Object.freeze({ min: 1, max: 20 }),
  employees: Object.freeze({ min: 0, max: 50 }),
  minRepresentativeAge: 18,

  // Código de verificación del correo del solicitante.
  verificationCodeTtlMs: 15 * 60_000,
  verificationCodeMaxAttempts: 5,
  // Mientras haya un código vigente, pedir otro antes de este tiempo no genera ni envía nada.
  verificationResendCooldownMs: 60_000,
  // Tras tantos códigos incorrectos en una ventana de 24 h, el correo queda bloqueado 24 h.
  maxFailedVerifications: 10,
  failedVerificationWindowMs: 24 * 60 * 60_000,
  verificationLockoutMs: 24 * 60 * 60_000,
  // Token opaco del borrador (solo se guarda su hash).
  draftTokenTtlMs: 30 * 24 * 60 * 60_000,

  // Límites por hora (Redis, enforceAuthRateLimit). `Ip` cuenta por IP y `Email` por correo.
  rateLimits: Object.freeze({
    startIp: 10,
    startEmail: 5,
    verifyIp: 30,
    verifyEmail: 15,
    saveIp: 300,
    submitIp: 30,
    statusIp: 300,
    // Documentos (PIC-145): cada operación cuenta por IP y por token; confirmar y quitar
    // consultan o borran en Cloudinary (su Admin API tiene cuota por hora).
    uploadIp: 120,
    uploadToken: 60,
    confirmIp: 120,
    confirmToken: 60,
    removeIp: 120,
    removeToken: 60,
  }),

  // Documentos de la solicitud (PIC-145). Nunca públicos: Cloudinary con type "authenticated".
  documents: Object.freeze({
    maxBytes: 10 * 1024 * 1024,
    // Tipos aceptados → cómo se guardan. PDF como recurso "raw" (se entrega tal cual) y su
    // public_id lleva la extensión; las imágenes como "image" con su formato de Cloudinary.
    contentTypes: Object.freeze({
      'application/pdf': Object.freeze({ resourceType: 'raw', format: 'pdf' }),
      'image/jpeg': Object.freeze({ resourceType: 'image', format: 'jpg' }),
      'image/png': Object.freeze({ resourceType: 'image', format: 'png' }),
    }),
    folder: 'pickaroo/private/store-applications',
    // Vida del permiso de carga: confirmar después responde UPLOAD_NOT_FOUND.
    uploadTtlMs: 10 * 60_000,
    // Cargas pedidas y aún sin confirmar por solicitud (las vencidas se descartan antes).
    maxPendingUploads: 10,
    // Cloudinary acepta una firma de carga hasta 1 hora después de su timestamp (no se puede
    // acortar). Un public_id descartado se vuelve a borrar al cerrarse esa ventana (+5 min de
    // margen) por si alguien lo subió con la misma firma después del primer borrado.
    signatureWindowMs: 65 * 60_000,
    // URL firmada de lectura para la revisión (PIC-146).
    deliveryTtlSeconds: 5 * 60,
    // Constancia de situación fiscal: emitida hace 90 días o menos al enviar.
    taxCertificateMaxAgeDays: 90,
    // Bitácora de accesos guardada en la solicitud (los más recientes).
    accessLogMax: 500,
    // Retención: borrar los archivos de solicitudes rechazadas y de borradores abandonados.
    // Huérfanos: archivos de la carpeta privada que ninguna solicitud referencia, con más de
    // 2 horas; por corrida, hasta `orphanMaxPages` páginas por tipo de recurso y `orphanMaxDeletes` borrados.
    retention: Object.freeze({
      rejectedDays: 90, abandonedDraftDays: 30, orphanMinAgeMs: 2 * 60 * 60_000, orphanPageSize: 500, orphanMaxPages: 10, orphanMaxDeletes: 500,
    }),
  }),
});

// Documentos de la solicitud (PIC-145). `personTypes` dice a quién aplica cada uno; `perBranch`
// reserva uno por sucursal; `required` si hace falta para enviar; `optionalForIdTypes` lo vuelve
// opcional con ese tipo de identificación (el pasaporte no tiene reverso); `issuedOn` pide la
// fecha de emisión que declara el solicitante.
export const DOCUMENT_SLOTS = Object.freeze([
  { kind: 'TAX_STATUS_CERTIFICATE', personTypes: ['FISICA', 'MORAL'], required: true, issuedOn: true }, // constancia de situación fiscal (≤ 3 meses)
  { kind: 'ID_FRONT', personTypes: ['FISICA', 'MORAL'], required: true }, // identificación del representante, frente
  { kind: 'ID_BACK', personTypes: ['FISICA', 'MORAL'], required: true, optionalForIdTypes: ['PASSPORT'] }, // reverso
  { kind: 'BANK_STATEMENT', personTypes: ['FISICA', 'MORAL'], required: true }, // carátula del estado de cuenta (CLABE)
  { kind: 'INCORPORATION_DEED', personTypes: ['MORAL'], required: true }, // acta constitutiva
  { kind: 'POWER_OF_ATTORNEY', personTypes: ['MORAL'], required: true }, // poder notarial del representante
  { kind: 'SANITARY_PERMIT', personTypes: ['FISICA', 'MORAL'], perBranch: true, required: true }, // aviso COFEPRIS o licencia
  { kind: 'BRANCH_ADDRESS_PROOF', personTypes: ['FISICA', 'MORAL'], perBranch: true, required: false }, // comprobante de domicilio de la sucursal
]);
