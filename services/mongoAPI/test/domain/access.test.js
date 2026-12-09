// Pruebas de la política de acceso (src/domain/access.js). El oráculo es la
// sección 2 del README ("Autorización" y "Reglas de órdenes").
// access.js no expone funciones de permisos efectivos ni de menú (en
// ejecución las resuelve Neo4j con [:INHERITS*0..]); aquí se reproduce esa
// resolución sobre los catálogos para verificar herencia y visibilidad.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLES, DEFAULT_ROLE, PERMISSIONS, PERMISSION_CATALOG, ROLE_CATALOG, MENU_CATALOG, ROUTE_CATALOG,
  isRole, hasPermission, inStoreScope, requiredOrderPermission, canChangeOrderStatus, canViewOrder, canSeeStatusActor,
  orderStatusDenial, acceptDeliveryDenial, releaseDeliveryDenial, reportLocationDenial, isAssignedDriver,
  storeItemDenial, managesStoreItems, seesStoreItems, categoryDenial, reportStoreScope,
  storeStaffDenial, storeManagementDenial,
} from '../../src/domain/access.js';
import { ORDER_STATUSES, ORDER_MODES } from '../../src/domain/entities.js';

const P = PERMISSIONS;

// ---------- resolución de herencia (equivalente a [:INHERITS*0..]) ----------
const roleByName = name => ROLE_CATALOG.find(r => r.name === name);
const effectiveRoles = name => {
  const seen = new Set();
  const walk = n => { if (seen.has(n)) return; seen.add(n); roleByName(n).inherits.forEach(walk); };
  walk(name);
  return seen;
};
const effectivePermissions = name => [...new Set([...effectiveRoles(name)].flatMap(r => roleByName(r).permissions))].sort();
const menuFor = name => {
  const roles = effectiveRoles(name);
  const sees = item => item.roles.some(r => roles.has(r));
  return MENU_CATALOG.filter(sees).map(parent => ({ id: parent.id, children: parent.children.filter(sees).map(c => c.id) }));
};
const accessOf = (role, { id = 'u1', storeIds = ['S1'] } = {}) => ({ id, role, permissions: effectivePermissions(role), storeIds, ownedStoreIds: role === 'OWNER' ? storeIds : [] });

describe('catálogos', () => {
  test('roles y rol por defecto', () => {
    assert.deepEqual(ROLES, ['CUSTOMER', 'STAFF', 'DELIVERY', 'MANAGER', 'OWNER', 'ADMIN']);
    assert.equal(DEFAULT_ROLE, 'CUSTOMER');
    assert.deepEqual(ROLE_CATALOG.map(r => r.name), ROLES);
  });
  test('isRole', () => {
    for (const r of ROLES) assert.equal(isRole(r), true);
    for (const r of ['customer', '', null, undefined]) assert.equal(isRole(r), false);
  });
  test('los nombres de permiso tienen el formato recurso:acción y el catálogo los describe todos', () => {
    assert.deepEqual(PERMISSION_CATALOG.map(p => p.name).sort(), Object.values(PERMISSIONS).sort());
    for (const p of PERMISSION_CATALOG) assert.match(p.name, /^[a-z_]+:[a-z_]+$/);
    assert.equal(P.ORDERS_PREPARE, 'orders:prepare');
    assert.equal(P.ORDERS_DELIVER, 'orders:deliver');
    assert.equal(P.ALL_STORES, 'scope:all_stores');
  });
  test('todo permiso de un rol existe en el catálogo y toda herencia apunta a un rol existente', () => {
    const known = new Set(Object.values(PERMISSIONS));
    for (const r of ROLE_CATALOG) {
      for (const p of r.permissions) assert.ok(known.has(p), `${r.name}: permiso desconocido ${p}`);
      for (const parent of r.inherits) assert.ok(ROLES.includes(parent), `${r.name}: hereda de ${parent}`);
    }
  });
  test('herencia directa según el README', () => {
    assert.deepEqual(Object.fromEntries(ROLE_CATALOG.map(r => [r.name, r.inherits])), {
      CUSTOMER: [], STAFF: ['CUSTOMER'], DELIVERY: ['CUSTOMER'], MANAGER: ['STAFF'], OWNER: ['MANAGER'], ADMIN: ['OWNER'],
    });
  });
  test('permisos propios según el README', () => {
    assert.deepEqual(Object.fromEntries(ROLE_CATALOG.map(r => [r.name, [...r.permissions].sort()])), {
      CUSTOMER: [],
      STAFF: [P.ORDERS_PREPARE, P.STOCK_MANAGE].sort(),
      DELIVERY: [P.ORDERS_DELIVER],
      MANAGER: [P.CATALOG_MANAGE, P.REPORTS_VIEW].sort(),
      OWNER: [P.STAFF_MANAGE],
      ADMIN: [P.ORDERS_DELIVER, P.STORES_MANAGE, P.USERS_MANAGE, P.AUDIT_VIEW, P.ALL_STORES, P.STORE_APPLICATIONS_REVIEW].sort(),
    });
  });
});

describe('permisos efectivos por rol (herencia)', () => {
  test('CUSTOMER: ninguno', () => {
    assert.deepEqual(effectivePermissions('CUSTOMER'), []);
  });
  test('STAFF: propios; hereda de CUSTOMER (sin añadir nada)', () => {
    assert.deepEqual(effectivePermissions('STAFF'), ['orders:prepare', 'stock:manage']);
  });
  test('DELIVERY: solo orders:deliver (no hereda de STAFF)', () => {
    assert.deepEqual(effectivePermissions('DELIVERY'), ['orders:deliver']);
  });
  test('MANAGER: los de STAFF más catalog:manage y reports:view; sin orders:deliver', () => {
    assert.deepEqual(effectivePermissions('MANAGER'), ['catalog:manage', 'orders:prepare', 'reports:view', 'stock:manage']);
  });
  test('ADMIN: hereda de MANAGER y STAFF y suma los propios; tiene todos los permisos', () => {
    assert.deepEqual(effectivePermissions('ADMIN'), Object.values(PERMISSIONS).sort());
  });
  test('OWNER: hereda las operaciones de MANAGER pero el alcance se mantiene en sus tiendas', () => {
    assert.deepEqual(effectivePermissions('OWNER'), ['catalog:manage', 'orders:prepare', 'reports:view', 'staff:manage', 'stock:manage']);
    assert.equal(effectivePermissions('OWNER').includes(P.ALL_STORES), false);
    assert.equal(effectivePermissions('OWNER').includes(P.USERS_MANAGE), false);
  });
  test('solo ADMIN revisa las solicitudes de alta de tienda (store_applications:review)', () => {
    assert.equal(P.STORE_APPLICATIONS_REVIEW, 'store_applications:review');
    for (const r of ROLES) assert.equal(effectivePermissions(r).includes(P.STORE_APPLICATIONS_REVIEW), r === 'ADMIN', r);
  });
  test('solo ADMIN tiene scope:all_stores', () => {
    for (const r of ROLES) assert.equal(effectivePermissions(r).includes(P.ALL_STORES), r === 'ADMIN');
  });
  test('la herencia no tiene ciclos', () => {
    for (const r of ROLES) assert.ok(effectiveRoles(r).has(r)); // termina y se incluye a sí mismo
    assert.deepEqual([...effectiveRoles('ADMIN')].sort(), ['ADMIN', 'CUSTOMER', 'MANAGER', 'OWNER', 'STAFF']);
    assert.deepEqual([...effectiveRoles('DELIVERY')].sort(), ['CUSTOMER', 'DELIVERY']);
  });
});

