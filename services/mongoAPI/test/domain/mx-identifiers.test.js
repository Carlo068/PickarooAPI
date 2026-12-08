// Identificadores mexicanos del alta de tiendas (domain/mx-identifiers.js): RFC, CURP,
// CLABE, régimen fiscal, código postal, edad, teléfono y nombres comparables. Sin bases de datos.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  ageOn, clabeBank, clabeCheckDigit, clabeViolation, comparableName, curpBirthDate, curpCheckDigit, curpViolation,
  isIsoDate, isMxPhone, normalizeMxPhone, postalCodeViolation, rfcCheckDigit, rfcViolation, taxRegimeViolation,
} from '../../src/domain/mx-identifiers.js';
import { BANKS, MEXICAN_STATES, TAX_REGIMES } from '../../src/domain/mx-catalogs.js';

// Otro dígito verificador para el mismo cuerpo.
const wrongLast = (value, alphabet = '0123456789') => value.slice(0, -1) + [...alphabet].find(c => c !== value.at(-1));

describe('RFC', () => {
  // RFC públicos de ejemplo del SAT (física y moral) con su homoclave real.
  const FISICA = 'GODE561231GR8';
  const MORAL = 'EKU9003173C9';

  test('acepta RFC reales de persona física (13) y moral (12)', () => {
    assert.equal(rfcViolation(FISICA), null);
    assert.equal(rfcViolation(MORAL), null);
    assert.equal(rfcViolation('CACX7605101P8'), null);
    assert.equal(rfcViolation('IIA040805DZ4'), null);
  });

  test('el dígito verificador sigue el algoritmo del SAT (módulo 11, A para 10)', () => {
    assert.equal(rfcCheckDigit(FISICA), '8');
    assert.equal(rfcCheckDigit(MORAL), '9');
    const body = 'AAA010101AA';
    assert.match(rfcCheckDigit(`${body}0`), /^[0-9A]$/);
  });

  test('homoclave con dígito verificador incorrecto: CHECK_DIGIT', () => {
    assert.equal(rfcViolation(wrongLast(FISICA)), 'CHECK_DIGIT');
    assert.equal(rfcViolation(wrongLast(MORAL)), 'CHECK_DIGIT');
  });

  test('rechaza los RFC genéricos: GENERIC', () => {
    assert.equal(rfcViolation('XAXX010101000'), 'GENERIC');
    assert.equal(rfcViolation('XEXX010101000'), 'GENERIC');
  });

  test('formato, largo o fecha imposibles: FORMAT', () => {
    for (const bad of ['', 'GODE561231GR', 'GODE561231GR88', 'GODE563131GR8', 'GO1E561231GR8', 'gode561231gr8', null, 42]) {
      assert.equal(rfcViolation(bad), 'FORMAT', String(bad));
    }
  });

  test('el largo debe corresponder al tipo de persona: PERSON_TYPE', () => {
    assert.equal(rfcViolation(FISICA, 'FISICA'), null);
    assert.equal(rfcViolation(MORAL, 'MORAL'), null);
    assert.equal(rfcViolation(FISICA, 'MORAL'), 'PERSON_TYPE');
    assert.equal(rfcViolation(MORAL, 'FISICA'), 'PERSON_TYPE');
  });
});

describe('CURP', () => {
  const CURP = 'HEGG560427MVZRRL04'; // ejemplo público de RENAPO

  test('acepta una CURP con dígito verificador correcto', () => {
    assert.equal(curpCheckDigit(CURP), '4');
    assert.equal(curpViolation(CURP), null);
  });

  test('dígito verificador incorrecto: CHECK_DIGIT', () => {
    assert.equal(curpViolation(wrongLast(CURP)), 'CHECK_DIGIT');
  });

  test('formato, entidad o fecha inválidos: FORMAT', () => {
    const withState = state => `HEGG560427M${state}RRL0`;
    const sign = body => body + curpCheckDigit(`${body}0`);
    assert.equal(curpViolation(sign(withState('ZZ'))), 'FORMAT');
    assert.equal(curpViolation(sign('HEGG560231MVZRRL0')), 'FORMAT'); // 31 de febrero
    assert.equal(curpViolation('HEGG560427MVZRRL0'), 'FORMAT');
    assert.equal(curpViolation(undefined), 'FORMAT');
  });

  test('la fecha de nacimiento sale de la CURP (siglo por la posición 17)', () => {
    assert.equal(curpBirthDate(CURP), '1956-04-27');
    const born2005 = 'GARC050115HDFRRNA';
    assert.equal(curpBirthDate(born2005 + curpCheckDigit(`${born2005}0`)), '2005-01-15');
    assert.equal(curpBirthDate('no'), null);
  });
});

