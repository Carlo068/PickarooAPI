// ============================================================
// TEXTOS LEGALES VIGENTES (registro de versiones)
//
// La solicitud de alta de tienda guarda qué versión aceptó el solicitante de
// cada texto. Al enviarla, cada consentimiento debe ser de la versión vigente
// de aquí. Los textos y sus versiones definitivas llegan en PIC-150: hasta
// entonces todas son "draft-2026-12". Publicar un texto nuevo = subir su versión.
// ============================================================

export const LEGAL_DOCUMENTS = Object.freeze({
  PRIVACY_NOTICE: Object.freeze({ field: 'privacyNotice', version: 'draft-2026-12' }),
  MERCHANT_TERMS: Object.freeze({ field: 'merchantTerms', version: 'draft-2026-12' }),
  TRUTHFULNESS_DECLARATION: Object.freeze({ field: 'truthfulnessDeclaration', version: 'draft-2026-12' }),
  DOCUMENT_VERIFICATION: Object.freeze({ field: 'documentVerification', version: 'draft-2026-12' }),
  EMPLOYEE_DATA_AUTHORIZATION: Object.freeze({ field: 'employeeDataAuthorization', version: 'draft-2026-12' }),
});

export const LEGAL_DOCUMENT_KINDS = Object.freeze(Object.keys(LEGAL_DOCUMENTS));

// Aviso de privacidad para empleados: lo acepta cada empleado al aceptar su invitación (PIC-149).
// No es parte de los consentimientos de la solicitud, por eso no está en LEGAL_DOCUMENTS.
export const EMPLOYEE_PRIVACY_NOTICE = Object.freeze({ kind: 'EMPLOYEE_PRIVACY_NOTICE', version: 'draft-2026-12' });

export const currentLegalVersion = kind => LEGAL_DOCUMENTS[kind]?.version ?? null;

// Tipo de texto a partir del campo del input de consentimientos (privacyNotice → PRIVACY_NOTICE).
export const legalKindForField = field => LEGAL_DOCUMENT_KINDS.find(kind => LEGAL_DOCUMENTS[kind].field === field) ?? null;
