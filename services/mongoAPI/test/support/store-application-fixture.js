// Datos válidos de una solicitud de alta de tienda (persona moral) para las pruebas.
// RFC, CURP y CLABE son ejemplos públicos con dígito verificador correcto.
import { LEGAL_DOCUMENTS } from '../../src/domain/legal-documents.js';

export const APPLICANT_EMAIL = 'duena@frutas.test';
export const NOW = new Date('2026-12-08T12:00:00Z');

export const companyInput = () => ({
  personType: 'MORAL',
  legalName: 'Frutería Éxito',
  tradeName: 'Frutas Éxito',
  rfc: 'EKU9003173C9',
  taxRegime: '601',
  fiscalAddress: {
    street: 'Av. Reforma', exteriorNumber: '100', neighborhood: 'Juárez', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06600',
  },
  invoiceEmail: 'facturas@frutas.test',
  scianCode: '461130',
  website: 'https://frutas.test',
  socialLinks: ['https://instagram.com/frutas'],
  incorporationDeed: { deedNumber: '1234', notaryName: 'Lic. Notario', notaryNumber: '15', date: '2010-05-01', mercantileFolio: 'FME-998' },
});

export const representativeInput = () => ({
  firstName: 'Gabriela',
  lastName: 'Hernández',
  secondLastName: 'García',
  curp: 'HEGG560427MVZRRL04',
  birthDate: '1956-04-27',
  position: 'Administradora única',
  mobilePhone: '55 1234 5678',
  idDocument: { type: 'INE', number: 'IDMEX1234567890' },
  powerOfAttorney: { deedNumber: '5678', notaryName: 'Lic. Notario', date: '2015-03-10' },
});

export const branchInput = () => ({
  name: 'Sucursal Centro',
  address: {
    street: 'Madero', exteriorNumber: '5', neighborhood: 'Centro', municipality: 'Cuauhtémoc', state: 'CMX', postalCode: '06000', lat: 19.4326, lng: -99.1332,
  },
  phone: '5587654321',
  weeklySchedule: [{ dayOfWeek: 1, open: '08:00', close: '20:00' }],
  pickupEnabled: true,
  deliveryEnabled: true,
  deliveryFee: 35,
  freeDeliveryThreshold: 500,
  sanitaryPermit: { type: 'COFEPRIS_NOTICE', number: 'AV-2026-001' },
});

export const bankInput = () => ({ bankName: 'Banamex', clabe: '002010077777777771', accountHolder: 'FRUTERIA EXITO' });

export const employeesInput = () => ([
  { name: 'Mario Gerente', email: 'mario@frutas.test', role: 'MANAGER', branchIndexes: [0] },
  { name: 'Rita Reparto', email: 'rita@frutas.test', phone: '5511112222', role: 'DELIVERY', branchIndexes: [0], vehicleType: 'MOTORCYCLE', driverLicenseNumber: 'LIC-12345' },
]);

export const consentsInput = () => Object.fromEntries(
  Object.values(LEGAL_DOCUMENTS).map(({ field, version }) => [field, { accepted: true, version }]),
);

export const fullInput = () => ({
  company: companyInput(),
  legalRepresentative: representativeInput(),
  branches: [branchInput()],
  bank: bankInput(),
  employees: employeesInput(),
  consents: consentsInput(),
});

// Espacios de documentos ya cargados (PIC-145), como los deja confirmStoreApplicationUpload.
// La constancia fiscal se declara emitida 10 días antes de NOW.
export const ISSUED_ON = '2026-11-28';
export async function uploadedDocuments(personType, branchCount) {
  const { documentSlots } = await import('../../src/domain/store-application-documents.js');
  return documentSlots(personType, branchCount).map((slot, i) => ({
    ...slot,
    status: 'UPLOADED',
    contentType: 'application/pdf',
    publicId: `pickaroo/private/store-applications/test${i}.pdf`,
    resourceType: 'raw',
    format: 'pdf',
    bytes: 1000 + i,
    uploadedAt: NOW,
    ...(slot.kind === 'TAX_STATUS_CERTIFICATE' ? { issuedOn: ISSUED_ON } : {}),
  }));
}