describe('CLABE', () => {
  const BANAMEX = '002010077777777771';

  test('pondera 3-7-1 y valida el dígito de control', () => {
    assert.equal(clabeCheckDigit(BANAMEX), '1');
    assert.equal(clabeViolation(BANAMEX), null);
    const bbva = '01218000123456789';
    assert.equal(clabeViolation(bbva + clabeCheckDigit(`${bbva}0`)), null);
  });

  test('dígito de control incorrecto: CHECK_DIGIT', () => {
    assert.equal(clabeViolation(wrongLast(BANAMEX)), 'CHECK_DIGIT');
  });

  test('no son 18 dígitos: FORMAT', () => {
    for (const bad of ['00201007777777777', '0020100777777777711', '00201007777777777A', '', null]) assert.equal(clabeViolation(bad), 'FORMAT');
  });

  test('los 3 primeros dígitos deben ser una institución del catálogo de Banxico', () => {
    const body = '999010077777777771'.slice(0, 17);
    const unknown = body + clabeCheckDigit(`${body}0`);
    assert.equal(clabeViolation(unknown), 'UNKNOWN_BANK');
    assert.deepEqual(clabeBank(BANAMEX), { code: '002', name: 'BANAMEX' });
    assert.equal(clabeBank(unknown), null);
    for (const code of Object.keys(BANKS)) assert.match(code, /^\d{3}$/);
  });
});

describe('régimen fiscal', () => {
  test('debe existir en el catálogo c_RegimenFiscal', () => {
    assert.equal(taxRegimeViolation('601'), null);
    assert.equal(taxRegimeViolation('999'), 'UNKNOWN');
    assert.equal(taxRegimeViolation(601), 'UNKNOWN');
  });

  test('debe aplicar al tipo de persona', () => {
    assert.equal(taxRegimeViolation('601', 'MORAL'), null);
    assert.equal(taxRegimeViolation('601', 'FISICA'), 'PERSON_TYPE');
    assert.equal(taxRegimeViolation('612', 'FISICA'), null);
    assert.equal(taxRegimeViolation('612', 'MORAL'), 'PERSON_TYPE');
    assert.equal(taxRegimeViolation('626', 'FISICA'), null); // RESICO: ambos
    assert.equal(taxRegimeViolation('626', 'MORAL'), null);
  });

  test('todo régimen del catálogo aplica al menos a un tipo de persona', () => {
    for (const [code, regime] of Object.entries(TAX_REGIMES)) {
      assert.match(code, /^\d{3}$/);
      assert.ok(regime.personTypes.length > 0, code);
    }
  });
});

describe('código postal', () => {
  test('5 dígitos con un prefijo existente', () => {
    assert.equal(postalCodeViolation('06600'), null);
    assert.equal(postalCodeViolation('31000'), null);
    for (const bad of ['6600', '066000', '0660A', '00100', '17000', '18000', '19000', null]) assert.equal(postalCodeViolation(bad), 'FORMAT', String(bad));
  });

  test('debe ser de la entidad indicada', () => {
    assert.equal(postalCodeViolation('06600', 'CMX'), null);
    assert.equal(postalCodeViolation('31000', 'CHH'), null);
    assert.equal(postalCodeViolation('06600', 'CHH'), 'STATE_MISMATCH');
  });

  test('el catálogo tiene las 32 entidades con prefijos válidos', () => {
    assert.equal(Object.keys(MEXICAN_STATES).length, 32);
    for (const state of Object.values(MEXICAN_STATES)) {
      for (const [from, to] of state.postal) assert.ok(from >= 1 && to <= 99 && from <= to);
    }
  });
});

describe('edad, fechas, teléfono y nombres', () => {
  test('edad cumplida al día', () => {
    const now = new Date('2026-12-08T12:00:00Z');
    assert.equal(ageOn('2008-12-08', now), 18);
    assert.equal(ageOn('2008-12-09', now), 17);
    assert.equal(ageOn('1956-04-27', now), 70);
  });

  test('fechas YYYY-MM-DD de calendario real', () => {
    assert.ok(isIsoDate('2024-02-29'));
    assert.ok(!isIsoDate('2023-02-29'));
    assert.ok(!isIsoDate('2024-2-29'));
  });

  test('teléfono de 10 dígitos; acepta separadores y +52', () => {
    assert.equal(normalizeMxPhone('+52 (55) 1234-5678'), '5512345678');
    assert.ok(isMxPhone(normalizeMxPhone('55 1234 5678')));
    assert.ok(!isMxPhone('551234567'));
  });

  test('nombres comparables sin acentos, mayúsculas ni espacios de más (la Ñ se conserva)', () => {
    assert.equal(comparableName('  Comercializadora   Pérez  S.A. '), 'COMERCIALIZADORA PEREZ S.A.');
    assert.equal(comparableName('Peña'), 'PEÑA');
    assert.notEqual(comparableName('Peña'), comparableName('Pena'));
  });
});