describe('menú por rol', () => {
  const tienda = { id: 'tienda', children: ['catalogo', 'carrito', 'mis-pedidos', 'mis-listas'] };
  const sucursal = { id: 'sucursal', children: ['pedidos-sucursal', 'inventario'] };
  const ownerSucursal = { id: 'sucursal', children: ['pedidos-sucursal', 'inventario', 'sucursales-owner', 'personal', 'pagos'] };
  const reparto = { id: 'reparto', children: ['entregas'] };

  test('CUSTOMER: solo Tienda', () => {
    assert.deepEqual(menuFor('CUSTOMER'), [tienda]);
  });
  test('STAFF: Tienda y Sucursal', () => {
    assert.deepEqual(menuFor('STAFF'), [tienda, sucursal]);
  });
  test('DELIVERY: Tienda y Reparto (no ve Sucursal)', () => {
    assert.deepEqual(menuFor('DELIVERY'), [tienda, reparto]);
  });
  test('MANAGER: Tienda, Sucursal y Administración (solo productos y reportes); sin Reparto', () => {
    assert.deepEqual(menuFor('MANAGER'), [tienda, sucursal, { id: 'administracion', children: ['productos', 'reportes'] }]);
  });
  test('OWNER: herramientas de tienda propia, incluido Sucursales, Mi personal y Pagos', () => {
    assert.deepEqual(menuFor('OWNER'), [tienda, ownerSucursal, { id: 'administracion', children: ['productos', 'reportes'] }]);
  });
  test('ADMIN: todo', () => {
    assert.deepEqual(menuFor('ADMIN'), [
      tienda, ownerSucursal, reparto,
      { id: 'administracion', children: ['productos', 'reportes', 'sucursales', 'usuarios', 'auditoria', 'solicitudes-tiendas'] },
    ]);
  });
  test('estructura: ids únicos, rutas únicas, roles válidos y orden ascendente', () => {
    const flat = MENU_CATALOG.flatMap(p => [p, ...p.children]);
    const ids = flat.map(i => i.id);
    assert.equal(new Set(ids).size, ids.length);
    const paths = flat.map(i => i.path).filter(Boolean);
    assert.equal(new Set(paths).size, paths.length);
    for (const i of flat) for (const r of i.roles) assert.ok(ROLES.includes(r), `${i.id}: rol ${r}`);
    const orders = MENU_CATALOG.map(p => p.order);
    assert.deepEqual(orders, [...orders].sort((a, b) => a - b));
    for (const p of MENU_CATALOG) {
      const o = p.children.map(c => c.order);
      assert.deepEqual(o, [...o].sort((a, b) => a - b));
    }
  });
  test('todo hijo visible para un rol tiene su padre visible para ese rol', () => {
    for (const r of ROLES) for (const entry of menuFor(r)) assert.ok(entry.id);
    for (const r of ROLES) {
      const parents = new Set(menuFor(r).map(p => p.id));
      for (const parent of MENU_CATALOG) {
        const visibleChildren = menuFor(r).find(p => p.id === parent.id)?.children ?? [];
        if (!parents.has(parent.id)) assert.equal(visibleChildren.length, 0);
      }
    }
    // Sin esa garantía un hijo quedaría huérfano en Neo4j: comprobar el catálogo directamente.
    for (const parent of MENU_CATALOG) {
      for (const child of parent.children) {
        for (const r of ROLES) {
          const roles = effectiveRoles(r);
          if (child.roles.some(x => roles.has(x))) assert.ok(parent.roles.some(x => roles.has(x)), `${r} ve ${child.id} pero no ${parent.id}`);
        }
      }
    }
  });
});

// Equivalente a validarAccesoRuta: (u)-[:HAS_ROLE]->(r)-[:INHERITS*0..]->(eff)-[:CAN_ACCESS]->(rt).
const routeByPath = path => ROUTE_CATALOG.find(r => r.path === path);
const canAccess = (role, path) => {
  const route = routeByPath(path);
  if (!route) return false;
  const roles = effectiveRoles(role);
  return route.roles.some(r => roles.has(r));
};
const menuPaths = MENU_CATALOG.flatMap(p => [p, ...p.children]).filter(i => i.path);

describe('rutas (CAN_ACCESS) por rol', () => {
  test('estructura: rutas únicas que empiezan con / y roles válidos', () => {
    const paths = ROUTE_CATALOG.map(r => r.path);
    assert.equal(new Set(paths).size, paths.length);
    for (const r of ROUTE_CATALOG) {
      assert.match(r.path, /^\/[a-z0-9/-]*$/);
      assert.ok(r.roles.length > 0, `${r.path} sin rol`);
      for (const role of r.roles) assert.ok(ROLES.includes(role), `${r.path}: rol ${role}`);
    }
  });
  test('toda ruta del menú está en el catálogo de rutas, y toda ruta del catálogo está en el menú', () => {
    for (const item of menuPaths) assert.ok(routeByPath(item.path), `${item.id}: ${item.path} no está en ROUTE_CATALOG`);
    assert.deepEqual(ROUTE_CATALOG.map(r => r.path).sort(), menuPaths.map(i => i.path).sort());
  });
  test('quien ve un elemento del menú puede entrar a su ruta, y nadie más (la ruta no deja pasar a un rol más bajo)', () => {
    for (const item of menuPaths) {
      for (const role of ROLES) {
        const roles = effectiveRoles(role);
        const sees = item.roles.some(r => roles.has(r));
        assert.equal(canAccess(role, item.path), sees, `${role} → ${item.path}`);
      }
    }
  });
  test('cada ruta se enlaza solo con los roles más bajos: ningún rol de la lista hereda de otro de la lista', () => {
    for (const r of ROUTE_CATALOG) {
      for (const a of r.roles) for (const b of r.roles) {
        if (a !== b) assert.ok(!effectiveRoles(a).has(b), `${r.path}: ${a} ya alcanza ${b} por herencia`);
      }
    }
  });
  test('rol más bajo de cada ruta', () => {
    assert.deepEqual(Object.fromEntries(ROUTE_CATALOG.map(r => [r.path, r.roles])), {
      '/catalogo': ['CUSTOMER'], '/carrito': ['CUSTOMER'], '/mis-pedidos': ['CUSTOMER'], '/mis-listas': ['CUSTOMER'],
      '/sucursal/pedidos': ['STAFF'], '/sucursal/inventario': ['STAFF'],
      '/sucursal/sucursales': ['OWNER'], '/sucursal/personal': ['OWNER'], '/sucursal/pagos': ['OWNER'],
      '/reparto/entregas': ['DELIVERY', 'ADMIN'],
      '/admin/catalogo': ['MANAGER'], '/admin/reportes': ['MANAGER'],
      '/admin/sucursales': ['ADMIN'], '/admin/usuarios': ['ADMIN'], '/admin/auditoria': ['ADMIN'], '/admin/solicitudes': ['ADMIN'],
    });
  });
  test('matriz rol × ruta', () => {
    const reachable = role => ROUTE_CATALOG.map(r => r.path).filter(p => canAccess(role, p));
    const CUSTOMER = ['/catalogo', '/carrito', '/mis-pedidos', '/mis-listas'];
    const STAFF = ['/sucursal/pedidos', '/sucursal/inventario'];
    const MANAGER = ['/admin/catalogo', '/admin/reportes'];
    const OWNER = [...CUSTOMER, ...STAFF, '/sucursal/sucursales', '/sucursal/personal', '/sucursal/pagos', ...MANAGER];
    assert.deepEqual(reachable('CUSTOMER'), CUSTOMER);
    assert.deepEqual(reachable('STAFF'), [...CUSTOMER, ...STAFF]);
    assert.deepEqual(reachable('DELIVERY'), [...CUSTOMER, '/reparto/entregas']);
    assert.deepEqual(reachable('MANAGER'), [...CUSTOMER, ...STAFF, ...MANAGER]);
    assert.deepEqual(reachable('OWNER'), OWNER);
    assert.deepEqual(reachable('ADMIN'), ROUTE_CATALOG.map(r => r.path));
  });
  test('casos del enunciado', () => {
    assert.equal(canAccess('CUSTOMER', '/sucursal/pedidos'), false);
    assert.equal(canAccess('STAFF', '/catalogo'), true); // por herencia de CUSTOMER
    assert.equal(canAccess('DELIVERY', '/reparto/entregas'), true);
    assert.equal(canAccess('DELIVERY', '/catalogo'), true);
    assert.equal(canAccess('DELIVERY', '/sucursal/pedidos'), false);
    assert.equal(canAccess('MANAGER', '/reparto/entregas'), false);
    for (const r of ROUTE_CATALOG) assert.equal(canAccess('ADMIN', r.path), true, r.path);
    assert.equal(canAccess('ADMIN', '/no-existe'), false); // ruta sin registrar
    assert.equal(canAccess('ADMIN', '/admin/solicitudes'), true);
    for (const role of ['CUSTOMER', 'STAFF', 'DELIVERY', 'MANAGER', 'OWNER']) assert.equal(canAccess(role, '/admin/solicitudes'), false, role);
  });
});

