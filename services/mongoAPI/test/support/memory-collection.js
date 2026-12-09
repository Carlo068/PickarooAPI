// Colección en memoria con la parte de la API de Mongoose que usan la revisión y el alta de
// tiendas (PIC-146) y las invitaciones (PIC-149): rutas con punto, $in, $ne, $lt, $gt, $lte, $gte, $exists, $regex, $or; $set, $unset,
// $inc, $push; find con sort, skip y limit; create con arreglo e índices únicos (E11000); deleteMany.
// Las proyecciones y la sesión se ignoran. `failNext(method)` hace fallar la siguiente llamada.

const clone = value => structuredClone(value);
const idOf = v => (v && typeof v === 'object' && !(v instanceof Date) && typeof v.toHexString === 'function' ? v.toHexString() : v);
const comparable = v => (v instanceof Date ? v.getTime() : idOf(v));
const same = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() === new Date(b).getTime() : String(comparable(a)) === String(comparable(b)) && (a == null) === (b == null));

export function getPath(doc, path) {
  return path.split('.').reduce((v, key) => (v == null ? undefined : v[key]), doc);
}

function setPath(doc, path, value) {
  const keys = path.split('.');
  let target = doc;
  for (const key of keys.slice(0, -1)) target = target[key] ??= {};
  target[keys.at(-1)] = value;
}

function unsetPath(doc, path) {
  const keys = path.split('.');
  const target = keys.slice(0, -1).reduce((v, key) => v?.[key], doc);
  if (target) delete target[keys.at(-1)];
}

function matchesValue(actual, expected) {
  if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual);
  if (expected && typeof expected === 'object' && !(expected instanceof Date) && !expected.toHexString && Object.keys(expected).some(k => k.startsWith('$'))) {
    return Object.entries(expected).every(([op, v]) => {
      switch (op) {
        case '$in': return v.some(x => same(actual, x));
        case '$nin': return !v.some(x => same(actual, x));
        case '$ne': return !same(actual ?? null, v);
        case '$lt': return actual != null && comparable(actual) < comparable(v);
        case '$gt': return actual != null && comparable(actual) > comparable(v);
        case '$lte': return actual != null && comparable(actual) <= comparable(v);
        case '$gte': return actual != null && comparable(actual) >= comparable(v);
        case '$exists': return (actual !== undefined) === v;
        case '$regex': return typeof actual === 'string' && new RegExp(v, expected.$options ?? '').test(actual);
        case '$options': return true;
        default: throw new Error(`operador no soportado: ${op}`);
      }
    });
  }
  if (expected === null) return actual == null;
  // Como Mongo: un valor contra un arreglo coincide si algún elemento es igual.
  if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some(item => same(item, expected));
  return actual !== undefined && same(actual, expected);
}

export function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === '$or') return expected.some(f => matches(doc, f));
    return matchesValue(getPath(doc, key), expected);
  });
}

export function applyUpdate(doc, update) {
  for (const [k, v] of Object.entries(update.$set ?? {})) setPath(doc, k, clone(v));
  for (const k of Object.keys(update.$unset ?? {})) unsetPath(doc, k);
  for (const [k, v] of Object.entries(update.$inc ?? {})) setPath(doc, k, (getPath(doc, k) ?? 0) + v);
  for (const [k, v] of Object.entries(update.$push ?? {})) {
    const items = v && typeof v === 'object' && '$each' in v ? v.$each : [v];
    let list = [...(getPath(doc, k) ?? []), ...clone(items)];
    if (v?.$slice) list = list.slice(v.$slice);
    setPath(doc, k, list);
  }
}

function sortBy(docs, sort) {
  const keys = Object.entries(sort ?? {});
  return [...docs].sort((a, b) => {
    for (const [key, dir] of keys) {
      const x = comparable(getPath(a, key));
      const y = comparable(getPath(b, key));
      if (x === y) continue;
      if (x == null) return -dir;
      if (y == null) return dir;
      return (x < y ? -1 : 1) * dir;
    }
    return 0;
  });
}

/**
 * In-memory collection. `unique`: lists of paths that must be unique together (like unique indexes);
 * `defaults`: fields of every created document.
 */
export function memoryCollection({ unique = [], defaults = () => ({}), clock = () => new Date(), newId } = {}) {
  let seq = 1;
  const docs = [];
  const failures = new Map();
  const calls = [];
  const maybeFail = method => {
    calls.push(method);
    const error = failures.get(method);
    if (error) { failures.delete(method); throw error; }
  };
  const duplicate = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
  const assertUnique = (doc, except = null) => {
    for (const paths of [['_id'], ...unique]) {
      const clash = docs.find(d => d !== except && paths.every(p => getPath(doc, p) !== undefined && same(getPath(d, p), getPath(doc, p))));
      if (clash) throw duplicate();
    }
  };
  return {
    docs,
    calls,
    failNext(method, error = new Error('fallo simulado')) { failures.set(method, error); },
    snapshot() { return clone(docs); },
    restore(saved) { docs.splice(0, docs.length, ...saved); },
    async findOne(filter) { maybeFail('findOne'); const d = docs.find(x => matches(x, filter)); return d ? clone(d) : null; },
    async findById(id) { maybeFail('findById'); const d = docs.find(x => same(x._id, id)); return d ? clone(d) : null; },
    async find(filter, _projection, options = {}) {
      maybeFail('find');
      let found = sortBy(docs.filter(x => matches(x, filter)), options.sort);
      if (options.skip) found = found.slice(options.skip);
      if (options.limit) found = found.slice(0, options.limit);
      return clone(found);
    },
    async countDocuments(filter) { maybeFail('countDocuments'); return docs.filter(x => matches(x, filter)).length; },
    async create(input) {
      maybeFail('create');
      const list = Array.isArray(input) ? input : [input];
      const created = [];
      for (const item of list) {
        const now = clock();
        const doc = { ...defaults(), ...clone(item), _id: item._id ?? (newId ? newId() : `mem${seq++}`), createdAt: now, updatedAt: now };
        assertUnique(doc);
        docs.push(doc);
        created.push(clone(doc));
      }
      return created;
    },
    async updateOne(filter, update) {
      maybeFail('updateOne');
      const doc = docs.find(x => matches(x, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      const next = clone(doc);
      applyUpdate(next, update);
      assertUnique(next, doc);
      Object.keys(doc).forEach(k => delete doc[k]);
      Object.assign(doc, next, { updatedAt: clock() });
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteMany(filter) {
      maybeFail('deleteMany');
      const before = docs.length;
      docs.splice(0, docs.length, ...docs.filter(x => !matches(x, filter)));
      return { deletedCount: before - docs.length };
    },
  };
}
