// ============================================================
// CATÁLOGOS DE MÉXICO para el alta de tiendas (datos puros)
//
//   TAX_REGIMES     c_RegimenFiscal del SAT (CFDI 4.0) con su aplicación a
//                   persona física y moral.
//   MEXICAN_STATES  las 32 entidades: clave ISO 3166-2:MX (la que viaja por la
//                   API), clave de entidad de la CURP (RENAPO) y los dos primeros
//                   dígitos de sus códigos postales (SEPOMEX).
//   BANKS           claves de institución de la CLABE (catálogo SPEI de Banxico).
//                   Subconjunto: los bancos y las instituciones de pago más usados.
//                   Si un comercio trae una CLABE válida de otra institución,
//                   agregar aquí su clave de 3 dígitos.
// ============================================================

const BOTH = Object.freeze(['FISICA', 'MORAL']);
const FISICA = Object.freeze(['FISICA']);
const MORAL = Object.freeze(['MORAL']);

export const TAX_REGIMES = Object.freeze({
  601: { name: 'General de Ley Personas Morales', personTypes: MORAL },
  603: { name: 'Personas Morales con Fines no Lucrativos', personTypes: MORAL },
  605: { name: 'Sueldos y Salarios e Ingresos Asimilados a Salarios', personTypes: FISICA },
  606: { name: 'Arrendamiento', personTypes: FISICA },
  607: { name: 'Régimen de Enajenación o Adquisición de Bienes', personTypes: FISICA },
  608: { name: 'Demás ingresos', personTypes: FISICA },
  610: { name: 'Residentes en el Extranjero sin Establecimiento Permanente en México', personTypes: BOTH },
  611: { name: 'Ingresos por Dividendos (socios y accionistas)', personTypes: FISICA },
  612: { name: 'Personas Físicas con Actividades Empresariales y Profesionales', personTypes: FISICA },
  614: { name: 'Ingresos por intereses', personTypes: FISICA },
  615: { name: 'Régimen de los ingresos por obtención de premios', personTypes: FISICA },
  616: { name: 'Sin obligaciones fiscales', personTypes: FISICA },
  620: { name: 'Sociedades Cooperativas de Producción que optan por diferir sus ingresos', personTypes: MORAL },
  621: { name: 'Incorporación Fiscal', personTypes: FISICA },
  622: { name: 'Actividades Agrícolas, Ganaderas, Silvícolas y Pesqueras', personTypes: MORAL },
  623: { name: 'Opcional para Grupos de Sociedades', personTypes: MORAL },
  624: { name: 'Coordinados', personTypes: MORAL },
  625: { name: 'Régimen de las Actividades Empresariales con ingresos a través de Plataformas Tecnológicas', personTypes: FISICA },
  626: { name: 'Régimen Simplificado de Confianza', personTypes: BOTH },
  628: { name: 'Hidrocarburos', personTypes: MORAL },
  629: { name: 'De los Regímenes Fiscales Preferentes y de las Empresas Multinacionales', personTypes: FISICA },
  630: { name: 'Enajenación de acciones en bolsa de valores', personTypes: FISICA },
});