describe('hasPermission', () => {
  test('presente, ausente y accesos nulos', () => {
    const a = { permissions: ['orders:prepare'] };
    assert.equal(hasPermission(a, 'orders:prepare'), true);
    assert.equal(hasPermission(a, 'orders:deliver'), false);
    assert.equal(hasPermission(null, 'orders:prepare'), false);
    assert.equal(hasPermission(undefined, 'orders:prepare'), false);
    assert.equal(hasPermission({}, 'orders:prepare'), false);
    assert.equal(hasPermission({ permissions: [] }, 'orders:prepare'), false);
  });
});

describe('inStoreScope', () => {
  test('personal solo en sus sucursales', () => {
    const a = accessOf('STAFF', { storeIds: ['S1', 'S2'] });
    assert.equal(inStoreScope(a, 'S1'), true);
    assert.equal(inStoreScope(a, 'S2'), true);
    assert.equal(inStoreScope(a, 'S3'), false);
  });
  test('compara ids como cadena', () => {
    assert.equal(inStoreScope({ permissions: [], storeIds: ['7'] }, 7), true);
  });
  test('scope:all_stores pasa en cualquier sucursal, incluso sin storeIds', () => {
    const a = { permissions: [P.ALL_STORES], storeIds: [] };
    assert.equal(inStoreScope(a, 'cualquiera'), true);
    assert.equal(inStoreScope(a, null), true);
  });
  test('sin sucursal (null/undefined) o sin storeIds => fuera de alcance', () => {
    assert.equal(inStoreScope(accessOf('STAFF'), null), false);
    assert.equal(inStoreScope(accessOf('STAFF'), undefined), false);
    assert.equal(inStoreScope({ permissions: [] }, 'S1'), false);
    assert.equal(inStoreScope(null, 'S1'), false);
  });
});

describe('requiredOrderPermission', () => {
  test('IN_DELIVERY exige orders:deliver sin importar el modo', () => {
    for (const mode of ORDER_MODES) assert.equal(requiredOrderPermission({ mode }, 'IN_DELIVERY'), P.ORDERS_DELIVER);
  });
  test('DELIVERED: deliver en DELIVERY, prepare en PICKUP', () => {
    assert.equal(requiredOrderPermission({ mode: 'DELIVERY' }, 'DELIVERED'), P.ORDERS_DELIVER);
    assert.equal(requiredOrderPermission({ mode: 'PICKUP' }, 'DELIVERED'), P.ORDERS_PREPARE);
  });
  test('CONFIRMED, PREPARING, READY y CANCELLED exigen orders:prepare', () => {
    for (const to of ['CONFIRMED', 'PREPARING', 'READY', 'CANCELLED']) {
      for (const mode of ORDER_MODES) assert.equal(requiredOrderPermission({ mode }, to), P.ORDERS_PREPARE);
    }
  });
});

