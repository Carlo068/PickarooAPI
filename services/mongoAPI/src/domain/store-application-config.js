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
  }),
});

// Espacios reservados para documentos (la carga llega en PIC-145). `personTypes` dice a quién
// aplica cada uno; `perBranch` reserva uno por sucursal.
export const DOCUMENT_SLOTS = Object.freeze([
  { kind: 'TAX_STATUS_CERTIFICATE', personTypes: ['FISICA', 'MORAL'] }, // constancia de situación fiscal
  { kind: 'PROOF_OF_ADDRESS', personTypes: ['FISICA', 'MORAL'] }, // comprobante del domicilio fiscal
  { kind: 'REPRESENTATIVE_ID', personTypes: ['FISICA', 'MORAL'] }, // identificación del representante
  { kind: 'BANK_STATEMENT', personTypes: ['FISICA', 'MORAL'] }, // carátula del estado de cuenta (CLABE)
  { kind: 'INCORPORATION_DEED', personTypes: ['MORAL'] }, // acta constitutiva
  { kind: 'POWER_OF_ATTORNEY', personTypes: ['MORAL'] }, // poder del representante
  { kind: 'SANITARY_PERMIT', personTypes: ['FISICA', 'MORAL'], perBranch: true }, // aviso COFEPRIS o licencia
]);