// postal: rangos [desde, hasta] de los dos primeros dígitos del código postal.
export const MEXICAN_STATES = Object.freeze({
  AGU: { name: 'Aguascalientes', curp: 'AS', postal: [[20, 20]] },
  BCN: { name: 'Baja California', curp: 'BC', postal: [[21, 22]] },
  BCS: { name: 'Baja California Sur', curp: 'BS', postal: [[23, 23]] },
  CAM: { name: 'Campeche', curp: 'CC', postal: [[24, 24]] },
  COA: { name: 'Coahuila de Zaragoza', curp: 'CL', postal: [[25, 27]] },
  COL: { name: 'Colima', curp: 'CM', postal: [[28, 28]] },
  CHP: { name: 'Chiapas', curp: 'CS', postal: [[29, 30]] },
  CHH: { name: 'Chihuahua', curp: 'CH', postal: [[31, 33]] },
  CMX: { name: 'Ciudad de México', curp: 'DF', postal: [[1, 16]] },
  DUR: { name: 'Durango', curp: 'DG', postal: [[34, 35]] },
  GUA: { name: 'Guanajuato', curp: 'GT', postal: [[36, 38]] },
  GRO: { name: 'Guerrero', curp: 'GR', postal: [[39, 41]] },
  HID: { name: 'Hidalgo', curp: 'HG', postal: [[42, 43]] },
  JAL: { name: 'Jalisco', curp: 'JC', postal: [[44, 49]] },
  MEX: { name: 'Estado de México', curp: 'MC', postal: [[50, 57]] },
  MIC: { name: 'Michoacán de Ocampo', curp: 'MN', postal: [[58, 61]] },
  MOR: { name: 'Morelos', curp: 'MS', postal: [[62, 62]] },
  NAY: { name: 'Nayarit', curp: 'NT', postal: [[63, 63]] },
  NLE: { name: 'Nuevo León', curp: 'NL', postal: [[64, 67]] },
  OAX: { name: 'Oaxaca', curp: 'OC', postal: [[68, 71]] },
  PUE: { name: 'Puebla', curp: 'PL', postal: [[72, 75]] },
  QUE: { name: 'Querétaro', curp: 'QT', postal: [[76, 76]] },
  ROO: { name: 'Quintana Roo', curp: 'QR', postal: [[77, 77]] },
  SLP: { name: 'San Luis Potosí', curp: 'SP', postal: [[78, 79]] },
  SIN: { name: 'Sinaloa', curp: 'SL', postal: [[80, 82]] },
  SON: { name: 'Sonora', curp: 'SR', postal: [[83, 85]] },
  TAB: { name: 'Tabasco', curp: 'TC', postal: [[86, 86]] },
  TAM: { name: 'Tamaulipas', curp: 'TS', postal: [[87, 89]] },
  TLA: { name: 'Tlaxcala', curp: 'TL', postal: [[90, 90]] },
  VER: { name: 'Veracruz de Ignacio de la Llave', curp: 'VZ', postal: [[91, 96]] },
  YUC: { name: 'Yucatán', curp: 'YN', postal: [[97, 97]] },
  ZAC: { name: 'Zacatecas', curp: 'ZS', postal: [[98, 99]] },
});

// Claves de entidad válidas en la posición 12-13 de una CURP (NE: nacido en el extranjero).
export const CURP_STATE_CODES = Object.freeze(new Set([...Object.values(MEXICAN_STATES).map(s => s.curp), 'NE']));

export const BANKS = Object.freeze({
  '002': 'BANAMEX',
  '006': 'BANCOMEXT',
  '009': 'BANOBRAS',
  '012': 'BBVA MEXICO',
  '014': 'SANTANDER',
  '019': 'BANJERCITO',
  '021': 'HSBC',
  '030': 'BAJIO',
  '036': 'INBURSA',
  '042': 'MIFEL',
  '044': 'SCOTIABANK',
  '058': 'BANREGIO',
  '059': 'INVEX',
  '060': 'BANSI',
  '062': 'AFIRME',
  '072': 'BANORTE',
  '106': 'BANK OF AMERICA',
  '108': 'MUFG',
  '110': 'JP MORGAN',
  '112': 'BMONEX',
  '113': 'VE POR MAS',
  '127': 'AZTECA',
  '128': 'AUTOFIN',
  '129': 'BARCLAYS',
  '130': 'COMPARTAMOS',
  '132': 'MULTIVA BANCO',
  '133': 'ACTINVER',
  '135': 'NAFIN',
  '136': 'INTERCAM BANCO',
  '137': 'BANCOPPEL',
  '138': 'ABC CAPITAL',
  '140': 'CONSUBANCO',
  '141': 'VOLKSWAGEN',
  '143': 'CIBANCO',
  '145': 'BBASE',
  '147': 'BANKAOOL',
  '148': 'PAGATODO',
  '150': 'INMOBILIARIO',
  '151': 'DONDE',
  '152': 'BANCREA',
  '154': 'BANCO COVALTO',
  '155': 'ICBC',
  '156': 'SABADELL',
  '157': 'SHINHAN',
  '158': 'MIZUHO BANK',
  '159': 'BANK OF CHINA',
  '160': 'BANCO S3',
  '166': 'BANCO DEL BIENESTAR',
  '168': 'HIPOTECARIA FEDERAL',
  '601': 'GBM',
  '638': 'NU MEXICO',
  '646': 'STP',
  '652': 'CREDICAPITAL',
  '653': 'KUSPIT',
  '684': 'TRANSFER',
  '699': 'FONDEADORA',
  '706': 'ARCUS',
  '710': 'NVIO',
  '722': 'MERCADO PAGO W',
  '728': 'SPIN BY OXXO',
});