describe('canChangeOrderStatus (README: Reglas de órdenes)', () => {
  const STORE = 'S1';
  const orderOf = (mode, over = {}) => ({ id: 'O1', userId: 'cliente', storeId: STORE, mode, status: 'PENDING', ...over });

  // Quién puede, según la tabla del README, para cada destino y modo.
  // prepare: STAFF, MANAGER, OWNER, ADMIN. deliver: DELIVERY, ADMIN.
  const PREPARE_ROLES = ['STAFF', 'MANAGER', 'OWNER', 'ADMIN'];
  const DELIVER_ROLES = ['DELIVERY', 'ADMIN'];
  const expectedRoles = (to, mode) => {
    // canChangeOrderStatus checks permission/scope; assertTransition enforces mode.
    if (to === 'IN_DELIVERY') return DELIVER_ROLES;
    if (to === 'DELIVERED') return mode === 'DELIVERY' ? DELIVER_ROLES : PREPARE_ROLES;
    return PREPARE_ROLES; // CONFIRMED, PREPARING, READY, CANCELLED
  };

  // En la matriz, el repartidor de la sucursal es el asignado a la orden (PIC-76:
  // los pasos de reparto son solo suyos; ver 'asignación del repartidor' abajo).
  // Fuera de la sucursal, la orden es de otro repartidor: el asignado puede
  // terminarla aunque lo cambien de sucursal, y eso se prueba aparte.
  const assigned = mode => orderOf(mode, { driverId: 'staff-DELIVERY' });
  const assignedToOther = mode => orderOf(mode, { driverId: 'otro-repartidor' });

  for (const to of ORDER_STATUSES.filter(s => s !== 'PENDING')) {
    for (const mode of ORDER_MODES) {
      test(`-> ${to} (${mode}): roles con permiso en su sucursal`, () => {
        const allowed = expectedRoles(to, mode);
        for (const role of ROLES) {
          const access = accessOf(role, { id: `staff-${role}`, storeIds: [STORE] });
          assert.equal(canChangeOrderStatus(access, assigned(mode), to), allowed.includes(role), `${role} -> ${to} (${mode})`);
        }
      });
      test(`-> ${to} (${mode}): personal de otra sucursal es rechazado; scope:all_stores pasa`, () => {
        const allowed = expectedRoles(to, mode);
        for (const role of ROLES) {
          const outside = accessOf(role, { id: `staff-${role}`, storeIds: ['OTRA'] });
          const noStores = accessOf(role, { id: `staff-${role}`, storeIds: [] });
          const inScope = role === 'ADMIN'; // el único con scope:all_stores
          assert.equal(canChangeOrderStatus(outside, assignedToOther(mode), to), inScope && allowed.includes(role), `${role} fuera de sucursal -> ${to}`);
          assert.equal(canChangeOrderStatus(noStores, assignedToOther(mode), to), inScope && allowed.includes(role), `${role} sin sucursales -> ${to}`);
        }
      });
    }
  }

  test('un cliente (no dueño) no puede mover ninguna orden', () => {
    const c = accessOf('CUSTOMER', { id: 'otro', storeIds: [STORE] });
    for (const to of ORDER_STATUSES) for (const mode of ORDER_MODES) assert.equal(canChangeOrderStatus(c, orderOf(mode), to), false);
  });
  test('el dueño puede cancelar su orden aunque sea CUSTOMER y no tenga sucursal', () => {
    const owner = accessOf('CUSTOMER', { id: 'cliente', storeIds: [] });
    for (const mode of ORDER_MODES) assert.equal(canChangeOrderStatus(owner, orderOf(mode), 'CANCELLED'), true);
  });
  test('el cliente dueño solo puede cancelar mientras la orden sigue PENDING', () => {
    const owner = accessOf('CUSTOMER', { id: 'cliente', storeIds: [] });
    for (const status of ORDER_STATUSES.filter(status => status !== 'PENDING')) {
      for (const mode of ORDER_MODES) {
        assert.deepEqual(orderStatusDenial(owner, orderOf(mode, { status }), 'CANCELLED'), {
          reason: 'ORDER_STATUS_CHANGE_DENIED', status: 'CANCELLED',
        }, `${status} (${mode})`);
      }
    }
  });
  test('el dueño NO puede mover su orden a ningún otro estado', () => {
    const owner = accessOf('CUSTOMER', { id: 'cliente', storeIds: [] });
    for (const to of ORDER_STATUSES.filter(s => s !== 'CANCELLED')) {
      for (const mode of ORDER_MODES) assert.equal(canChangeOrderStatus(owner, orderOf(mode), to), false, `dueño -> ${to}`);
    }
  });
  test('el dueño compara ids como cadena y un access sin id no es dueño', () => {
    assert.equal(canChangeOrderStatus({ id: 5, permissions: [], storeIds: [] }, orderOf('PICKUP', { userId: '5' }), 'CANCELLED'), true);
    assert.equal(canChangeOrderStatus({ permissions: [], storeIds: [] }, orderOf('PICKUP', { userId: undefined }), 'CANCELLED'), false);
    assert.equal(canChangeOrderStatus({ id: null, permissions: [], storeIds: [] }, orderOf('PICKUP', { userId: null }), 'CANCELLED'), false);
  });
  test('personal dueño de una orden de otra sucursal solo puede cancelarla mientras sigue PENDING', () => {
    const staff = accessOf('STAFF', { id: 'cliente', storeIds: ['OTRA'] });
    assert.equal(canChangeOrderStatus(staff, orderOf('PICKUP'), 'CANCELLED'), true);
    assert.equal(canChangeOrderStatus(staff, orderOf('PICKUP', { status: 'CONFIRMED' }), 'CANCELLED'), false);
    assert.equal(canChangeOrderStatus(staff, orderOf('PICKUP'), 'CONFIRMED'), false);
  });
  test('DELIVERY (repartidor) no puede cancelar ni confirmar; MANAGER no puede repartir', () => {
    const d = accessOf('DELIVERY');
    const m = accessOf('MANAGER');
    for (const to of ['CONFIRMED', 'PREPARING', 'READY', 'CANCELLED']) assert.equal(canChangeOrderStatus(d, orderOf('DELIVERY'), to), false);
    assert.equal(canChangeOrderStatus(m, orderOf('DELIVERY'), 'IN_DELIVERY'), false);
    assert.equal(canChangeOrderStatus(m, orderOf('DELIVERY'), 'DELIVERED'), false);
  });
  test('una orden PICKUP nunca la lleva a reparto el repartidor: DELIVERED de PICKUP lo cierra el mostrador', () => {
    assert.equal(canChangeOrderStatus(accessOf('DELIVERY'), orderOf('PICKUP'), 'DELIVERED'), false);
    assert.equal(canChangeOrderStatus(accessOf('STAFF'), orderOf('PICKUP'), 'DELIVERED'), true);
  });
  test('IN_DELIVERY para una orden PICKUP: la política de acceso no lo bloquea, lo hace assertTransition', {
    // La prohibición de modo la valida la máquina de estados antes de persistir.
    todo: 'La política de acceso por sí sola no valida el modo de la orden.',
  }, () => {
    assert.equal(canChangeOrderStatus(accessOf('DELIVERY'), orderOf('PICKUP'), 'IN_DELIVERY'), false);
  });
  test('comportamiento actual: IN_DELIVERY de una orden PICKUP pasa la política de acceso con orders:deliver', () => {
    assert.equal(canChangeOrderStatus(accessOf('DELIVERY'), orderOf('PICKUP'), 'IN_DELIVERY'), true);
  });
  test('sin access (null/undefined) nadie puede', () => {
    for (const to of ORDER_STATUSES) {
      assert.equal(canChangeOrderStatus(null, orderOf('PICKUP'), to), false);
      assert.equal(canChangeOrderStatus(undefined, orderOf('DELIVERY'), to), false);
    }
  });
});

describe('canViewOrder', () => {
  const orderOf = (mode, over = {}) => ({ id: 'O1', userId: 'cliente', storeId: 'S1', mode, ...over });

  test('el dueño ve su orden sin importar rol ni sucursal', () => {
    for (const mode of ORDER_MODES) assert.equal(canViewOrder(accessOf('CUSTOMER', { id: 'cliente', storeIds: [] }), orderOf(mode)), true);
  });
  test('un cliente ajeno no la ve', () => {
    for (const mode of ORDER_MODES) assert.equal(canViewOrder(accessOf('CUSTOMER', { id: 'otro' }), orderOf(mode)), false);
  });
  test('STAFF y MANAGER de la sucursal ven PICKUP y DELIVERY', () => {
    for (const role of ['STAFF', 'MANAGER']) {
      for (const mode of ORDER_MODES) assert.equal(canViewOrder(accessOf(role, { id: 'p' }), orderOf(mode)), true, `${role} ${mode}`);
    }
  });
  test('el repartidor de la sucursal ve las DELIVERY libres para aceptar (READY, sin repartidor), no las demás', () => {
    const d = accessOf('DELIVERY', { id: 'p' });
    assert.equal(canViewOrder(d, orderOf('DELIVERY', { status: 'READY' })), true);
    assert.equal(canViewOrder(d, orderOf('DELIVERY', { status: 'READY', driverId: null })), true);
    assert.equal(canViewOrder(d, orderOf('DELIVERY', { status: 'READY', driverId: 'otro' })), false);
    for (const status of ['PENDING', 'CONFIRMED', 'PREPARING', 'IN_DELIVERY', 'DELIVERED', 'CANCELLED']) {
      assert.equal(canViewOrder(d, orderOf('DELIVERY', { status })), false, status);
    }
    assert.equal(canViewOrder(d, orderOf('PICKUP', { status: 'READY' })), false);
  });
  test('el repartidor asignado ve su orden en cualquier estado, también si lo cambiaron de sucursal', () => {
    for (const status of ['READY', 'IN_DELIVERY', 'DELIVERED', 'CANCELLED']) {
      assert.equal(canViewOrder(accessOf('DELIVERY', { id: 'p' }), orderOf('DELIVERY', { status, driverId: 'p' })), true, status);
      assert.equal(canViewOrder(accessOf('DELIVERY', { id: 'p', storeIds: [] }), orderOf('DELIVERY', { status, driverId: 'p' })), true, status);
    }
  });
  test('quien fue su repartidor y ya no tiene orders:deliver (p. ej. volvió a CUSTOMER) deja de verla', () => {
    for (const status of ['READY', 'IN_DELIVERY', 'DELIVERED', 'CANCELLED']) {
      const order = orderOf('DELIVERY', { status, driverId: 'p' });
      assert.equal(canViewOrder(accessOf('CUSTOMER', { id: 'p' }), order), false, status);
      assert.equal(canViewOrder(accessOf('CUSTOMER', { id: 'p', storeIds: [] }), order), false, status);
      assert.equal(canSeeStatusActor(accessOf('CUSTOMER', { id: 'p' }), order), false, status);
    }
  });
  test('personal de otra sucursal no ve la orden', () => {
    for (const role of ['STAFF', 'DELIVERY', 'MANAGER']) {
      for (const mode of ORDER_MODES) assert.equal(canViewOrder(accessOf(role, { id: 'p', storeIds: ['OTRA'] }), orderOf(mode)), false, `${role} ${mode}`);
    }
  });
  test('ADMIN (scope:all_stores) ve todas, de cualquier sucursal y modo', () => {
    const a = accessOf('ADMIN', { id: 'admin', storeIds: [] });
    for (const mode of ORDER_MODES) {
      assert.equal(canViewOrder(a, orderOf(mode)), true);
      assert.equal(canViewOrder(a, orderOf(mode, { storeId: 'Z' })), true);
    }
  });
  test('sin access nadie ve nada', () => {
    assert.equal(canViewOrder(null, orderOf('PICKUP')), false);
    assert.equal(canViewOrder(undefined, orderOf('DELIVERY')), false);
  });
  test('una orden sin sucursal solo la ve su dueño o quien tiene scope:all_stores', () => {
    const o = orderOf('PICKUP', { storeId: null });
    assert.equal(canViewOrder(accessOf('STAFF', { id: 'p' }), o), false);
    assert.equal(canViewOrder(accessOf('CUSTOMER', { id: 'cliente' }), o), true);
    assert.equal(canViewOrder(accessOf('ADMIN', { id: 'admin' }), o), true);
  });
});

// ---------- Reparto: repartidor asignado (PIC-76) ----------
describe('asignación del repartidor (orderStatusDenial)', () => {
  const driver = accessOf('DELIVERY', { id: 'd1' });
  const otherDriver = accessOf('DELIVERY', { id: 'd2' });
  const huertaDriver = accessOf('DELIVERY', { id: 'd3', storeIds: ['OTRA'] });
  const staff = accessOf('STAFF', { id: 'st' });
  const manager = accessOf('MANAGER', { id: 'mg' });
  const admin = accessOf('ADMIN', { id: 'ad', storeIds: [] });
  const stranger = accessOf('CUSTOMER', { id: 'otro' });
  const delivery = (over = {}) => ({ id: 'O1', userId: 'cliente', storeId: 'S1', mode: 'DELIVERY', status: 'READY', driverId: 'd1', ...over });
  // Los pasos de la ruta, cada uno desde su estado: recoger y entregar.
  const ROUTE = [['READY', 'IN_DELIVERY'], ['IN_DELIVERY', 'DELIVERED']];

  test('el repartidor asignado recoge y entrega', () => {
    for (const [status, to] of ROUTE) assert.equal(orderStatusDenial(driver, delivery({ status }), to), null, to);
  });
  test('el repartidor asignado que cambiaron de sucursal puede terminar su entrega', () => {
    const moved = accessOf('DELIVERY', { id: 'd1', storeIds: ['OTRA'] });
    for (const [status, to] of ROUTE) assert.equal(orderStatusDenial(moved, delivery({ status }), to), null, to);
  });
  test('el asignado que ya no tiene orders:deliver no la mueve', () => {
    const demoted = accessOf('CUSTOMER', { id: 'd1' });
    for (const [status, to] of ROUTE) assert.deepEqual(orderStatusDenial(demoted, delivery({ status }), to), { reason: 'ORDER_STATUS_CHANGE_DENIED', status: to });
  });
  test('otro repartidor y el personal de mostrador: NOT_ASSIGNED_DRIVER con status', () => {
    for (const who of [otherDriver, staff, manager]) {
      for (const [status, to] of ROUTE) assert.deepEqual(orderStatusDenial(who, delivery({ status }), to), { reason: 'NOT_ASSIGNED_DRIVER', status: to }, `${who.role} -> ${to}`);
    }
  });
  test('sin repartidor nadie la saca a reparto, ADMIN incluido: NO_DRIVER_ASSIGNED (también driverId ausente)', () => {
    const { driverId: _omit, ...missing } = delivery();
    for (const who of [driver, staff, admin]) {
      assert.deepEqual(orderStatusDenial(who, delivery({ driverId: null }), 'IN_DELIVERY'), { reason: 'NO_DRIVER_ASSIGNED', status: 'IN_DELIVERY' }, who.role);
      assert.deepEqual(orderStatusDenial(who, missing, 'IN_DELIVERY'), { reason: 'NO_DRIVER_ASSIGNED', status: 'IN_DELIVERY' }, who.role);
    }
  });
  test('ADMIN recoge y entrega la de otro repartidor; y entrega una IN_DELIVERY sin repartidor (anterior a la regla)', () => {
    for (const [status, to] of ROUTE) assert.equal(orderStatusDenial(admin, delivery({ status }), to), null, to);
    assert.equal(orderStatusDenial(admin, delivery({ status: 'IN_DELIVERY', driverId: null }), 'DELIVERED'), null);
    assert.deepEqual(orderStatusDenial(driver, delivery({ status: 'IN_DELIVERY', driverId: null }), 'DELIVERED'), { reason: 'NO_DRIVER_ASSIGNED', status: 'DELIVERED' });
  });
  test('READY → DELIVERED en DELIVERY no es un paso de la ruta: decide el permiso y lo rechaza assertTransition', () => {
    // El repartidor y ADMIN tienen orders:deliver (pasan aquí; INVALID_STATUS_TRANSITION después); mostrador no.
    assert.equal(orderStatusDenial(driver, delivery(), 'DELIVERED'), null);
    assert.equal(orderStatusDenial(admin, delivery({ driverId: null }), 'DELIVERED'), null);
    assert.deepEqual(orderStatusDenial(staff, delivery(), 'DELIVERED'), { reason: 'ORDER_STATUS_CHANGE_DENIED', status: 'DELIVERED' });
  });
  test('quien no es de la sucursal recibe la denegación genérica (no se entera de la asignación)', () => {
    for (const who of [stranger, huertaDriver, accessOf('CUSTOMER', { id: 'cliente' })]) {
      for (const [status, to] of ROUTE) assert.deepEqual(orderStatusDenial(who, delivery({ status }), to), { reason: 'ORDER_STATUS_CHANGE_DENIED', status: to });
    }
  });
  test('cancelar una orden aceptada corresponde al personal autorizado, no al cliente ni al repartidor', () => {
    for (const status of ['READY', 'IN_DELIVERY']) {
      assert.deepEqual(orderStatusDenial(accessOf('CUSTOMER', { id: 'cliente', storeIds: [] }), delivery({ status }), 'CANCELLED'), { reason: 'ORDER_STATUS_CHANGE_DENIED', status: 'CANCELLED' });
      assert.equal(orderStatusDenial(staff, delivery({ status }), 'CANCELLED'), null);
      assert.deepEqual(orderStatusDenial(driver, delivery({ status }), 'CANCELLED'), { reason: 'ORDER_STATUS_CHANGE_DENIED', status: 'CANCELLED' });
    }
  });
  test('las órdenes PICKUP y los pasos de mostrador no miran al repartidor', () => {
    const pickup = delivery({ mode: 'PICKUP', driverId: null });
    assert.equal(orderStatusDenial(staff, pickup, 'DELIVERED'), null);
    for (const to of ['CONFIRMED', 'PREPARING', 'READY']) assert.equal(orderStatusDenial(staff, delivery({ driverId: null }), to), null);
  });
  test('canChangeOrderStatus es orderStatusDenial === null', () => {
    assert.equal(canChangeOrderStatus(driver, delivery(), 'IN_DELIVERY'), true);
    assert.equal(canChangeOrderStatus(otherDriver, delivery(), 'IN_DELIVERY'), false);
  });
  test('isAssignedDriver compara ids como cadena; sin driverId o sin access nadie lo es', () => {
    assert.equal(isAssignedDriver({ id: 7 }, { driverId: '7' }), true);
    assert.equal(isAssignedDriver({ id: '7' }, { driverId: null }), false);
    assert.equal(isAssignedDriver({ id: '7' }, {}), false);
    assert.equal(isAssignedDriver(null, { driverId: '7' }), false);
    assert.equal(isAssignedDriver({}, { driverId: undefined }), false);
  });
  test('el repartidor asignado ve `by` del historial; otro repartidor de la sucursal no, si ya la tomó alguien', () => {
    assert.equal(canSeeStatusActor(driver, delivery({ status: 'IN_DELIVERY' })), true);
    assert.equal(canSeeStatusActor(otherDriver, delivery({ status: 'IN_DELIVERY' })), false);
  });
});

describe('acceptDeliveryDenial y releaseDeliveryDenial', () => {
  const order = (over = {}) => ({ id: 'O1', userId: 'cliente', storeId: 'S1', mode: 'DELIVERY', status: 'READY', driverId: null, ...over });

  test('aceptar: orders:deliver en la sucursal de la orden', () => {
    assert.equal(acceptDeliveryDenial(accessOf('DELIVERY'), order()), null);
    assert.equal(acceptDeliveryDenial(accessOf('DELIVERY', { id: 7 }), order({ userId: '8' })), null);
    assert.equal(acceptDeliveryDenial(accessOf('ADMIN', { storeIds: [] }), order()), null);
    assert.deepEqual(acceptDeliveryDenial(accessOf('DELIVERY', { storeIds: ['OTRA'] }), order()), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
    for (const role of ['CUSTOMER', 'STAFF', 'MANAGER']) {
      assert.deepEqual(acceptDeliveryDenial(accessOf(role), order()), { reason: 'PERMISSION_REQUIRED', permission: P.ORDERS_DELIVER }, role);
    }
  });
  test('aceptar una orden propia: OWN_ORDER (también ADMIN), comparando ids como cadena', () => {
    assert.deepEqual(acceptDeliveryDenial(accessOf('DELIVERY', { id: 'cliente' }), order()), { reason: 'OWN_ORDER' });
    assert.deepEqual(acceptDeliveryDenial(accessOf('DELIVERY', { id: 7 }), order({ userId: '7' })), { reason: 'OWN_ORDER' });
    assert.deepEqual(acceptDeliveryDenial(accessOf('ADMIN', { id: 'cliente', storeIds: [] }), order()), { reason: 'OWN_ORDER' });
    // El permiso y la sucursal se revisan antes.
    assert.deepEqual(acceptDeliveryDenial(accessOf('CUSTOMER', { id: 'cliente' }), order()), { reason: 'PERMISSION_REQUIRED', permission: P.ORDERS_DELIVER });
    assert.deepEqual(acceptDeliveryDenial(accessOf('DELIVERY', { id: 'cliente', storeIds: ['OTRA'] }), order()), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
  });
  test('liberar: el asignado que ya no tiene orders:deliver no; si lo cambiaron de sucursal, sí', () => {
    const taken = order({ driverId: 'd1' });
    assert.deepEqual(releaseDeliveryDenial(accessOf('CUSTOMER', { id: 'd1' }), taken), { reason: 'PERMISSION_REQUIRED', permission: P.ORDERS_DELIVER });
    assert.equal(releaseDeliveryDenial(accessOf('DELIVERY', { id: 'd1', storeIds: ['OTRA'] }), taken), null);
  });
  test('liberar: el repartidor asignado, orders:prepare de la sucursal o ADMIN', () => {
    const taken = order({ driverId: 'd1' });
    assert.equal(releaseDeliveryDenial(accessOf('DELIVERY', { id: 'd1' }), taken), null);
    assert.equal(releaseDeliveryDenial(accessOf('DELIVERY', { id: 'd1', storeIds: [] }), taken), null);
    for (const role of ['STAFF', 'MANAGER']) assert.equal(releaseDeliveryDenial(accessOf(role, { id: 'x' }), taken), null, role);
    assert.equal(releaseDeliveryDenial(accessOf('ADMIN', { id: 'x', storeIds: [] }), taken), null);
  });
  test('liberar: otro repartidor NOT_ASSIGNED_DRIVER (NO_DRIVER_ASSIGNED si está libre); fuera de la sucursal STORE_NOT_ASSIGNED; un cliente PERMISSION_REQUIRED', () => {
    assert.deepEqual(releaseDeliveryDenial(accessOf('DELIVERY', { id: 'd2' }), order({ driverId: 'd1' })), { reason: 'NOT_ASSIGNED_DRIVER' });
    assert.deepEqual(releaseDeliveryDenial(accessOf('DELIVERY', { id: 'd2' }), order()), { reason: 'NO_DRIVER_ASSIGNED' });
    assert.deepEqual(releaseDeliveryDenial(accessOf('STAFF', { id: 'x', storeIds: ['OTRA'] }), order({ driverId: 'd1' })), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
    assert.deepEqual(releaseDeliveryDenial(accessOf('CUSTOMER', { id: 'cliente' }), order({ driverId: 'd1' })), { reason: 'PERMISSION_REQUIRED', permission: P.ORDERS_DELIVER });
  });
});

// ---------- Marketplace: catálogo, inventario y reportes por sucursal ----------
describe('reportLocationDenial y quién lee la ubicación (PIC-77)', () => {
  const inDelivery = { id: 'O1', userId: 'cliente', storeId: 'S1', mode: 'DELIVERY', status: 'IN_DELIVERY', driverId: 'driver' };
  const driver = accessOf('DELIVERY', { id: 'driver', storeIds: ['S1'] });

  test('el repartidor asignado puede reportar', () => {
    assert.equal(reportLocationDenial(driver, inDelivery), null);
  });
  test('sigue pudiendo si lo cambiaron de sucursal con la entrega en curso', () => {
    assert.equal(reportLocationDenial(accessOf('DELIVERY', { id: 'driver', storeIds: ['OTRA'] }), inDelivery), null);
  });
  test('ADMIN asignado a la orden (la aceptó él) también reporta', () => {
    assert.equal(reportLocationDenial(accessOf('ADMIN', { id: 'driver', storeIds: [] }), inDelivery), null);
  });
  test('otro repartidor de la sucursal: NOT_ASSIGNED_DRIVER; ADMIN sin ser el asignado, igual', () => {
    assert.deepEqual(reportLocationDenial(accessOf('DELIVERY', { id: 'otro', storeIds: ['S1'] }), inDelivery), { reason: 'NOT_ASSIGNED_DRIVER' });
    assert.deepEqual(reportLocationDenial(accessOf('ADMIN', { id: 'admin', storeIds: [] }), inDelivery), { reason: 'NOT_ASSIGNED_DRIVER' });
  });
  test('una orden sin repartidor: NO_DRIVER_ASSIGNED, aunque el solicitante sea repartidor de la sucursal', () => {
    assert.deepEqual(reportLocationDenial(driver, { ...inDelivery, driverId: null }), { reason: 'NO_DRIVER_ASSIGNED' });
    assert.deepEqual(reportLocationDenial(driver, { ...inDelivery, driverId: undefined }), { reason: 'NO_DRIVER_ASSIGNED' });
  });
  test('un repartidor de otra sucursal no se entera de la asignación: STORE_NOT_ASSIGNED', () => {
    const outsider = accessOf('DELIVERY', { id: 'otro', storeIds: ['OTRA'] });
    assert.deepEqual(reportLocationDenial(outsider, inDelivery), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
    assert.deepEqual(reportLocationDenial(outsider, { ...inDelivery, driverId: null }), { reason: 'STORE_NOT_ASSIGNED', storeId: 'S1' });
  });
  test('sin orders:deliver (cliente de la orden, personal de mostrador, gerente): PERMISSION_REQUIRED', () => {
    const denied = { reason: 'PERMISSION_REQUIRED', permission: P.ORDERS_DELIVER };
    assert.deepEqual(reportLocationDenial(accessOf('CUSTOMER', { id: 'cliente', storeIds: [] }), inDelivery), denied);
    assert.deepEqual(reportLocationDenial(accessOf('STAFF', { id: 'x', storeIds: ['S1'] }), inDelivery), denied);
    assert.deepEqual(reportLocationDenial(accessOf('MANAGER', { id: 'x', storeIds: ['S1'] }), inDelivery), denied);
    assert.deepEqual(reportLocationDenial(undefined, inDelivery), denied);
  });
  test('el asignado que dejó de ser repartidor (volvió a CUSTOMER) ya no reporta', () => {
    assert.deepEqual(reportLocationDenial(accessOf('CUSTOMER', { id: 'driver', storeIds: [] }), inDelivery), { reason: 'PERMISSION_REQUIRED', permission: P.ORDERS_DELIVER });
  });
  test('la denegación no depende del estado de la orden: el estado se revisa después', () => {
    assert.equal(reportLocationDenial(driver, { ...inDelivery, status: 'READY' }), null);
    assert.deepEqual(reportLocationDenial(accessOf('DELIVERY', { id: 'otro', storeIds: ['S1'] }), { ...inDelivery, status: 'DELIVERED' }), { reason: 'NOT_ASSIGNED_DRIVER' });
  });

  test('lee la ubicación quien ve la orden: su cliente, el personal de la sucursal, su repartidor y ADMIN', () => {
    assert.equal(canViewOrder(accessOf('CUSTOMER', { id: 'cliente', storeIds: [] }), inDelivery), true);
    assert.equal(canViewOrder(accessOf('STAFF', { id: 'x', storeIds: ['S1'] }), inDelivery), true);
    assert.equal(canViewOrder(accessOf('MANAGER', { id: 'x', storeIds: ['S1'] }), inDelivery), true);
    assert.equal(canViewOrder(driver, inDelivery), true);
    assert.equal(canViewOrder(accessOf('ADMIN', { id: 'x', storeIds: [] }), inDelivery), true);
  });
  test('no la lee otro cliente, otro repartidor, ni el personal de otra sucursal', () => {
    assert.equal(canViewOrder(accessOf('CUSTOMER', { id: 'otro', storeIds: [] }), inDelivery), false);
    assert.equal(canViewOrder(accessOf('DELIVERY', { id: 'otro', storeIds: ['S1'] }), inDelivery), false);
    assert.equal(canViewOrder(accessOf('STAFF', { id: 'x', storeIds: ['OTRA'] }), inDelivery), false);
  });
});

describe('storeItemDenial (catalog:manage y stock:manage por sucursal)', () => {
  const staffA = accessOf('STAFF', { storeIds: ['A'] });
  const managerA = accessOf('MANAGER', { storeIds: ['A'] });
  const admin = accessOf('ADMIN', { storeIds: [] });

  test('en una sucursal asignada (WORKS_AT): permitido', () => {
    assert.equal(storeItemDenial(staffA, P.STOCK_MANAGE, 'A'), null);
    assert.equal(storeItemDenial(managerA, P.CATALOG_MANAGE, 'A'), null);
    assert.equal(storeItemDenial(managerA, P.STOCK_MANAGE, { toString: () => 'A' }), null);
  });
  test('en otra sucursal: STORE_NOT_ASSIGNED con su storeId', () => {
    assert.deepEqual(storeItemDenial(staffA, P.STOCK_MANAGE, 'B'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'B' });
    assert.deepEqual(storeItemDenial(managerA, P.CATALOG_MANAGE, 'B'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'B' });
  });
  test('sin el permiso: PERMISSION_REQUIRED antes que el alcance', () => {
    assert.deepEqual(storeItemDenial(staffA, P.CATALOG_MANAGE, 'A'), { reason: 'PERMISSION_REQUIRED', permission: P.CATALOG_MANAGE });
    assert.deepEqual(storeItemDenial(accessOf('DELIVERY', { storeIds: ['A'] }), P.STOCK_MANAGE, 'B'), { reason: 'PERMISSION_REQUIRED', permission: P.STOCK_MANAGE });
    assert.deepEqual(storeItemDenial(null, P.STOCK_MANAGE, 'A'), { reason: 'PERMISSION_REQUIRED', permission: P.STOCK_MANAGE });
  });
  test('scope:all_stores (ADMIN): cualquier sucursal, también un artículo sin sucursal', () => {
    assert.equal(storeItemDenial(admin, P.CATALOG_MANAGE, 'Z'), null);
    assert.equal(storeItemDenial(admin, P.STOCK_MANAGE, null), null);
  });
  test('artículo sin sucursal (sin migrar): fuera del alcance del personal', () => {
    assert.deepEqual(storeItemDenial(managerA, P.CATALOG_MANAGE, null), { reason: 'STORE_NOT_ASSIGNED', storeId: null });
  });
  test('managesStoreItems: catálogo o inventario en esa sucursal', () => {
    assert.equal(managesStoreItems(staffA, 'A'), true);
    assert.equal(managesStoreItems(staffA, 'B'), false);
    assert.equal(managesStoreItems(admin, 'B'), true);
    assert.equal(managesStoreItems(accessOf('CUSTOMER'), 'S1'), false);
    assert.equal(managesStoreItems(null, 'A'), false);
  });
  test('seesStoreItems: quien administra la sucursal o tiene scope:all_stores', () => {
    assert.equal(seesStoreItems(staffA, 'A'), true);
    assert.equal(seesStoreItems(staffA, 'B'), false);
    assert.equal(seesStoreItems(admin, 'B'), true);
    assert.equal(seesStoreItems({ ...accessOf('CUSTOMER'), permissions: [P.ALL_STORES] }, 'B'), true);
    assert.equal(seesStoreItems(accessOf('CUSTOMER'), 'A'), false);
    assert.equal(seesStoreItems(null, 'A'), false);
  });
});

describe('propiedad y gestión de sucursales', () => {
  const owner = accessOf('OWNER', { storeIds: ['WORK'] });
  owner.ownedStoreIds = ['OWNED'];

  test('OWNER solo obtiene alcance de las sucursales propias, aunque tenga WORKS_AT en otra', () => {
    assert.equal(inStoreScope(owner, 'OWNED'), true);
    assert.equal(inStoreScope(owner, 'WORK'), false);
    assert.deepEqual(storeStaffDenial(owner, 'OWNED'), null);
    assert.deepEqual(storeStaffDenial(owner, 'WORK'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'WORK' });
  });

  test('solo ADMIN puede administrar propietarios y crear sucursales; OWNER actualiza solo las propias', () => {
    assert.deepEqual(storeManagementDenial(owner, 'OWNED'), null);
    assert.deepEqual(storeManagementDenial(owner, 'WORK'), { reason: 'STORE_NOT_ASSIGNED', storeId: 'WORK' });
    assert.deepEqual(storeManagementDenial(accessOf('MANAGER'), 'OWNED'), { reason: 'PERMISSION_REQUIRED', permission: P.STORES_MANAGE });
    assert.deepEqual(storeManagementDenial(accessOf('ADMIN', { storeIds: [] }), 'ANY'), null);
  });

  test('el personal sin staff:manage no puede consultar ni cambiar la plantilla', () => {
    assert.deepEqual(storeStaffDenial(accessOf('MANAGER'), 'S1'), { reason: 'PERMISSION_REQUIRED', permission: P.STAFF_MANAGE });
    assert.deepEqual(storeStaffDenial(accessOf('STAFF'), 'S1'), { reason: 'PERMISSION_REQUIRED', permission: P.STAFF_MANAGE });
  });
});

describe('categoryDenial (categorías globales)', () => {
  test('ADMIN puede crearlas', () => {
    assert.equal(categoryDenial(accessOf('ADMIN')), null);
  });
  test('MANAGER: tiene catalog:manage pero le falta scope:all_stores', () => {
    assert.deepEqual(categoryDenial(accessOf('MANAGER')), { reason: 'PERMISSION_REQUIRED', permission: P.ALL_STORES });
  });
  test('STAFF y CUSTOMER: les falta catalog:manage', () => {
    for (const role of ['STAFF', 'CUSTOMER', 'DELIVERY']) {
      assert.deepEqual(categoryDenial(accessOf(role)), { reason: 'PERMISSION_REQUIRED', permission: P.CATALOG_MANAGE });
    }
    assert.deepEqual(categoryDenial(undefined), { reason: 'PERMISSION_REQUIRED', permission: P.CATALOG_MANAGE });
  });
});

describe('reportStoreScope (reportes por sucursal)', () => {
  test('ADMIN sin storeId: todas (storeIds null); con storeId: esa', () => {
    assert.deepEqual(reportStoreScope(accessOf('ADMIN', { storeIds: [] })), { storeIds: null });
    assert.deepEqual(reportStoreScope(accessOf('ADMIN', { storeIds: [] }), 'B'), { storeIds: ['B'] });
  });
  test('MANAGER sin storeId: sus WORKS_AT (ninguna si no tiene)', () => {
    assert.deepEqual(reportStoreScope(accessOf('MANAGER', { storeIds: ['A', 'C'] })), { storeIds: ['A', 'C'] });
    assert.deepEqual(reportStoreScope(accessOf('MANAGER', { storeIds: [] })), { storeIds: [] });
  });
  test('MANAGER con storeId: la suya sí, otra STORE_NOT_ASSIGNED', () => {
    assert.deepEqual(reportStoreScope(accessOf('MANAGER', { storeIds: ['A'] }), 'A'), { storeIds: ['A'] });
    assert.deepEqual(reportStoreScope(accessOf('MANAGER', { storeIds: ['A'] }), 'B'), { denied: { reason: 'STORE_NOT_ASSIGNED', storeId: 'B' } });
  });
});

describe('canSeeStatusActor (quién ve `by` en statusHistory)', () => {
  const order = { id: 'O1', userId: 'cliente', storeId: 'S1', mode: 'PICKUP' };
  const delivery = { ...order, mode: 'DELIVERY', status: 'READY' };

  test('el cliente de la orden nunca ve quién fue, aunque sea ADMIN', () => {
    assert.equal(canSeeStatusActor(accessOf('CUSTOMER', { id: 'cliente', storeIds: [] }), order), false);
    assert.equal(canSeeStatusActor(accessOf('ADMIN', { id: 'cliente', storeIds: [] }), order), false);
  });

  test('personal de la sucursal y ADMIN lo ven', () => {
    for (const role of ['STAFF', 'MANAGER']) assert.equal(canSeeStatusActor(accessOf(role, { id: 'x', storeIds: ['S1'] }), order), true, role);
    assert.equal(canSeeStatusActor(accessOf('ADMIN', { id: 'x', storeIds: [] }), order), true);
    assert.equal(canSeeStatusActor(accessOf('DELIVERY', { id: 'x', storeIds: ['S1'] }), delivery), true);
  });

  test('quien no puede ver la orden tampoco ve quién fue', () => {
    assert.equal(canSeeStatusActor(accessOf('STAFF', { id: 'x', storeIds: ['OTRA'] }), order), false);
    assert.equal(canSeeStatusActor(accessOf('DELIVERY', { id: 'x', storeIds: ['S1'] }), order), false); // PICKUP
    assert.equal(canSeeStatusActor(accessOf('CUSTOMER', { id: 'otro', storeIds: [] }), order), false);
    assert.equal(canSeeStatusActor(null, order), false);
  });
});
