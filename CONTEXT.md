# CONTEXT.md: PickarooAPI explicado para agentes y desarrolladores

Este archivo explica el proceso completo y el código de PickarooAPI para quien lo va a cambiar (personas o agentes de IA). El [README](README.md) solo explica cómo arrancar, probar y publicar. Todo lo que dice este archivo corresponde al código del repositorio; si cambias el código, actualiza aquí la parte afectada en el mismo commit.

## Índice

1. [Propósito y reglas del marketplace](#1-propósito-y-reglas-del-marketplace)
2. [Arquitectura y flujo de una petición](#2-arquitectura-y-flujo-de-una-petición)
3. [Mapa de archivos](#3-mapa-de-archivos)
4. [Modelo de datos](#4-modelo-de-datos)
5. [Flujos principales](#5-flujos-principales)
6. [Contrato GraphQL](#6-contrato-graphql)
7. [Variables de entorno](#7-variables-de-entorno)
8. [Scripts y comandos](#8-scripts-y-comandos)
9. [Datos de demostración (seed)](#9-datos-de-demostración-seed)
10. [Pruebas](#10-pruebas)
11. [Despliegue en Render](#11-despliegue-en-render)
12. [Convenciones para cambiar el código](#12-convenciones-para-cambiar-el-código)
13. [Huecos conocidos y trampas](#13-huecos-conocidos-y-trampas)
14. [Diagramas](#14-diagramas)
15. [Apéndice: ejemplos de operaciones](#15-apéndice-ejemplos-de-operaciones)

---

## 1. Propósito y reglas del marketplace

PickarooAPI es el backend GraphQL de Pickaroo, un **marketplace**: cada sucursal (`Store`) es un negocio independiente con su propio catálogo de productos y paquetes, su stock y su política de reparto. La usan la app Android (clientes y repartidores) y el dashboard web (personal y administración). Los datos de demostración traen dos negocios: CARNYFRUT Centro (carne asada y parrilladas) y Frutería La Huerta.

Reglas que atraviesan todo el código:

- **Productos y paquetes son de una sucursal** (`storeId` obligatorio e inmutable). El stock vive en el producto, así que es por sucursal por construcción.
- **Las categorías son globales**: las comparten todas las sucursales y solo ADMIN las crea (`catalog:manage` + `scope:all_stores`).
- **Un carrito, una cotización y una orden son de una sola sucursal**: la de sus artículos. El `storeId` que manda el cliente es solo una pista que se valida.
- **El personal actúa solo sobre sus sucursales** (`WORKS_AT` en Neo4j); ADMIN (`scope:all_stores`) sobre todas.
- **Una orden a domicilio en camino siempre tiene repartidor**, y un repartidor lleva como máximo una entrega activa.
- **Lo que decide un cobro nunca sale del caché**: precios, descuentos y stock se leen de MongoDB al cotizar y al comprar.
- **Los clientes traducen los errores por `extensions.code`**, nunca muestran el `message` (que va en español).
- **La auditoría nunca frena al usuario**: mongoAPI publica en RabbitMQ y sigue; si el broker está caído, el evento se pierde con un aviso.

Importes en **pesos mexicanos** como `Float` (no centavos enteros); `round2` y `sumMoney` redondean a dos decimales con `Number`. Las cantidades (carrito, paquete, stock) son enteros: `quantity: 2` de un producto `KG` son dos kilos; el contrato no admite `0.5`.

---

## 2. Arquitectura y flujo de una petición

![Arquitectura del backend](docs/diagramas/arquitectura.png)

```text
Cliente ─► Gateway :4000 ─┬─► mongoAPI :4001 ──► MongoDB   (datos del negocio)
                          │        │  ├────────► Redis     (sesiones con permisos, caché, carrito)
                          │        │  ├────────► Neo4j     (roles, permisos, sucursales, menús)
                          │        │  └─ eventos ─► RabbitMQ  cola "eventos-seguridad"
                          │        │                    │
                          └─► auditAPI :4003 ◄──────────┘ consume
                                   └────────► ScyllaDB  (bitácora inmutable)
```

### 2.1 Procesos, puertos y federación

| Proceso | Carpeta | Puerto | Qué hace |
|---|---|---|---|
| Gateway | `gateway/` | `PORT_GATEWAY`, si no `PORT` (Render), si no 4000 | Apollo Gateway con `IntrospectAndCompose`: compone los subgrafos `pickaroo` y `auditoria` (este último solo si `AUDIT_ENABLED` no es `false`). Expone GraphQL en `/` y `GET /health` → `{"status":"ok"}`. |
| mongoAPI | `services/mongoAPI/` | `PORT_CAMPAMENTOS` (4001; nombre heredado del boilerplate) | Subgrafo `pickaroo`: reglas de negocio, MongoDB, Redis, Neo4j y el productor de RabbitMQ. |
| auditAPI | `services/auditAPI/` | `PORT_AUDITORIA` (4003) | Subgrafo `auditoria`: worker RabbitMQ → ScyllaDB y consultas de la bitácora (`audit:view`). Es el único que lee y escribe ScyllaDB. |

- Los subgrafos usan **Apollo Federation 2.3**. mongoAPI declara entidades con `@key(fields: "id")` para `User`, `Category`, `Product`, `Package`, `Store` y `Order`. auditAPI declara `User @key(fields: "id", resolvable: false)`: `AuditEvent.actor` lo completa el gateway con el subgrafo `pickaroo`.
- El gateway reenvía a cada subgrafo `authorization`, la IP del cliente (primera entrada de `x-forwarded-for` o la dirección del socket) como `x-forwarded-for`, y el `user-agent` (`AuthenticatedDataSource` en `gateway/index.js`).
- Al arrancar, el gateway intenta componer `GATEWAY_COMPOSE_RETRIES` veces (15; 90 con `NODE_ENV=production`), uno cada 2 s. Los subgrafos deben responder en ese plazo; auditAPI responde aunque ScyllaDB no esté listo.
- CORS: abierto por omisión; `CORS_ORIGIN` (lista separada por comas, sin barra final; se quita si se escribe) lo limita. `*` lo deja abierto.
- Un `GET /` simple responde 400 (protección CSRF de Apollo): por eso el health check es `/health`.
- `includeStacktraceInErrorResponses` es `NODE_ENV !== 'production'` en los tres procesos; con `NODE_ENV=production` Apollo además desactiva la introspección por omisión.

### 2.2 Cómo se valida cada petición (JWT + sesión)

Autenticación híbrida: un JWT HS256 y una sesión activa en Redis.

1. El cliente manda `Authorization: Bearer <token>` al gateway, que lo reenvía al subgrafo.
2. El contexto de mongoAPI (`createAuthContext` en `src/auth.js`) se ejecuta en **cada** petición:
   - Verifica firma y expiración con `JWT_SECRET` (`algorithms: ['HS256']`). Si falla, emite `TOKEN_EXPIRED` o `TOKEN_INVALID` (`SECURITY`) y sigue como anónimo.
   - Si Redis no está listo, sigue como anónimo (falla cerrado).
   - Lee `session:<jti>` (JSON). Si no existe o su `userId` no es el `sub` del token, emite `SESSION_REVOKED` y sigue como anónimo.
   - Si todo está bien, `ctx.currentUser = { id, name, email, role, permissions, storeIds, degraded }`. **Los permisos salen de la sesión**: una petición no consulta Neo4j (salvo `canAccessRoute`, `myMenu` y las operaciones de roles).
3. Los resolvers usan las guardas `requireAuth`, `requirePermission`, `requireSelfOrPermission` y `forbidden` de `auth.js`, y las reglas puras de `domain/access.js`.
4. auditAPI repite la verificación en su `src/auth.js` (mismo `JWT_SECRET`, mismo Redis) y exige `audit:view` (`requireAuditView`).

### 2.3 Cómo se codifican los errores

- Las reglas lanzan `DomainError(message, code, details)` (`domain/errors.js`). El constructor rechaza un `code` que no esté en `ERROR_CODES`.
- Las guardas de sesión lanzan `GraphQLError` con `extensions.code` (`UNAUTHENTICATED`, `FORBIDDEN` con `reason`).
- `formatApiError` (`infrastructure/format-error.js`, el `formatError` de mongoAPI) convierte:
  - `DomainError` → su `code` y sus detalles (`newQuote`, `unavailable`…);
  - `ValidationError` de Mongoose → `VALIDATION_ERROR` con `field` y `violations: [{ field, rule }]`;
  - E11000 (clave única) → `EMAIL_ALREADY_REGISTERED` si el campo es `email`, si no `DUPLICATE_VALUE` con `field`;
  - errores de Neo4j `ServiceUnavailable` / `SessionExpired` → `SERVICE_UNAVAILABLE` con `service: RBAC`;
  - todo lo demás sin cambios (los de Apollo traen su propio código).
- auditAPI: `formatError` devuelve `SERVICE_UNAVAILABLE` (`service: AUDIT_LOG`) para errores de resolvers mientras ScyllaDB no esté listo, salvo `UNAUTHENTICATED` y `FORBIDDEN`.
- El catálogo completo está en [6.4](#64-catálogo-de-códigos-de-error).

### 2.4 Arranque de cada proceso

**mongoAPI** (`services/mongoAPI/src/index.js`):

1. `import './load-env.js'` (primero): carga los `.env` (ver [7.1](#71-orden-de-carga-de-los-env)). Lee el SDL de `schema.graphql`.
2. Conecta a MongoDB con `mongoConfig()` y espera (si MongoDB no responde, el proceso termina con error).
3. `syncIndexes()` en cada modelo: puede crear o **eliminar** índices para alinearlos con los esquemas; un error se registra como advertencia. Luego comprueba que exista `one_active_delivery_per_driver`; si no, imprime un aviso `🚨 ÍNDICE AUSENTE` y sigue.
4. `runMigrations()` (idempotentes; un fallo se registra y no detiene el arranque).
5. `initRedis()`: espera hasta 3 s; si Redis no responde, sigue reintentando en segundo plano. Al conectar (y al reconectar) vacía `Product:*`, `User:*` y `user:*:orders:recent`.
6. `initNeo4j(onReady)`: al conectar (y en cada reconexión, reintento cada 10 s) ejecuta `bootstrapRbac` con las sucursales de MongoDB.
7. `initEvents()`: conecta el productor de RabbitMQ sin bloquear ni lanzar (reintenta solo).
8. Arranca Apollo Server (`buildSubgraphSchema`, `auditPlugin`, `formatApiError`) con `startStandaloneServer`; el contexto es `createAuthContext(redisClient)`.
9. Si `SEED=true`, ejecuta el seed **después** de escuchar y de las migraciones (espera a `Seed OK` antes de probar).

**auditAPI** (`services/auditAPI/src/index.js`): carga los `.env`; conecta Redis (sesiones); `initScylla` reintenta cada 5 s hasta conectar y crear keyspace y tablas, y entonces arranca el consumidor de RabbitMQ (una sola vez); el servidor GraphQL escucha desde el principio.

**Gateway** (`gateway/index.js`): carga los `.env`, compone los subgrafos con reintentos, monta `/health` y GraphQL en `/`.

Cada proceso imprime al arrancar una línea con los `.env` que leyó (`🔧 mongoAPI: variables de services/mongoAPI/.env.`) y, si el `.env` de la raíz apunta fuera de esta máquina, un aviso (`⚠️  mongoAPI: usando el .env de la raíz: servicios en la nube (...), no el Docker local.`).

### 2.5 Qué pasa si falla un servicio

| Servicio caído | Efecto |
|---|---|
| MongoDB | mongoAPI no arranca: si la conexión inicial falla, el proceso termina con error (con `npm start`, el supervisor detiene los demás y Render reinicia). |
| Redis (por completo) | Nadie inicia sesión ni usa un token existente: `login`, `refreshToken`, `assignRole`, `assignUserToStore` y `removeUserFromStore` responden `SERVICE_UNAVAILABLE` (`SESSIONS`); las demás operaciones autenticadas llegan como `UNAUTHENTICATED` porque el contexto no puede verificar la sesión. El carrito responde `SERVICE_UNAVAILABLE` (`CART`). `quoteOrder` cotiza sin `quoteId`. Las lecturas van directo a MongoDB. |
| Redis (a mitad de una operación) | `SERVICE_UNAVAILABLE` con `service: SESSIONS` (sesiones, refresh, logout) o `LOCATION` (ubicación del repartidor), nunca un error interno. |
| Neo4j | `login` entra con permisos vacíos (`access.degraded = true`) y registra `RBAC_UNAVAILABLE`: nadie gana privilegios sin el grafo. `refreshToken` responde `SERVICE_UNAVAILABLE` (`RBAC`) sin gastar el token. `canAccessRoute` y `myMenu` fallan cerrado (`SERVICE_UNAVAILABLE`, `RBAC`). Las consultas tienen un tope de `NEO4J_QUERY_TIMEOUT_MS` (5000). |
| RabbitMQ | Los eventos se descartan con **un** aviso por caída; la petición no se retrasa ni falla. El productor reconecta solo (1 s, 2 s, 4 s… hasta 30 s). |
| ScyllaDB | auditAPI no consume: los eventos esperan en la cola durable. Las consultas de la bitácora responden `SERVICE_UNAVAILABLE` (`AUDIT_LOG`). |

---

## 3. Mapa de archivos

```text
PickarooAPI/
├── README.md                     guía corta para personas (arrancar, nube, Render, pruebas)
├── CONTEXT.md                    este archivo
├── package.json                  workspaces (gateway, services/*) y scripts raíz
├── docker-compose.yml            MongoDB, RabbitMQ, Redis Stack, Neo4j y ScyllaDB (solo las bases)
├── render.yaml                   Blueprint de Render: un Web Service con los tres procesos
├── .env.example                  plantilla del .env de la RAÍZ (servicios alojados)
├── schema/api.graphql            esquema que ven los clientes (GENERADO: npm run schema:build)
├── docs/
│   ├── PLAN-neo4j-scylladb.md    diseño de RBAC y bitácora, con los diagramas UML
│   ├── DEFENSA-EN-VIVO.md        guion de la demostración en vivo
│   ├── diagramas/*.png           arquitectura, grafo-rbac, uml-login, uml-operaciones, uml-auditoria
│   └── handover/                 copia del handover del workspace (estado, reglas, agentes)
├── scripts/
│   ├── env-files.js              qué .env lee cada proceso y en qué orden; detección local/nube
│   ├── start.js                  npm start: levanta los procesos de producción (supervisor)
│   ├── start-plan.js             qué procesos arranca npm start (auditAPI solo si AUDIT_ENABLED)
│   ├── supervisor.js             si un proceso muere, detiene los demás y sale con error
│   ├── build-schema.js           npm run schema:build / schema:check
│   ├── build-rbac-script.js      npm run rbac:script / rbac:check
│   ├── init-rbac.cql             catálogo RBAC para cypher-shell (GENERADO)
│   └── *.test.js                 pruebas de env-files, start-plan, supervisor, nombre de la cola,
│                                 configuración compartida y aislamiento de integración
├── gateway/
│   ├── index.js                  Apollo Gateway, /health, reenvío de JWT/IP/User-Agent
│   ├── config.js                 puerto, subgrafos, AUDIT_ENABLED, CORS, reintentos (funciones puras)
│   ├── load-env.js               carga el .env de la raíz y gateway/.env
│   └── test/config.test.js
├── services/mongoAPI/
│   ├── .env.example
│   ├── src/
│   │   ├── index.js              arranque, helpers, resolvers y servidor del subgrafo pickaroo
│   │   ├── schema.graphql        SDL del subgrafo pickaroo
│   │   ├── auth.js               contexto JWT+sesión, guardas, login/refresh/logout, roles
│   │   ├── config.js             nombres de variables de MongoDB, Neo4j, RabbitMQ y Redis (puro)
│   │   ├── load-env.js           carga el .env de la raíz y services/mongoAPI/.env
│   │   ├── migrate.js            npm run migrate (migraciones sin arrancar la API)
│   │   ├── domain/               reglas puras, sin Mongoose ni Apollo
│   │   │   ├── entities.js       productos, paquetes, precios, descuentos, envío, carrito, estados
│   │   │   ├── access.js         roles, permisos, rutas, menú y reglas de acceso
│   │   │   ├── errors.js         catálogo de códigos (ERROR_CODES, FORBIDDEN_REASONS) y DomainError
│   │   │   ├── refresh-tokens.js forma, hash, vencimiento y sucesor de los refresh tokens
│   │   │   ├── driver-location.js coordenadas válidas, punto guardado y su vista
│   │   │   └── migrations.js     decisiones puras de las migraciones de datos
│   │   └── infrastructure/
│   │       ├── models/           un archivo por modelo Mongoose; index.js exporta todos
│   │       ├── redis-om.js       cliente Redis, esquemas Redis OM, purga de cachés al conectar
│   │       ├── entity-cache.js   cache-aside de Product y User
│   │       ├── cart-store.js     carrito (HASH)
│   │       ├── quote-store.js    cotizaciones (15 min)
│   │       ├── recent-orders.js  ids de pedidos recientes
│   │       ├── refresh-store.js  refresh tokens: rotación y revocación atómicas (Lua)
│   │       ├── location-store.js última ubicación del repartidor (Lua, reloj de Redis)
│   │       ├── neo4j.js          driver, reintentos, timeout de consultas
│   │       ├── rbac-graph.js     bootstrapRbac, sincronización de sucursales y usuarios, roles
│   │       ├── rbac.service.js   validarAccesoRuta y obtenerMenuUsuario (lectura)
│   │       ├── rabbitmq.js       productor: conexión, publicación persistente, reconexión
│   │       ├── events.js         sobre del evento, scrubber, diff y plugin de Apollo
│   │       ├── security-events.js fábricas de LOGIN_FAILED, LOGIN_SUCCESS, USER_REGISTERED, ROLE_CHANGED
│   │       ├── format-error.js   errores → extensions.code
│   │       ├── migrations.js     migraciones de datos sobre MongoDB
│   │       ├── passwords.js      scrypt (hash y verificación)
│   │       ├── seed.js           datos de demostración (SEED=true)
│   │       └── seed-guard.js     contraseñas del seed y su guardia de producción
│   └── test/                     config.test.js y test/domain/*.test.js (sin Docker)
├── services/auditAPI/
│   ├── .env.example
│   ├── src/
│   │   ├── index.js              resolvers de la bitácora y arranque (Redis, ScyllaDB, consumidor)
│   │   ├── schema.graphql        SDL del subgrafo auditoria
│   │   ├── auth.js               JWT + sesión de Redis, permiso audit:view
│   │   ├── config.js             RabbitMQ y Redis (copia de los de mongoAPI)
│   │   ├── load-env.js           .env de la raíz, services/auditAPI/.env y services/mongoAPI/.env
│   │   ├── queue.js              nombre de la cola y prefetch
│   │   ├── scylla-options.js     opciones de conexión, keyspace y replicación (puro)
│   │   ├── scylla.js             keyspace, tablas, saveEvent y consultas CQL
│   │   └── worker-auditoria.js   consumidor: normalize, ack/nack, mensajes venenosos, reconexión
│   └── test/                     config, scylla, scylla-init, scylla-options, worker-auditoria
└── test/integration/             npm run test:integration (contra el Compose)
    ├── run.js                    orquesta: omitir sin Docker, aislamiento, limpiar, correr
    ├── stack.js                  arranca la API de pruebas, limpia Neo4j/Redis/Mongo
    ├── child-env.js              entorno aislado de los procesos hijos (solo localhost)
    ├── client.js                 cliente GraphQL y usuarios del seed
    └── *.test.js                 auth, refresh, rbac, permissions, catalog, cart, orders,
                                  status-history, delivery, driver-location, marketplace,
                                  store-visibility, migration, audit
```

Los archivos `.env` son locales y están en `.gitignore`. `package-lock.json` también está ignorado: la instalación no queda fijada por un lockfile.

**Funciones clave del dominio** (`services/mongoAPI/src/domain/entities.js`, sin Mongoose ni Apollo; las clases `Product` y `Package` llevan el `storeId` de su sucursal):

| Función | Qué hace |
|---|---|
| `assertProductPersistable` | Nombre válido (mínimo 2 caracteres), precio positivo y stock entero no negativo. |
| `assertPackagePersistable` | Nombre, precio positivo y de 2 a 40 productos distintos con cantidades enteras positivas. |
| `assertPackageSameStore` | Todos los productos del paquete son de su sucursal (`PACKAGE_STORE_MISMATCH`). |
| `linesStoreId` | Sucursal de una cotización u orden a partir de sus partidas (`MIXED_STORES`, `STORE_MISMATCH`, `ITEM_WITHOUT_STORE`). |
| `cartStoreId` / `assertCartAccepts` | Sucursal de un carrito; rechaza artículos de otra (`CART_STORE_MISMATCH`). |
| `reconcileCart` / `cartLineStatus` | Separa las partidas disponibles de las que no (`DELETED`, `INACTIVE`, `OUT_OF_STOCK`, `INSUFFICIENT_STOCK`, `OTHER_STORE`). |
| `Package.availableStock` | Paquetes completos que alcanzan con el stock de sus productos. |
| `Package.alaCarteTotal` / `savings` | Precio fijo del paquete contra su contenido comprado por separado. |
| `stockDemand` | Cuánto de cada producto consume una compra, suelto o dentro de paquetes. |
| `bestDiscountPercent` / `applyDiscount` | Mayor porcentaje vigente y precio unitario resultante. |
| `priceOrder` | Partidas históricas, stock consolidado y subtotal, descuento, envío y total. |
| `deliveryFee` | Costo de entrega según la sucursal y su umbral de envío gratis. |
| `assertQuoteStillValid` | Compara la compra con la cotización (`PRICE_CHANGED`, `QUOTE_MISMATCH`). |
| `assertTransition` | Cambios de estado permitidos según la modalidad. |
| `statusChangeEntry` | Entrada de `statusHistory` (`status`, `at`, `byUserId`, `byRole`). |
| `deliveryUnavailableReason` / `orderNotAvailableError` | Por qué una orden no se puede aceptar o liberar (`ORDER_NOT_AVAILABLE`). |
| `buildOrderNumber` | Número `PK-AAAAMMDD-SUFIJO`. |
| `round2` / `sumMoney` | Redondeo de importes a dos decimales con `Number` (a diferencia del cálculo en centavos enteros de HITO1). |

Las reglas de acceso (`storeItemDenial`, `orderStatusDenial`, `canViewOrder`, `acceptDeliveryDenial`, `releaseDeliveryDenial`, `reportLocationDenial`, `canSeeStatusActor`, `reportStoreScope`, `categoryDenial`) están en `domain/access.js` y devuelven `null` o `{ reason, permission?, storeId?, status? }`; el resolver arma el `FORBIDDEN`.

---

## 4. Modelo de datos

### 4.1 MongoDB

Siete modelos (`infrastructure/models/`). Todos los documentos principales usan `timestamps` (`createdAt`, `updatedAt`) y `optimisticConcurrency` (no equivale a una transacción entre colecciones). `helpers.js` reúne las funciones de definición (`text`, `money`, `integer`, `ref`, `choice`…) y `location.js` la ubicación compartida (`street`, `city`, `state`, `zipCode`, `lat`, `lng`). El resto de la app importa desde `models/index.js`. Cada dato vive en un solo lugar: lo derivable (stock de un paquete, subtotal, descuento en pesos) se calcula.

| Colección | Campos principales | Incrustado o referenciado |
|---|---|---|
| `users` | `name`, `email` (minúsculas), `passwordHash` (`select: false`), `avatarUrl`, `role` (espejo de Neo4j), `isActive`, `defaultAddressId` | `addresses[]` (hasta 25, con `_id`) |
| `categories` | `name`, `icon`, `sortOrder`. Globales | los productos la referencian con `categoryId` |
| `products` | `storeId` (inmutable), `categoryId`, `name`, `description`, `price`, `imageUrl`, `unit` (`UNIDAD`, `KG`, `LITRO`), `stock`, `isActive` | `discounts[]` (hasta 20: `percent` 0.01–100, `label`, `startsAt`, `endsAt`) |
| `packages` | `storeId` (inmutable), `name`, `description`, `price` fijo, `imageUrl`, `isActive`. **Sin stock propio** | `items[]`: 2 a 40 productos de su sucursal con `quantity` |
| `stores` | `name`, `phone`, `schedule`, `isActive`, `deliveryFee`, `freeDeliveryThreshold` | `address` (ubicación incrustada, obligatoria) |
| `orders` | `number` (`PK-AAAAMMDD-SUFIJO`), `idempotencyKey`, `userId`, `storeId`, `mode`, `status`, `deliveryFee`, `total` (lo cobrado), `notes`, `driverId`, `assignedAt` | `items[]` (hasta 200; recibo inmutable), `deliveryAddress` (copia), `statusHistory[]` (hasta 20; `status`, `at`, `byUserId`, `byRole`, `inferred`) |
| `shopping_lists` | `userId`, `name` | `items[]` (hasta 200; producto o paquete, sin duplicados) |

**Incrustación** cuando el dato pertenece al documento, está acotado y se lee con él: direcciones, descuentos, contenido de paquetes, partidas. **Referencias** (`ObjectId`) para lo compartido o sin límite: sucursal y categoría de un producto, sucursal y productos de un paquete, usuario y sucursal de un pedido, y el producto **o** el paquete de cada partida (`productId` o `packageId`, nunca ambos: `assertOneRef`). Una referencia Mongoose no es una clave foránea: la app comprueba la existencia en cada operación.

**Una partida de orden** guarda solo lo cobrado: referencia, `name`, `unit`, `quantity`, `unitPrice` (precio de lista), `discountPercent` e importe `lineTotal`; si es un paquete, copia su contenido (`contents`). El descuento en pesos, el `subtotal` y el `discountTotal` se derivan (`lineDiscount`, `orderSubtotal`, `orderDiscountTotal`) y GraphQL los calcula al consultarlos.

**Índices principales:**

- `users.email` único (el correo se guarda en minúsculas); `categories.name` único con colación `es` de fuerza 2 (sin distinguir mayúsculas); `categories.sortOrder`.
- `orders.number` único; `{ userId, idempotencyKey }` único cuando la clave es una cadena (índice parcial).
- Productos: `{ categoryId, isActive }`, `{ storeId, categoryId, isActive }` (catálogo de una sucursal) e índice de texto sobre `name` y `description`.
- Paquetes: `{ isActive }`, `{ storeId, isActive }` y `items.productId` (qué paquetes contienen un producto).
- Sucursales: `{ address.city, isActive }`.
- Pedidos: `{ userId, createdAt }`, `{ status, createdAt }`, `{ storeId, status }`, `{ storeId, status, mode, driverId, createdAt }` (entregas disponibles), `{ driverId, status, updatedAt }` (entregas de un repartidor).
- **`one_active_delivery_per_driver`**: `driverId` único entre los pedidos con `driverId` de tipo ObjectId y `status` en `READY` / `IN_DELIVERY` (índice parcial). Es lo que garantiza una sola entrega activa por repartidor.
- Listas: `{ userId, updatedAt }`.

**Migraciones de datos** (`infrastructure/migrations.js`; decisiones puras en `domain/migrations.js`). Corren en cada arranque de mongoAPI (después de `syncIndexes()` y antes del seed) y solas con `npm run migrate` (misma conexión que mongoAPI; no arranca la API). Son idempotentes: una segunda corrida cambia 0 documentos.

- `backfillCatalogStores` (`planCatalogStoreBackfill`): todo producto o paquete sin `storeId` pasa a la **sucursal activa más antigua por `createdAt`** y registra `🧭 Migración storeId: productos N, paquetes M → "Sucursal"`. Si hay sucursales pero ninguna activa, usa la más antigua y avisa (sus artículos quedan ocultos hasta reactivarla). Si no existe ninguna sucursal, avisa y deja los artículos sin sucursal: no se listan y no se pueden comprar (`ITEM_WITHOUT_STORE`) hasta crear una sucursal y volver a correrla. Las categorías no se migran.
- `backfillStatusHistory` (`planStatusHistoryBackfill`): a cada orden sin historial (ausente o vacío) le sintetiza `PENDING` en `createdAt` y, si su estado actual no es `PENDING`, ese estado en `updatedAt`; ambas con `inferred: true` y sin autor. Registra `🧭 Migración historial de estados: órdenes N`. Cada escritura repite la condición "sin historial", así no pisa una orden que cambió durante la migración. Además, `statusChangeUpdate` (en `index.js`) antepone un `PENDING` inferido si el historial de una orden no empieza en `PENDING` al cambiar su estado.

### 4.2 Redis

MongoDB es la fuente de verdad. Redis Stack guarda el estado temporal y copias de lectura. Interfaz: RedisInsight en `http://localhost:8001`.

| Uso | Clave y forma | TTL | Archivo |
|---|---|---|---|
| Sesión del JWT | `session:<jti>` JSON `{ userId, role, permissions, storeIds, degraded, ip, userAgent, loginAt }` | `JWT_TTL_SECONDS` (3600) | `auth.js` |
| Índice de sesiones | `user:<userId>:sessions` SET de `jti` | igual que la sesión | `auth.js` |
| Refresh token vigente | `refresh:<sha256>` JSON `{ userId, familyId, createdAt, expiresAt }`; el token nunca se guarda | `REFRESH_TTL_SECONDS` (30 días), completo en cada canje | `refresh-store.js` |
| Refresh token ya canjeado | `refresh:spent:<sha256>` JSON `{ familyId, userId }` | `REFRESH_TTL_SECONDS` desde el canje | `refresh-store.js` |
| Ventana de gracia | `refresh:grace:<sha256>` JSON `{ userId, familyId, jti, iat, nonce }` | `REFRESH_REUSE_GRACE_SECONDS` (10) | `refresh-store.js` |
| Familia (un dispositivo) | `refresh-family:<familyId>` (hash del token vigente) y `refresh-family:<familyId>:sessions` (SET de `jti`) | `REFRESH_TTL_SECONDS`, se renueva en cada canje | `refresh-store.js` |
| Índice de familias | `user:<userId>:refresh-families` SET de `familyId` | `REFRESH_TTL_SECONDS`, se renueva en login y canje | `refresh-store.js` |
| Caché de productos (Redis OM, JSON) | `Product:<id>` | `CACHE_TTL_PRODUCT` (120) | `entity-cache.js` |
| Caché de usuarios (Redis OM, JSON) | `User:<id>` (sin `passwordHash`) | `CACHE_TTL_USER` (3600) | `entity-cache.js` |
| Carrito | `cart:<userId>` HASH `p:<productId>` / `k:<packageId>` → cantidad | `CART_TTL_SECONDS` (7 días), se renueva con cada cambio | `cart-store.js` |
| Cotización | `quote:<uuid>` JSON con partidas, envío y total | `QUOTE_TTL_SECONDS` (900) | `quote-store.js` |
| Pedidos recientes | `user:<userId>:orders:recent` LIST de ids (máx. 20) | 24 h | `recent-orders.js` |
| Ubicación del repartidor | `driver:loc:<orderId>` JSON `{ lat, lng, at, seq }` (solo el último punto) | `DRIVER_LOCATION_TTL_SECONDS` (600; entero de 1 a 86400, otro valor usa 600), se renueva con cada punto | `location-store.js` |

Límites del carrito (`cart-store.js`): hasta 50 partidas (`CART_FULL`) y cantidades enteras de 1 a 999 (`INVALID_QUANTITY` con `context: CART`).

**Caché de entidades (cache-aside, `entity-cache.js`):**

- Lectura: `product(id)`, `User`, `Order.user`, `ShoppingList.user`, `me` y los campos `product` de partidas y paquetes leen primero Redis; si falta, leen MongoDB y guardan la copia con TTL. Los listados (`products`, `users`, `packages`…) van directo a MongoDB.
- Productos: cualquier cambio (`updateProduct`, `setProductStock`, descuentos…) y cada compra o cancelación que mueve stock **borra** la copia.
- Usuarios: *write-through* (tras guardar en MongoDB se escribe la copia actualizada).
- El `passwordHash` nunca se cachea. `CACHE_DEBUG=true` imprime cada `HIT`, `MISS`, `SAVE` y `DEL`.
- Al conectar o reconectar se vacían `Product:*`, `User:*` y `user:*:orders:recent` (copias). Carritos, cotizaciones, sesiones y refresh tokens **no** se tocan: son estado.
- Redis OM usa solo comandos JSON (no se crean índices de búsqueda).

Los scripts Lua (refresh tokens, ubicación) arman claves a partir de lo que leen: funcionan en un Redis de una instancia, no en Redis Cluster. El caché y las sesiones asumen un solo proceso de mongoAPI.

### 4.3 Neo4j (RBAC)

![Grafo RBAC](docs/diagramas/grafo-rbac.png)

```text
(:User {id}) -[:HAS_ROLE]-> (:Role {name, description})
(:Role) -[:INHERITS]-> (:Role)                      (superior)-[:INHERITS]->(inferior)
(:Role) -[:HAS_PERMISSION]-> (:Permission {name})   permisos de operación
(:Role) -[:CAN_ACCESS]-> (:Route {path})            solo el rol más bajo autorizado
(:Role) -[:CAN_VIEW_MENU]-> (:MenuNode {id, title, order})
(:MenuNode) -[:HAS_CHILD]-> (:MenuNode)             submenús
(:MenuNode) -[:NAVIGATES_TO]-> (:Route)             acción del clic
(:User) -[:WORKS_AT]-> (:Store {id})                alcance por sucursal
```

- Los `id` de `User` y `Store` son los `_id` de MongoDB. La API crea el `User` en su primer login (auto-reparación con el rol espejo de MongoDB) o en el seed; las sucursales se sincronizan al arrancar y al crear o editar una (`syncStores`).
- **Fuente de verdad: Neo4j.** `users.role` en MongoDB es un espejo: lo actualiza `assignRole` y se corrige en el login si difiere.
- El tipo GraphQL se llama `MenuItem` (contrato de los clientes); en Neo4j la etiqueta es `MenuNode`.
- Neo4j Browser: `http://localhost:7474` (usuario `neo4j`); por ejemplo `MATCH (u:User)-[r]->(n) RETURN u, r, n`.

**Restricciones de unicidad** (las crean `bootstrapRbac` y `init-rbac.cql`): `unique_user_id` (`User.id`), `unique_role_name` (`Role.name`), `unique_route_path` (`Route.path`), `unique_menu_id` (`MenuNode.id`), `unique_permission_name` (`Permission.name`) y `unique_store_id` (`Store.id`).

**Roles y permisos** (`ROLE_CATALOG` y `PERMISSION_CATALOG` en `domain/access.js`). Los permisos efectivos son los del rol más los de todos los que hereda (`[:INHERITS*0..]`):

| Rol | Hereda de | Para quién | Permisos propios |
|---|---|---|---|
| `CUSTOMER` | — | Cliente | ninguno (lo suyo se controla por dueño) |
| `STAFF` | CUSTOMER | Empleado de mostrador | `orders:prepare`, `stock:manage` |
| `DELIVERY` | CUSTOMER | Repartidor | `orders:deliver` |
| `MANAGER` | STAFF | Gerente de sucursal | `catalog:manage`, `reports:view` |
| `ADMIN` | MANAGER | Dueño / sistemas | `orders:deliver`, `stores:manage`, `users:manage`, `audit:view`, `scope:all_stores` |

Jerarquía de 4 niveles: ADMIN (4) → MANAGER (3) → STAFF (2) → CUSTOMER (1); DELIVERY (2) → CUSTOMER. ADMIN no hereda de DELIVERY.

| Permiso | Qué permite |
|---|---|
| `orders:prepare` | Confirmar, preparar, marcar listas y cancelar órdenes de su sucursal; entregar las de recogida. |
| `orders:deliver` | Aceptar órdenes DELIVERY listas de su sucursal y llevar y entregar las asignadas a él (una a la vez). |
| `stock:manage` | Ajustar el inventario de los productos de sus sucursales. |
| `catalog:manage` | Crear y editar productos, paquetes y descuentos de sus sucursales (categorías: además `scope:all_stores`). |
| `reports:view` | Reportes de ventas y demanda de sus sucursales. |
| `stores:manage` | Crear y editar sucursales. |
| `users:manage` | Ver usuarios, asignar roles y sucursales. |
| `audit:view` | Consultar la bitácora. |
| `scope:all_stores` | Actuar sobre todas las sucursales sin asignación. |

**Rutas** (`ROUTE_CATALOG`). Cada ruta se enlaza con `CAN_ACCESS` solo con el rol más bajo autorizado; los superiores entran por herencia:

| Ruta | Rol más bajo (`CAN_ACCESS`) | Entran también |
|---|---|---|
| `/catalogo`, `/carrito`, `/mis-pedidos`, `/mis-listas` | `CUSTOMER` | todos |
| `/sucursal/pedidos`, `/sucursal/inventario` | `STAFF` | `MANAGER`, `ADMIN` |
| `/admin/catalogo`, `/admin/reportes` | `MANAGER` | `ADMIN` |
| `/admin/sucursales`, `/admin/usuarios`, `/admin/auditoria` | `ADMIN` | — |
| `/reparto/entregas` | `DELIVERY` y `ADMIN` | — (`ADMIN` no hereda de `DELIVERY`, por eso lleva su propia arista) |

Son las rutas del menú. Las demás rutas del dashboard no se registran a propósito: `/` (escaparate) y `/login` son públicas y `/app` (armazón del panel) solo exige sesión. Una ruta sin registrar da `false` en `canAccessRoute`. La comparación es exacta: el cliente consulta la ruta base (`/sucursal/pedidos`, no `/sucursal/pedidos/<id>` ni con `/` final). Una prueba unitaria comprueba que toda ruta del menú está registrada, que quien ve un elemento puede entrar a su ruta y nadie más, y que ningún rol de una ruta hereda de otro rol de la misma ruta.

**Menú** (`MENU_CATALOG`): 4 raíces (Tienda, Sucursal, Reparto, Administración) y 12 hijos, 16 nodos. Un rol ve un nodo si lo tiene él o un rol que hereda. Resultado por rol: CUSTOMER ve Tienda (5 nodos); STAFF, Tienda y Sucursal (8); MANAGER, además Administración con Productos y paquetes y Reportes (11); ADMIN, todo (16); DELIVERY, Tienda y Reparto.

**`bootstrapRbac`** (`infrastructure/rbac-graph.js`) corre al conectar Neo4j (arranque y reconexión) y es idempotente: borra las restricciones con nombres anteriores (`role_name`, `user_id`, `route_path`, `menu_id`, `permission_name`, `store_id`) antes de crear las nuevas (Neo4j no crea una equivalente con otro nombre), borra los nodos `(:MenuItem)` (catálogo de la versión anterior) y reescribe roles, herencia, permisos, rutas y menú (borra las aristas anteriores y los nodos que ya no están en el catálogo). Registra `🌿 Catálogo RBAC listo en Neo4j: 5 roles, 9 permisos, 12 rutas, 16 elementos de menú, N sucursal(es).` Una API anterior a la migración `MenuItem` → `MenuNode` que comparta el mismo Neo4j devuelve el menú vacío hasta que se reinicia con el código nuevo.

**`scripts/init-rbac.cql`** es el mismo catálogo como script Cypher independiente e idempotente, **generado** desde los mismos catálogos y restricciones (`npm run rbac:script`; `npm run rbac:check` falla si está desactualizado y va dentro de `npm test`). Orden: restricciones (antes borra las viejas), migración de `MenuItem`, roles, `INHERITS`, permisos, rutas y menú. No crea usuarios (trae un ejemplo comentado de `HAS_ROLE`). No es atómico de punta a punta: las secciones 1 y 2 (esquema) van cada una en su transacción; el catálogo (secciones 3 a 7) va en una sola, entre `:begin` y `:commit`. Conviene aplicarlo con la API detenida. Sus comentarios no llevan `;` ni comillas (el generador lo impide). Aplicarlo con el Compose arriba:

```bash
docker exec -i pickaroo-neo4j cypher-shell -u neo4j -p <password-de-NEO4J_AUTH> < scripts/init-rbac.cql
```

Una prueba de integración lo aplica dos veces y comprueba que el catálogo queda idéntico al de `bootstrapRbac`; otra parte del estado anterior (restricciones viejas y nodos `MenuItem`) y comprueba que `bootstrapRbac` lo migra.

**Consultas de lectura** (`infrastructure/rbac.service.js`, `rbacService`), en sesión de lectura y fallando cerrado (`SERVICE_UNAVAILABLE`, `RBAC`):

```cypher
// validarAccesoRuta(userId, path)
MATCH (u:User {id: $userId})-[:HAS_ROLE]->(r:Role)
MATCH (r)-[:INHERITS*0..]->(effectiveRole:Role)-[:CAN_ACCESS]->(rt:Route {path: $path})
RETURN count(rt) > 0 AS autorizado
```

```cypher
// Lo que ve un rol (ejemplo para Neo4j Browser; obtenerMenuUsuario arma el árbol con los hijos)
MATCH (:Role {name: 'STAFF'})-[:INHERITS*0..]->(:Role)-[:CAN_VIEW_MENU]->(m:MenuNode)
OPTIONAL MATCH (m)-[:NAVIGATES_TO]->(rt:Route)
RETURN DISTINCT m.id, m.title, m.order, rt.path ORDER BY m.order
```

`getAccess(userId)` (en `rbac-graph.js`) devuelve el rol directo, los permisos efectivos y las sucursales; es lo que se guarda en la sesión.

### 4.4 RabbitMQ

- **Cola durable `eventos-seguridad`** (`RABBITMQ_QUEUE` la cambia; debe ser el mismo valor en productor y worker: `services/mongoAPI/src/infrastructure/rabbitmq.js` y `services/auditAPI/src/queue.js`; `scripts/queue-name.test.js` lo comprueba). Mensajes `persistent`, `contentType: application/json`. Panel: `http://localhost:15672/` (`guest` / `guest`).
- **Sobre** (`buildEventMessage` en `events.js`):

  ```javascript
  {
    eventId: "uuid",            // lo genera el productor: idempotencia en ScyllaDB
    type: "PRODUCT_UPDATED",
    category: "CATALOG",        // SECURITY | ADMIN | CATALOG | ORDER
    actorId: "<userId>" | "ANONYMOUS",
    actorRole: "MANAGER",
    targetType: "Product", targetId: "<productId>",
    success: true,
    reason: "Precio $289 → $299",
    ip: "…", userAgent: "…",    // reenviados por el gateway
    metadata: { changes: { price: { from: 289, to: 299 } } },
    occurredAt: "2026-11-12T18:00:00.000Z"
  }
  ```

- **Eventos** (todos usan la misma cola):

  | Categoría | Eventos |
  |---|---|
  | `SECURITY` | `LOGIN_SUCCESS`, `LOGIN_FAILED` (motivo real), `LOGOUT`, `TOKEN_INVALID`, `TOKEN_EXPIRED`, `SESSION_REVOKED`, `ACCESS_DENIED` (operación y código), `RBAC_UNAVAILABLE`, `TOKEN_REFRESHED` (`familyId`, `jti` nuevo; `grace: true` en la ventana de gracia), `REFRESH_FAILED` (motivo real), `REFRESH_REUSED` (`familyId`), `SESSIONS_REVOKED` (`logoutAllDevices`) |
  | `ADMIN` | `USER_REGISTERED`, `ROLE_CHANGED`, `STORE_ASSIGNMENT_CHANGED`, `SESSIONS_REVOKED` (tras un cambio de rol o de sucursales), `STORE_CREATED`, `STORE_UPDATED` |
  | `CATALOG` | `CATEGORY_CREATED`, `PRODUCT_CREATED`, `PRODUCT_UPDATED` (cambios `{ from, to }`), `PRODUCT_ACTIVE_CHANGED`, `STOCK_SET`, `DISCOUNT_ADDED`, `DISCOUNT_REMOVED`, `PACKAGE_CREATED`, `PACKAGE_UPDATED`, `PACKAGE_ACTIVE_CHANGED` |
  | `ORDER` | `ORDER_CREATED`, `ORDER_STATUS_CHANGED` (`from → to`), `ORDER_REJECTED` (`PRICE_CHANGED`, `QUOTE_*`, `CART_*`, `MIXED_STORES`, `STORE_MISMATCH`, stock insuficiente…), `DELIVERY_ACCEPTED` y `DELIVERY_RELEASED` (objetivo la orden; `metadata.driverId`) |

  Los eventos `CATALOG` de productos, paquetes, descuentos y stock, y `ORDER_CREATED`, `ORDER_STATUS_CHANGED`, `DELIVERY_ACCEPTED` y `DELIVERY_RELEASED` llevan `metadata.storeId`. `CATEGORY_CREATED` no (categorías globales) y `ORDER_REJECTED` tampoco (la compra no llegó a tener sucursal).

- **Plugin de Apollo** (`auditPlugin` en `events.js`): el único lugar que registra `ACCESS_DENIED` (errores `UNAUTHENTICATED` o `FORBIDDEN` de cualquier operación, salvo `login`, que ya deja `LOGIN_FAILED`) y `ORDER_REJECTED` (cualquier otro error de `createOrder` o `checkoutCart`, con `newQuoteTotal` si aplica). Excepción: el `UNAUTHENTICATED` de `reportDriverLocation` no se registra (`QUIET_UNAUTHENTICATED`); su `FORBIDDEN` sí.

- **Los cuatro eventos de seguridad del Bloque B** (fábricas en `security-events.js`, que nunca reciben contraseña, hash, JWT ni refresh token):

  | Evento | Quién y cuándo | `actorId` / `actorRole` | `reason` | `metadata` |
  |---|---|---|---|---|
  | `LOGIN_FAILED` | `login` con correo inexistente, contraseña incorrecta o cuenta desactivada | el usuario (o `ANONYMOUS`) | texto fijo: `Correo no registrado`, `Contraseña incorrecta` o `Cuenta desactivada` | `{ email }` (si no trae `@` se guarda `[invalid-email]`: suele ser una contraseña escrita en el campo equivocado) |
  | `LOGIN_SUCCESS` | `login` correcto | el usuario y su rol | `Autenticación correcta` (o `Sesión sin permisos (Neo4j no disponible)`) | `{ jti, familyId, permissions, stores }` (identificadores y conteos) |
  | `USER_REGISTERED` | `createUser` (registro abierto o alta por un administrador) | quien lo hizo | `Registro abierto` o `Alta hecha por un administrador` | `{ email, role }` |
  | `ROLE_CHANGED` | `assignRole` | el administrador; objetivo el usuario | `Rol X → Y` | `{ from, to }` |

  `login` (`auth.js`) emite `LOGIN_FAILED` y `LOGIN_SUCCESS`; `createUser` (`index.js`), `USER_REGISTERED`; `assignRole` (`auth.js`), `ROLE_CHANGED`. Los dos últimos con `category: "ADMIN"`.

- **Sin secretos en los eventos (CWE-532), tres capas:**
  1. Las fábricas no reciben esos datos; el `reason` de `LOGIN_FAILED` es fijo.
  2. `buildEventMessage` trunca cada texto a 512 caracteres (`ip` y `userAgent` a 256) y pasa `metadata` por `scrubMetadata`: borra, a cualquier profundidad (máx. 8), las claves que coinciden con `/pass(word)?|token|secret|hash|authorization|jwt|refresh/i` (salvo `jti`, `familyId` y `refreshFamilies`) y tacha con `[REDACTED]` los valores con forma de JWT, de hash `scrypt$…` o de refresh token (también en `reason`). El login rechaza con `INVALID_CREDENTIALS`, sin consultar la base, un correo de más de 320 caracteres.
  3. El worker no imprime `metadata`, `reason` ni `userAgent`.

- **Fail-safe y reconexión del productor** (`rabbitmq.js`, `createPublisher`): `initEvents()` no bloquea ni lanza (el `connect` tiene un tope de 5 s). Con el broker caído, `publish` descarta el evento y deja **un solo** aviso por caída (`⚠️  RabbitMQ no disponible…`). Reconecta con espera exponencial 1 s, 2 s, 4 s… hasta 30 s; al reconectar registra `🔁 RabbitMQ reconectado. Cola "…" lista.`, vuelve a 1 s y rearma el aviso. El motivo de un reintento fallido se repite como mucho una vez por minuto. Si el canal se llena (`sendToQueue` devuelve `false`) o el broker bloquea la conexión (`blocked`), los eventos se omiten con un solo aviso hasta `drain` / `unblocked`. No hay buffer: los eventos de la ventana de caída se pierden (es telemetría, no una cola de negocio).

### 4.5 ScyllaDB

Keyspace `auditoria` por omisión (`SCYLLA_KEYSPACE` / `SCYLLADB_KEYSPACE`). Lo crea auditAPI si `SCYLLADB_CREATE_KEYSPACE` no es `false`: con TLS o credenciales (clúster alojado) `NetworkTopologyStrategy` en el centro de datos local con `min(3, nodos)` réplicas; en local `SimpleStrategy` con 1; `SCYLLADB_REPLICATION_CLASS` y `SCYLLADB_REPLICATION_FACTOR` lo fijan. El centro de datos se detecta con `system.local` y `system.peers` del mismo nodo (cliente de arranque con `RoundRobinPolicy`) si no se define `SCYLLADB_DATACENTER`.

Diseño por consulta: cada evento se escribe (batch con log) en las tablas que le corresponden, ordenadas de lo más reciente a lo más antiguo.

| Tabla | Clave primaria | Responde | Consulta GraphQL |
|---|---|---|---|
| `events_by_day` | `((category, day), occurred_at, event_id)`, `occurred_at DESC` | "eventos de seguridad de hoy" | `auditEvents(category, day, type, limit)`, `auditSummary(day)` |
| `events_by_actor` | `((actor_id), occurred_at, event_id)` | "qué hizo este usuario" (no se escribe para `ANONYMOUS`) | `auditByActor(actorId, limit)` |
| `events_by_target` | `((target_type, target_id), occurred_at, event_id)` | "historia de la orden X", "historial de precios del producto Y" (solo si hay objetivo) | `auditByTarget(targetType, targetId, limit)` |
| `logs_eventos` | `((fecha_dia, tipo_evento), timestamp, evento_id)`, `timestamp DESC, evento_id DESC` | "eventos de un tipo en un día" (la vista directa para `cqlsh`) | ninguna |

- `day` / `fecha_dia` es la fecha **UTC** del evento (`YYYY-MM-DD`).
- `auditEvents` filtra por `type` en memoria (la partición es categoría + día): con `type` lee hasta 5000 filas. `auditSummary` lee hasta 100 000 filas por categoría. `limit` va de 1 a 500 (50 por omisión). Un día mal formado da `INVALID_DAY_FORMAT`.
- `AuditEvent.actor` es la entidad `User` federada (solo para ids de 24 caracteres hexadecimales; `ANONYMOUS` da `null`).

**`logs_eventos`, diseño Query-First.** La pregunta que manda es "¿qué eventos de tipo X hubo el día Y?":

- Partición compuesta `((fecha_dia, tipo_evento))`: la respuesta vive en una sola partición, se lee de un nodo y sin `ALLOW FILTERING`; una partición guarda un tipo en un día (acotada) y un pico de un tipo no satura las particiones de otros.
- Clustering `(timestamp, evento_id)`: `timestamp` ordena por hora; `evento_id` (`timeuuid`) desempata eventos del mismo instante.
- `CLUSTERING ORDER BY (timestamp DESC, evento_id DESC)`: lo más reciente primero, sin ordenar en memoria.
- Escritura idempotente: `evento_id` es un `timeuuid` determinista (`eventTimeUuid`): la hora es la de `occurredAt` y el resto sale del sha1 del `eventId`. Un mensaje reentregado reescribe la misma fila.

**Cómo escribe el worker** (`worker-auditoria.js` y `saveEvent` en `scylla.js`):

1. Consume solo cuando ScyllaDB está listo; mientras tanto los eventos esperan en la cola durable.
2. `prefetch(50)` (`RABBITMQ_PREFETCH`, enteros decimales de 1 a 65535; otro valor usa 50 y avisa): contrapresión.
3. `normalize` acepta el sobre actual y el formato anterior (`{ event, payload }`); si falta `eventId`, genera un uuid determinista del contenido.
4. `saveEvent` escribe con `client.batch(queries, { prepare: true, logged: true })`: sentencias preparadas y batch con log (todas las tablas o ninguna).
5. `ack` manual solo después de que el batch terminó bien; luego imprime una línea por evento (campos sin caracteres de control, marcas bidireccionales ni de ancho cero, tope de 80 caracteres):

   ```
   📥 [SECURITY] LOGIN_FAILED actor=ANONYMOUS role=- success=false ip=::1 at=2026-11-17T18:00:00.000Z → ScyllaDB
   ```

6. Si la escritura falla: `nack` con reencolado tras 5 s. Un evento que falla 5 veces seguidas (mismo `eventId`) se descarta con `nack` sin reencolar y una línea de error (mensaje venenoso). Un mensaje que no es JSON o no trae tipo se confirma y se descarta con aviso.
7. Si el canal o la conexión se cierran, un único bucle de reintento reconecta cada 5 s.

Consultas para revisar `logs_eventos` (ScyllaDB arriba y algún evento guardado):

```bash
# Los últimos eventos guardados
docker exec -it pickaroo-scylladb cqlsh -e "SELECT * FROM auditoria.logs_eventos LIMIT 20;"

# Los LOGIN_FAILED de un día, del más reciente al más antiguo (la fecha es UTC; toDate(now()) es hoy en UTC)
docker exec -it pickaroo-scylladb cqlsh -e "SELECT * FROM auditoria.logs_eventos WHERE fecha_dia = '2026-11-18' AND tipo_evento = 'LOGIN_FAILED';"

# La definición (clave de partición, clustering y orden físico)
docker exec -it pickaroo-scylladb cqlsh -e "DESCRIBE TABLE auditoria.logs_eventos;"
```

---

## 5. Flujos principales

### 5.1 Sesión: login, refresh y logout

![Inicio de sesión con MongoDB, Neo4j y Redis](docs/diagramas/uml-login.png)

**`login(input: { email, password })`** (público):

1. Sin Redis listo: `SERVICE_UNAVAILABLE` (`SESSIONS`). Un correo de más de 320 caracteres: `INVALID_CREDENTIALS` sin buscarlo.
2. Verifica la contraseña (scrypt `scrypt$sal$hash`, comparación en tiempo constante). Correo inexistente, contraseña incorrecta y cuenta desactivada dan el mismo `INVALID_CREDENTIALS` ("Credenciales inválidas."); el motivo real queda en `LOGIN_FAILED`.
3. Lee de Neo4j rol, permisos efectivos y sucursales (`resolveAccess`; crea el nodo si falta; corrige el espejo `users.role`). Sin Neo4j: permisos vacíos, `degraded: true` y `RBAC_UNAVAILABLE`.
4. Firma un JWT HS256 con `sub`, `name`, `email`, `role` y un `jti` único (vida `JWT_TTL_SECONDS`), y en una transacción de Redis guarda `session:<jti>`, el índice `user:<id>:sessions` y un refresh token nuevo (familia nueva).
5. Responde `AuthPayload` con `token`, `expiresIn`, `refreshToken`, `refreshExpiresIn`, `user`, `access { role permissions stores }` y `menu` (vacío si el acceso es `degraded`). Emite `LOGIN_SUCCESS`.

**`logout(refreshToken?)`** (requiere sesión) borra `session:<jti>`: el token deja de servir al instante. Con `refreshToken` del mismo usuario revoca además su familia completa (token y sesiones): es "Olvidar este dispositivo". Sirve el token vigente o uno ya canjeado de la familia (se encuentra por la marca de usado). Un token ajeno o desconocido se ignora. Sin argumento solo cierra la sesión actual y deja vivo el refresh token (la app lo conserva para entrar con la huella). **`logoutAllDevices`** revoca todas las familias y sesiones del usuario y registra `SESSIONS_REVOKED` (`SECURITY`).

**Refresh tokens.** El token de acceso dura una hora; el refresh token, 30 días (`REFRESH_TTL_SECONDS`). Es la credencial que la app Android guarda cifrada detrás de la huella y que "Olvidar este dispositivo" revoca.

- **Opaco y de un solo uso.** 256 bits en base64url (43 caracteres), no un JWT. Redis guarda solo su SHA-256; nunca se registra en consola, bitácora ni caché.
- **Familia** = un login en un dispositivo y la cadena de tokens rotados a partir de él.
- **Rotación.** `refreshToken(token)` es pública (sin `Authorization`). Con un token vigente lo consume, entrega otro de la misma familia con 30 días completos y abre una sesión nueva igual que `login` (rol, permisos, sucursales y menú releídos de Neo4j). El token de acceso anterior sigue sirviendo hasta que vence o se cierra su sesión. Se registra `TOKEN_REFRESHED`.
- **Ventana de gracia** (`REFRESH_REUSE_GRACE_SECONDS`, 10 s; 0 la desactiva). Si la respuesta de un canje se pierde o dos partes de la app canjean a la vez, presentar el token recién canjeado durante la ventana devuelve **el mismo resultado** que el canje ganador (mismo refresh token sucesor, mismo token de acceso, misma sesión). Se registra `TOKEN_REFRESHED` con `metadata.grace: true`. Solo aplica mientras el sucesor siga vigente.
  - *Cómo se reentrega sin guardar el sucesor:* el sucesor es `HMAC-SHA256(clave = token canjeado, nonce)` con un nonce aleatorio de 256 bits. El script Lua que rota escribe `refresh:grace:<hash del canjeado>` con `userId`, `familyId`, `jti`, `iat` y el nonce (TTL = la ventana). En el reintento se recalcula el sucesor, se comprueba que siga vigente y se vuelve a firmar el JWT con el mismo `jti` e `iat` (HS256 es determinista). Se descartó guardar el sucesor en claro: quien leyera Redis (RedisInsight, un volcado RDB) se llevaría un token vigente.
  - *Compromiso:* quien tenga el token canjeado obtiene el sucesor durante la ventana (el servidor no distingue al dueño de un ladrón tan rápido). Fuera de ella el nonce ya no existe. Si el nombre o el correo cambian dentro de la ventana, el JWT reentregado lleva los datos nuevos. `expiresIn` y `refreshExpiresIn` repiten los del ganador.
- **Detección de reutilización.** Al rotar, el hash consumido queda en `refresh:spent:<hash>`. Si alguien presenta un token ya usado fuera de la ventana y su familia sigue viva, se revoca **toda la familia** (token vigente y todas sus sesiones), se responde `REFRESH_TOKEN_REUSED` y se registra `REFRESH_REUSED`. Si la familia ya no existe (logout, `logoutAllDevices`, cambio de acceso, reutilización anterior), la respuesta es `INVALID_REFRESH_TOKEN` con `REFRESH_FAILED`, sin alerta.
- **Atomicidad.** Comprobar y rotar es un script Lua (`refresh-store.js`): de dos canjes simultáneos exactamente uno consume; el otro ve la marca de usado y, dentro de la ventana, recibe el mismo resultado. Token nuevo, sesión nueva y registro de gracia se escriben en el mismo script, así una revocación posterior siempre los alcanza. El script también quita hasta 10 `jti` de sesiones vencidas de `refresh-family:<id>:sessions` (y de `user:<id>:sessions`) por canje. `GETDEL` no bastaba (la marca de usado iría en otro paso) y `WATCH/MULTI` exige conexión aislada y reintentos. La revocación también es Lua.
- **Servicios caídos:** sin Redis (o si falla a mitad), `SERVICE_UNAVAILABLE` (`SESSIONS`). Sin Neo4j el canje se rechaza **antes de rotar** con `SERVICE_UNAVAILABLE` (`RBAC`) y `RBAC_UNAVAILABLE`: el token sigue sin gastar.
- **Cambios de acceso:** `assignRole`, `assignUserToStore` y `removeUserFromStore` revocan sesiones y todas las familias del usuario (ver [5.2](#52-autorización-y-alcance-por-sucursal)).

Qué devuelve `refreshToken`:

| Caso | Respuesta |
|---|---|
| Token vigente | `AuthPayload` nuevo (otro refresh token y otra sesión) |
| Reintento con el token recién canjeado, dentro de la ventana y con el sucesor sin canjear | El mismo `AuthPayload` del canje anterior |
| Token ya canjeado, fuera de la ventana (o con el sucesor ya canjeado), de una familia viva | `REFRESH_TOKEN_REUSED` (se revoca la familia) |
| Token ya canjeado de una familia revocada | `INVALID_REFRESH_TOKEN` |
| Token desconocido, mal formado, vencido o revocado; cuenta desactivada o inexistente | `INVALID_REFRESH_TOKEN` |
| Redis no disponible o falla a mitad | `SERVICE_UNAVAILABLE`, `service: SESSIONS` (el token no se gasta, salvo que la rotación ya se hizo: el reintento cae en la ventana) |
| Neo4j no disponible | `SERVICE_UNAVAILABLE`, `service: RBAC` (el token no se gasta) |

**Reglas para los clientes (Android y dashboard):**

1. Guardar el refresh token de forma segura (Android: Android Keystore, detrás de la huella si el usuario activó el inicio biométrico) y reemplazarlo después de **cada** canje.
2. Ante `UNAUTHENTICATED`, canjear una vez, guardar el par nuevo y reintentar la operación **una sola vez**.
3. Si el canje no recibe respuesta (tiempo agotado, red caída), reintentarlo **con el mismo token** cuanto antes: dentro de la ventana el servidor devuelve lo mismo.
4. Con `SERVICE_UNAVAILABLE` (`SESSIONS` o `RBAC`): **conservar el token** y reintentar con espera creciente (*backoff*). No borrar nada ni mandar al login.
5. Con `INVALID_REFRESH_TOKEN` o `REFRESH_TOKEN_REUSED`: **borrar los tokens** e ir al login con contraseña. Lo mismo si el reintento vuelve a dar `UNAUTHENTICATED`. Con `REFRESH_TOKEN_REUSED` la app puede avisar que se cerró la sesión del dispositivo por seguridad.
6. Compartir un solo canje entre las peticiones que reciban `UNAUTHENTICATED` a la vez: la ventana tolera un canje doble, no encadenar canjes.

### 5.2 Autorización y alcance por sucursal

- **Alcance por sucursal:** el personal (`STAFF`, `DELIVERY`, `MANAGER`) solo ve y mueve órdenes de sus sucursales (`WORKS_AT`); el repartidor, además, solo las disponibles para aceptar y las asignadas a él. `scope:all_stores` (ADMIN) ve todas. Lo mismo para catálogo e inventario: `catalog:manage` y `stock:manage` solo aplican a artículos de una sucursal del alcance, y los reportes solo cubren esas sucursales. Fuera del alcance: `FORBIDDEN` con `reason: STORE_NOT_ASSIGNED` y `storeId` (regla `storeItemDenial`; reportes `reportStoreScope`).
- **Categorías globales:** crearlas exige `catalog:manage` **y** `scope:all_stores` (`categoryDenial`). Un MANAGER recibe `FORBIDDEN`, `PERMISSION_REQUIRED`, `permission: scope:all_stores`.
- **Dueño del recurso:** `requireSelfOrPermission` deja pasar al dueño o a quien tenga `users:manage`; si no, `NOT_RESOURCE_OWNER`.
- **Cambios de acceso inmediatos:** `assignRole`, `assignUserToStore` y `removeUserFromStore` revocan todas las sesiones (`user:<id>:sessions`) y todos los refresh tokens (`user:<id>:refresh-families`) del usuario; al volver a entrar recibe los permisos nuevos. Si Redis no está listo, responden `SERVICE_UNAVAILABLE` (`SESSIONS`) **antes** de cambiar nada en Neo4j o MongoDB. Si Redis falla después de aplicar el cambio, la respuesta también es `SERVICE_UNAVAILABLE` (`SESSIONS`), pero el cambio queda hecho y registrado (`ROLE_CHANGED` o `STORE_ASSIGNMENT_CHANGED` se emiten antes de revocar): las sesiones abiertas conservan los permisos anteriores hasta vencer (una hora) y sus refresh tokens siguen vivos, pero el siguiente canje relee Neo4j y no revive los permisos anteriores. Para terminar la revocación se repite la operación cuando Redis vuelva (`assignRole` y `assignUserToStore` se pueden repetir; `removeUserFromStore` respondería `USER_NOT_ASSIGNED_TO_STORE`, así que se usa `assignRole` con el mismo rol). Un usuario no puede cambiar su propio rol (`CANNOT_CHANGE_OWN_ROLE`).
- Si se edita el grafo a mano (sin `assignRole`), el cambio aplica en el siguiente login, no en las sesiones abiertas.

La matriz de operaciones y permisos está en [6.3](#63-permisos-por-operación) y las reglas de órdenes en [5.6](#56-estados-de-la-orden-e-historial).

![Menú dinámico y ajuste de inventario según permisos y sucursal](docs/diagramas/uml-operaciones.png)

### 5.3 Menú dinámico y `canAccessRoute`

- `myMenu` (y `login.menu`, y el canje de refresh) devuelve `obtenerMenuUsuario`: las raíces del menú que ve el rol o un rol heredado, con sus hijos visibles, ordenados por `order`, y la ruta (`path`) de cada uno.

  ```graphql
  query { myMenu { id title order path children { id title order path } } }
  ```

- `canAccessRoute(path: String!): Boolean!` (requiere sesión; sin sesión `UNAUTHENTICATED`) ejecuta `validarAccesoRuta` con el usuario de la sesión. Consulta el grafo en cada llamada, así que refleja un cambio de rol de inmediato. Sin Neo4j responde `SERVICE_UNAVAILABLE` (`RBAC`): nunca `true` sin el grafo.

  ```graphql
  query { canAccessRoute(path: "/sucursal/pedidos") }
  # STAFF: true; CUSTOMER: false; ruta sin registrar: false
  ```

- `myAccess` devuelve lo que la sesión actual puede hacer (calculado en el login). `roles`, `userAccess`, `assignRole`, `assignUserToStore` y `removeUserFromStore` (`users:manage`) administran el grafo.
- El dashboard decide por `access.permissions`, nunca por el nombre del rol, y usa `login.menu` para su barra lateral.

### 5.4 Catálogo: productos, paquetes, descuentos e imágenes

**Producto:** unidad vendible **de una sucursal**, con precio, unidad (`UNIDAD`, `KG`, `LITRO`) y stock. `createProduct` exige `storeId` (de una sucursal del alcance; si no existe, `NOT_FOUND`), comprueba la categoría y valida con `assertProductPersistable` (nombre de al menos 2 caracteres, precio positivo, stock entero no negativo). `updateProduct` no cambia la sucursal.

**Catálogo por sucursal** (`listingFilter`, `storeFilterOf`, `visibleItem` en `index.js`):

- `products(storeId, categoryId, search, activeOnly, limit, offset)` y `packages(storeId, activeOnly)`: con `storeId`, esa sucursal; sin él, todas las sucursales activas (búsqueda del marketplace). `search` usa el índice de texto. `limit` tope 100 (sin validación de límites inferiores); otros listados no están paginados.
- `Store.products`, `Store.packages` y `Store.categories` (categorías con al menos un producto activo en la sucursal) exponen el catálogo desde la sucursal.
- **Sucursales inactivas y `activeOnly`:** los artículos de una sucursal desactivada nunca se listan al público (tampoco en `Category.products`). Quien administra su catálogo o inventario (`catalog:manage` o `stock:manage` en ella) o tiene `scope:all_stores` sí los ve con `storeId` o desde `Store`. Por id es igual: `product(id)`, `package(id)`, `Product.packages` y los artículos de las listas guardadas dan `null` si la sucursal está inactiva y quien consulta no la administra. Dentro de una orden ya hecha (`OrderItem.product`, `OrderItem.package` y su contenido) el artículo se sigue mostrando, para no romper el historial.
- `activeOnly: false` (artículos desactivados) solo se respeta en las sucursales que quien consulta administra, o en todas con `scope:all_stores`; para los demás se trata como `true`, en silencio. Sin `storeId`, quien administra algunas sucursales ve desactivados solo de esas.
- `addToCart` y `setCartItemQuantity` rechazan de inmediato un artículo de una sucursal inactiva con `STORE_INACTIVE`.

**Paquete** (colección `packages`, de una sucursal): se crea con `createPackage` (sucursal, nombre, precio y contenido), se edita con `updatePackage` (sin cambiar la sucursal) y se activa o desactiva con `setPackageActive`.

```javascript
items: [
  { productId: "ID_ARRACHERA", quantity: 2 },
  { productId: "ID_CARBON", quantity: 1 }
]
```

- Entre 2 y 40 productos distintos con cantidades enteras positivas (`PACKAGE_SIZE_OUT_OF_RANGE`, `DUPLICATE_PACKAGE_PRODUCT`, `INVALID_PACKAGE_ITEM`, `PACKAGE_PRODUCT_NOT_FOUND`). Solo referencia `products`: no puede contener otro paquete.
- Todos sus productos son de su sucursal; si no, `PACKAGE_STORE_MISMATCH` con los `productIds` ajenos (también en `updatePackage` y, por datos inconsistentes, al cotizar o comprar: nunca se descuenta stock de otra sucursal).
- **Precio fijo** definido por el administrador. `alaCarteTotal` y `savings` lo comparan contra el precio efectivo actual de su contenido; `savings` puede ser negativo. No tiene descuentos propios.
- **Sin stock propio:** `availableStock` es cuántos paquetes completos alcanzan con el stock de sus productos (2 kg de arrachera por paquete y 50 kg en stock dan 25). Si un producto del contenido está desactivado, el paquete no está disponible (`ITEM_UNAVAILABLE` con `componentId` y `componentName`).

**Descuentos** (subdocumentos de `products.discounts`, con id propio):

| Campo | Significado |
|---|---|
| `percent` | 0.01 a 100 (`10` = 10%). |
| `label` | Descripción opcional. Escribir `2x1` no implementa un dos por uno. |
| `startsAt` | Inicio opcional; `null` sin restricción. |
| `endsAt` | Fin opcional; `null` sin vencimiento. Debe ser posterior a `startsAt`. |

Un descuento está vigente dentro de su ventana (`isCurrent`; extremos inclusivos). Con varios vigentes se usa el **mayor** porcentaje (`bestDiscountPercent`), no se acumulan. `activeDiscountPercent` y `effectivePrice` muestran el elegido y el precio resultante. Se quita con `removeProductDiscount` o se registra con `endsAt`. 100% es válido (importe cero).

**Imágenes:** `imageUrl` en productos y paquetes guarda una URL externa (p. ej. Cloudinary). La API no sube archivos. Mongoose limita a 500 caracteres y quita espacios; no valida que sea HTTPS ni que exista.

### 5.5 Carrito, cotización y orden

**Carrito (Redis):**

- **No guarda precios**, solo ids y cantidades. Cada lectura (`cart`) lo contrasta con el catálogo actual (`reconcileCart`): un cambio de precio se ve al instante y lo que ya no se puede comprar aparece en `unavailable` con su motivo (`DELETED`, `INACTIVE`, `OUT_OF_STOCK`, `INSUFFICIENT_STOCK`, `OTHER_STORE`) en lugar de cobrarse.
- **Una sola sucursal**, la de sus partidas (`Cart.store`, `null` si está vacío). `addToCart` (y `setCartItemQuantity` con una partida nueva) rechaza un artículo de otra sucursal con `CART_STORE_MISMATCH` (`cartStoreId`, `itemStoreId`); el cliente ofrece "vaciar el carrito y agregar" (`clearCart` y de nuevo `addToCart`). El argumento `storeId` de `cart` es solo una pista (si no coincide, `STORE_MISMATCH`). Un carrito que ya mezclaba sucursales (anterior al marketplace) se queda con la de la pista o, sin pista, con la de más partidas; las demás salen como `OTHER_STORE`. La comprobación al agregar no es atómica entre dos peticiones simultáneas; si se colara una mezcla, la lectura la reporta como `OTHER_STORE`.
- `cart` devuelve también una cotización (`quote`, con `quoteId`) de lo disponible, o `quoteError` (texto en español, no un código) si no se puede cotizar.

**Cotizar sin guardar (`quoteOrder`)** (público): recibe modalidad, partidas (`productId` **o** `packageId`) y una sucursal opcional (pista). Obtiene la sucursal de los artículos (`MIXED_STORES` si hay varias; `STORE_MISMATCH` si la pista no coincide; `ITEM_WITHOUT_STORE` si un artículo no tiene sucursal), comprueba disponibilidad y calcula sin crear pedido ni descontar stock. Fórmulas (`priceOrder`):

```text
precio unitario efectivo = redondear(precio base × (1 − porcentaje / 100))
importe de partida       = redondear(precio unitario efectivo × cantidad)
descuento de partida     = precio base × cantidad − importe de partida
subtotal                 = suma de precios base × cantidades
total                    = subtotal − descuentos + envío
```

Un paquete se cobra a su precio fijo, sin porcentaje. La disponibilidad se valida **consolidada por producto** (`stockDemand`): si el carrito lleva 1 paquete con 2 kg de arrachera y además 49 kg sueltos, se exigen 51 kg. La cotización no reserva existencias.

**Política de entrega** (`deliveryFee`):

- `PICKUP`: envío cero.
- `DELIVERY`: `deliveryFee` de la sucursal de los artículos; cero si el subtotal después de descuentos alcanza su `freeDeliveryThreshold`.
- Sucursal inactiva: `STORE_INACTIVE`.
- Dirección de una orden DELIVERY, en este orden: la ubicación enviada, el `addressId` del usuario, su dirección predeterminada o la primera. Se exige al crear la orden (`DELIVERY_ADDRESS_REQUIRED`), no al cotizar.

**Cotización ≠ precio congelado.** `quoteOrder` y `cart` devuelven `quoteId` (Redis, 15 min, un solo uso). Si se manda en `createOrder` o `checkoutCart`, la compra se recalcula contra MongoDB y se compara (`assertQuoteStillValid`):

- precios, descuentos, envío o total distintos → `PRICE_CHANGED`;
- otros productos, cantidades, sucursal o modo → `QUOTE_MISMATCH`;
- vencida o ya usada → `QUOTE_EXPIRED`.

En los tres casos el error trae `extensions.newQuote` (con su propio `quoteId`) para confirmar el total nuevo sin otra consulta. Sin `quoteId` la orden se cobra al precio actual.

**Crear la orden** (`placeOrder`, compartido por `createOrder` y `checkoutCart`):

1. Con `idempotencyKey`, si ya existe una orden del usuario con esa clave, la devuelve **sin comparar el contenido** (una compra nueva debe usar otra clave).
2. Verifica que el usuario exista y esté activo (`USER_INACTIVE`).
3. Carga las partidas de MongoDB (nunca del caché), obtiene la sucursal (`purchaseStore`), resuelve la dirección y calcula (`priceOrder`); si trae `quoteId`, compara.
4. **Aparta el stock** (`takeStock`): un `updateOne` por producto condicionado a `stock >= cantidad`. Si uno no alcanza, devuelve lo ya descontado e `INSUFFICIENT_STOCK` (`productId`, `name`, `requested`, `available`). Evita la sobreventa entre compras concurrentes, pero no es una transacción multidocumento.
5. Crea la orden con estado `PENDING` y la entrada inicial de `statusHistory` (autor: el cliente, o quien la creó a su nombre). Si falla, devuelve el stock.
6. Borra la cotización usada, agrega el id a los pedidos recientes y emite `ORDER_CREATED`.

`checkoutCart` compra el carrito del usuario autenticado: si hay partidas no disponibles, `CART_HAS_UNAVAILABLE_ITEMS` (con `extensions.unavailable`); el carrito se vacía solo cuando la orden se creó. La orden es un recibo inmutable: editar después la dirección del usuario no la modifica.

**Pedidos recientes** (`recentOrders`): Redis guarda solo ids; estado e importes salen de MongoDB. Si la lista no existe se reconstruye desde MongoDB, y una orden nueva entra solo si la lista ya existe (`LPUSHX`), así nunca queda incompleta.

**Inventario:** el stock vive **solo** en `products.stock`. Vender un paquete descuenta cada producto de su contenido multiplicado por la cantidad. Al cancelar se guarda el estado y **luego** se repone el stock consumido, incluido el de los paquetes (no es atómico con el cambio de estado).

### 5.6 Estados de la orden e historial

**Transiciones** (`assertTransition`):

| Estado actual | Estados siguientes |
|---|---|
| `PENDING` | `CONFIRMED`, `CANCELLED` |
| `CONFIRMED` | `PREPARING`, `CANCELLED` |
| `PREPARING` | `READY`, `CANCELLED` |
| `READY` | `IN_DELIVERY` (solo DELIVERY), `DELIVERED` (solo PICKUP), `CANCELLED` |
| `IN_DELIVERY` | `DELIVERED`, `CANCELLED` |
| `DELIVERED` | ninguno |
| `CANCELLED` | ninguno |

`updateOrderStatus` aplica estas transiciones y emite `ORDER_STATUS_CHANGED`; `cancelOrder` delega en ella. Repetir el mismo estado da `ORDER_ALREADY_IN_STATUS`. Desde `READY`, una orden PICKUP se entrega en mostrador (`READY → DELIVERED`; `IN_DELIVERY` da `PICKUP_CANNOT_BE_DELIVERED`) y una DELIVERY sale a reparto (`READY → IN_DELIVERY → DELIVERED`; `READY → DELIVERED` da `INVALID_STATUS_TRANSITION`).

**Reglas de órdenes** (`orderStatusDenial` en `domain/access.js`; `canChangeOrderStatus` es `orderStatusDenial(...) === null`):

| Transición | Permiso | Además |
|---|---|---|
| → `CONFIRMED`, `PREPARING`, `READY` | `orders:prepare` | sucursal asignada |
| `READY` → `DELIVERED` (PICKUP) | `orders:prepare` | sucursal asignada |
| `READY` → `IN_DELIVERY` → `DELIVERED` (DELIVERY) | `orders:deliver` | **ser el repartidor asignado** (`acceptDelivery`), o ADMIN si la orden ya tiene repartidor; una orden PICKUP nunca sale a reparto y una DELIVERY no se salta `IN_DELIVERY` |
| → `CANCELLED` | dueño de la orden, o `orders:prepare` | sucursal asignada; no depende del repartidor |

En una orden DELIVERY, recogerla y entregarla son pasos **del repartidor asignado** (`order.driverId`) mientras siga con `orders:deliver`; no se le exige la sucursal (si lo cambian de sucursal con una entrega en curso, la termina). **Invariante: una orden `IN_DELIVERY` siempre tiene repartidor**: recogerla sin repartidor da `NO_DRIVER_ASSIGNED` a todos, ADMIN incluido (ADMIN la acepta primero). ADMIN (`orders:deliver` + `scope:all_stores`) sí puede recoger o entregar una orden de otro repartidor (sigue en `driver` y queda libre al entregarla), y entregar una `IN_DELIVERY` sin repartidor anterior a esta regla. Otro repartidor o el mostrador de la sucursal reciben `FORBIDDEN` con `NOT_ASSIGNED_DRIVER` (o `NO_DRIVER_ASSIGNED`). Quien no es de la sucursal recibe `ORDER_STATUS_CHANGE_DENIED` sin enterarse de la asignación (o `ORDER_CANCEL_DENIED` al cancelar). `READY → DELIVERED` en una DELIVERY: el repartidor y ADMIN reciben `INVALID_STATUS_TRANSITION`; el mostrador, sin `orders:deliver`, `ORDER_STATUS_CHANGE_DENIED`. La regla de "PICKUP nunca sale a reparto" la aplica `assertTransition` (`PICKUP_CANNOT_BE_DELIVERED`), no `orderStatusDenial`.

**Escritura atómica** (`changeOrderStatus` en `index.js`): valida permiso y transición y aplica un solo `findOneAndUpdate` condicionado a `{ _id, status: previo, driverId: validado }` que hace `$set` del estado y agrega la entrada al historial (actualización con pipeline; conserva las últimas 20 e incrementa `__v`). Si otra petición movió la orden, la aceptó o la liberó en medio, no escribe nada, relee y vuelve a validar contra la orden real: el perdedor recibe `ORDER_ALREADY_IN_STATUS`, `INVALID_STATUS_TRANSITION`, `NOT_ASSIGNED_DRIVER` o `NO_DRIVER_ASSIGNED`, o se aplica si sigue siendo válido (cancelar tras confirmar). Nunca hay una transición sin entrada ni una entrada sin transición, ni una `IN_DELIVERY` sin repartidor. Después (`finishStatusChange`): si salió de `IN_DELIVERY` lanza sin esperar el borrado de la ubicación, si es `CANCELLED` repone el stock, y emite el evento.

**Historial `statusHistory: [{ status, at, byUserId, byRole, inferred }]`**, de la más antigua a la más reciente. Es un modelo de lectura para cliente y personal; la bitácora sigue siendo el registro de seguridad.

- Solo se agrega, una entrada por transición, tope 20 (siete estados y las transiciones no regresan). `createOrder` y `checkoutCart` escriben el `PENDING` inicial (`byRole: CUSTOMER` si lo crea el cliente); cada cambio exitoso, incluida la cancelación, agrega `{ status, at, byUserId, byRole }` del usuario de la sesión.
- GraphQL: `Order.statusHistory: [OrderStatusChange!]!` con `{ status, at, byRole, by, inferred }`. Lo lee quien puede leer la orden (`canViewOrder`).
- **Privacidad de `by`:** es `OrderActor { id, name }`, nunca el `User` completo (ni correo ni direcciones). Solo se resuelve para quien no es el cliente de la orden (`canSeeStatusActor`): personal de la sucursal, su repartidor o ADMIN. Para el cliente es `null` (ve `byRole`), aunque sea ADMIN en su propia orden.
- Las órdenes anteriores al historial se completan con `backfillStatusHistory` (entradas `inferred: true`, sin autor); las nuevas siempre `inferred: false`.

**Qué órdenes ve cada quien** (`canViewOrder` y `ordersFilter`): su cliente, el personal de mostrador de la sucursal, su repartidor asignado (en cualquier estado y aunque lo cambien de sucursal, mientras tenga `orders:deliver`) y ADMIN; los demás repartidores de la sucursal, solo mientras está disponible. En `orders`: el cliente ve las suyas; el mostrador, las de sus sucursales; el repartidor, **las disponibles de sus sucursales más las asignadas a él**; `status` y `storeId` filtran sobre eso. Pedir las de otro usuario sin permiso da `OWN_ORDERS_ONLY`.

### 5.7 Reparto: asignación del repartidor

Flujo: **disponibles → aceptar → recoger → entregar**, con **liberar** mientras siga en `READY`.

1. **Disponibles:** `availableDeliveries(storeId, limit, offset)` lista las órdenes `DELIVERY` en `READY` sin repartidor de las sucursales del alcance (`orders:deliver`; con `storeId`, esa, que debe ser del alcance; ADMIN todas), la más antigua primero.
2. **Aceptar:** `acceptDelivery(orderId)` exige `orders:deliver`, sucursal del alcance y que no sea una orden propia (`OWN_ORDER`). Es **una escritura atómica**: `findOneAndUpdate` condicionado a `{ _id, status: READY, mode: DELIVERY, driverId: null }` que fija `driverId` y `assignedAt`. De dos aceptaciones simultáneas solo una gana; la otra relee y recibe `ORDER_NOT_AVAILABLE` con `reason` (`TAKEN`, `NOT_READY`, `PICKED_UP`, `NOT_DELIVERY`, `CANCELLED`, `DELIVERED`). Si el mismo repartidor la vuelve a aceptar (reintento tras un corte), recibe la orden sin error. El estado no cambia (sigue `READY`) y `statusHistory` no registra nada: la asignación se lee en `Order.driver` y `Order.assignedAt`. Emite `DELIVERY_ACCEPTED`.
3. **Recoger y entregar:** `updateOrderStatus` a `IN_DELIVERY` y luego a `DELIVERED`, solo el repartidor asignado (o ADMIN con repartidor ya asignado). Cada paso deja su entrada con `byRole: DELIVERY`. La escritura condicionada incluye el `driverId` validado: un repartidor que recoge mientras alguien la libera recibe `NO_DRIVER_ASSIGNED` si la liberación llegó primero.
4. **Liberar:** `releaseDelivery(orderId)` la devuelve a disponibles (limpia `driverId` y `assignedAt`) y emite `DELIVERY_RELEASED`. Pueden el repartidor asignado, el mostrador de la sucursal (`orders:prepare`) o ADMIN, solo en `READY` (después, `ORDER_NOT_AVAILABLE` con `PICKED_UP`). Otro repartidor recibe `NOT_ASSIGNED_DRIVER`, o `NO_DRIVER_ASSIGNED` si ya está libre. **No es idempotente para el repartidor:** si repite la llamada y la primera sí liberó, recibe `NO_DRIVER_ASSIGNED` (o `NOT_ASSIGNED_DRIVER` si otro la aceptó en medio); la app debe tratar esos dos códigos, en un reintento, como "liberada". Para mostrador y ADMIN sí lo es (devuelve la orden sin cambios ni evento).

**Una entrega activa por repartidor.** Una orden asignada en `READY` o `IN_DELIVERY` es la entrega activa de su repartidor: aceptar otra da `ALREADY_DELIVERING` con `activeOrderId`. La garantía es el índice único parcial `one_active_delivery_per_driver`: la segunda escritura viola el índice (E11000) y se responde `ALREADY_DELIVERING` (`activeOrderId` solo sería `null` si la entrega activa terminó justo entre el choque y su consulta dos veces seguidas). Al entregar, cancelar o liberar, la orden sale del índice. Si el índice falta, el arranque avisa (`🚨 ÍNDICE AUSENTE`) y `acceptDelivery` conserva una comprobación previa que impide una segunda entrega en serie, pero ante aceptaciones simultáneas solo el índice es atómico: se corrigen los pedidos duplicados y se reinicia mongoAPI.

**Sin repartidor:** si nadie la acepta, ADMIN la acepta él mismo (cuenta como su entrega activa): `driver` es el administrador y el historial registra `byRole: ADMIN`.

**Cancelar** sigue las reglas de siempre (el cliente, o `orders:prepare` en la sucursal), también con la orden asignada o en camino; conserva el `driverId` como historia y libera al repartidor.

**Vistas del repartidor** (`orders:deliver`): `currentDelivery` (su entrega activa o `null`); `myDeliveries(active: true)` (la activa en una lista) y `myDeliveries` / `active: false` (historial: entregadas y canceladas, la más reciente primero, con `limit` y `offset`). Una orden que liberó ya no es suya. `Order.driver` es `OrderDriver { id, name }`: el cliente ve el nombre, nunca el correo ni el rol.

**Errores al reintentar `acceptDelivery` / `releaseDelivery`:** `ORDER_NOT_AVAILABLE` → la app muestra "ya no está disponible" y refresca; `ALREADY_DELIVERING` → lleva al repartidor a su entrega activa.

### 5.8 Reparto: ubicación del repartidor

Mientras una orden DELIVERY está `IN_DELIVERY`, la app del repartidor reporta su posición (cada 3 s) y la app del cliente y el dashboard la consultan (cada 2 s). La API guarda **solo el último punto de cada orden** en Redis (`driver:loc:<orderId>`): no hay recorrido ni historial.

- **Reportar:** `reportDriverLocation(orderId, lat, lng): Boolean!`. Solo el repartidor asignado mientras tenga `orders:deliver`, y solo con la orden `DELIVERY` en `IN_DELIVERY`. ADMIN no reporta por otro repartidor (`NOT_ASSIGNED_DRIVER`); si es él quien la aceptó, sí. Orden de comprobaciones: sesión (`UNAUTHENTICATED`), permiso (`FORBIDDEN`, `PERMISSION_REQUIRED`), que la orden exista (`NOT_FOUND`), que sea suya (`FORBIDDEN`: `NOT_ASSIGNED_DRIVER`, `NO_DRIVER_ASSIGNED`, o `STORE_NOT_ASSIGNED` para un repartidor de otra sucursal, que no se entera de la asignación), su estado (`INVALID_ORDER_STATE` con `status` y `mode`) y por último las coordenadas (`INVALID_LOCATION` con `field`). Así la app se detiene ante "no es tuya" y ante "ya no está en reparto" aunque el punto fuera inválido.
- **Coordenadas válidas** (`assertValidLocation` en `domain/driver-location.js`): números finitos, `lat` en [-90, 90], `lng` en [-180, 180] y no (0, 0), el valor que muchos teléfonos mandan sin posición (`field: location`). NaN e Infinity no llegan a la regla: no existen en JSON (variable: `BAD_USER_INPUT`; literal `1e999`: `INVALID_GRAPHQL` del gateway).
- **Guardado:** `{ lat, lng, at, seq }` con TTL `DRIVER_LOCATION_TTL_SECONDS` que se renueva con cada punto: si el repartidor deja de reportar, el punto caduca y `driverLocation` pasa a `null`. `at` es la hora ISO en que el servidor recibió el reporte (no la del teléfono) y `seq` la misma en milisegundos. No se guarda quién reportó.
- **Un solo reloj, el de Redis.** `at` y `seq` salen del comando `TIME` de Redis (`locationStore.now()`), y los scripts de escritura y lectura también leen `TIME`. Con el reloj de Node, un proceso adelantado dejaría un `seq` del futuro que haría ignorar todo reporte siguiente hasta el TTL, y una edad negativa recortada a 0 haría pasar por reciente un punto viejo. Un punto guardado con hora posterior a la de Redis no congela nada: el script lo reemplaza con el siguiente reporte, y al leerlo, si está más de 5 s en el futuro (`FUTURE_TOLERANCE_MS`) `driverLocation` devuelve `null`; dentro de esos 5 s se trata como recién llegado (`ageSeconds: 0`). Costo: un viaje más a Redis por reporte. `TIME` dentro de un script exige Redis 5 o más.
- **Escritura atómica y máximo 1 por segundo por orden.** Guardar es un script Lua (`WRITE_LOCATION_SCRIPT` en `location-store.js`) que escribe solo si el `seq` nuevo es al menos 1000 ms mayor que el guardado: un reporte que llegó tarde nunca reemplaza a uno más nuevo y dos reportes con menos de un segundo no se guardan los dos. El `seq` se toma al empezar el resolver, antes de leer MongoDB. Un reporte ignorado **devuelve `true`** sin error: la app no debe tratarlo como falla. Un GET y luego SET dejaría ganar a la petición más lenta. La regla en JavaScript es `shouldReplaceLocation` y una prueba la compara con el script. Un valor ilegible se sobrescribe.
- **Ruta caliente barata:** la orden se lee con proyección mínima (`status`, `mode`, `driverId`, `storeId`, `userId`) y `driverLocation` comprueba la sesión antes de tocar MongoDB.
- **Leer:** `driverLocation(orderId): DriverLocation` y `Order.driverLocation`. Lo lee quien puede ver la orden (`canViewOrder`); a otro cliente u otro repartidor, `FORBIDDEN` con `ORDER_VIEW_DENIED`. Devuelve el punto mientras la orden sea DELIVERY e `IN_DELIVERY`; `null` si no hay punto, venció, la orden ya no va en camino, no existe o el punto es del futuro. `DriverLocation` es `{ lat, lng, updatedAt, ageSeconds }` (`ageSeconds` enteros, nunca negativos, según la hora de Redis) para que la app marque la posición como vieja.
- **Privacidad:** solo coordenadas y tiempos. La identidad del repartidor la da `Order.driver`. Una orden que no está `IN_DELIVERY` no devuelve su última posición aunque la clave siga ahí.
- **Al terminar la entrega:** cuando la orden sale de `IN_DELIVERY` (entregada o cancelada), `finishStatusChange` lanza el borrado de la clave **sin esperarlo**, después de que la escritura de MongoDB salió bien: un Redis lento no retrasa el stock, el evento ni la respuesta. El borrado nunca lanza; si falla se registra un aviso y el TTL limpia. Un reporte que ya había leído la orden en camino puede escribir justo después del borrado; ese punto no se sirve nunca (la lectura exige `IN_DELIVERY`).
- **Redis caído:** con Redis caído por completo el contexto no puede verificar la sesión y la petición llega como `UNAUTHENTICATED` antes de `reportDriverLocation`. `SERVICE_UNAVAILABLE` con `service: LOCATION` (no `SESSIONS`) aparece solo si Redis falla **a mitad** de la operación (igual en `driverLocation` y `Order.driverLocation`). Entregar o cancelar sigue funcionando.
- **Bitácora:** un reporte no deja ningún evento, y su `UNAUTHENTICATED` no se registra como `ACCESS_DENIED` (`QUIET_UNAUTHENTICATED`); su `FORBIDDEN` sí. Un token vencido o inválido sigue registrando `TOKEN_EXPIRED` / `TOKEN_INVALID` por petición (ocurre al construir el contexto, antes de saber la operación).
- **Sin historial a propósito.** Publicar cada punto en la bitácora (aunque fuera uno cada 30 s) llenaría el feed `ORDER` que lee ADMIN y los conteos de `auditSummary`, y guardaría para siempre, sin retención, el recorrido de cada repartidor. Un historial necesitaría su propia tabla en ScyllaDB (`locations_by_order`, con TTL) y su ruta en auditAPI.

**Reglas para la app del repartidor (y cualquier cliente que reporte):**

1. Ante `UNAUTHENTICATED`, **no cerrar la sesión de inmediato**: puede ser un token vencido o una caída de Redis. Renovar con el refresh token ([5.1](#51-sesión-login-refresh-y-logout)) y reintentar con espera creciente. Ir al login solo si el canje responde `INVALID_REFRESH_TOKEN` o `REFRESH_TOKEN_REUSED`. Renovar en cuanto llega `UNAUTHENTICATED`, para no dejar un `TOKEN_EXPIRED` cada 3 s.
2. Dejar de reportar **solo** ante `FORBIDDEN`, `NOT_FOUND` o `INVALID_ORDER_STATE`.
3. Ante `INVALID_LOCATION`, descartar ese punto y seguir. Ante `SERVICE_UNAVAILABLE` o un fallo de red, seguir con el siguiente.
4. **No encolar ni reenviar puntos viejos** tras una reconexión: el servidor pone la hora de recepción. Mandar siempre la posición actual.

### 5.9 Reportes analíticos

Ambos son **por sucursal** y exigen `reports:view`. Sin `storeId` cubren las sucursales del alcance (ADMIN todas; MANAGER sus `WORKS_AT`); con `storeId`, esa, que debe estar en el alcance (si no, `STORE_NOT_ASSIGNED`). Cada fila trae `storeId` y `storeName`.

- **`salesReport(from, to, storeId)`**: ventas de pedidos `DELIVERED` cuya **fecha de creación** está en el rango (extremos inclusivos). Pipeline `$match(sucursales) → $unwind(items) → $group(storeId, productId, packageId) → $sort(revenue)`. Devuelve tipo (`PRODUCT` o `PACKAGE`), id, nombre, cantidad, ingresos netos de partidas (sin envío; el de un paquete no se reparte entre su contenido) y número de pedidos.
- **`packageComponentDemand(from, to, storeId)`**: productos necesarios para surtir los paquetes de pedidos no cancelados (incluye pendientes). Pipeline `$match → $unwind(items) → $match(items.packageId existe) → $unwind(items.contents) → $group(storeId, productId) → $lookup(products) → $sort(quantityNeeded)`. Devuelve `quantityNeeded`, `packagesSold` y `inPackages`. Es para planear compras (el stock ya se descontó al vender); el nombre sale del catálogo actual y no se deben sumar unidades distintas.

### 5.10 Pipeline de auditoría

![Respuesta al cliente y persistencia de auditoría en paralelo](docs/diagramas/uml-auditoria.png)

1. Un resolver o el contexto llama a `emitEvent(evento, ctx)`; el plugin de Apollo añade `ACCESS_DENIED` y `ORDER_REJECTED`.
2. `buildEventMessage` arma el sobre, limpia secretos y `publish` lo manda a la cola sin esperar (si no hay conexión, aviso único y descarte).
3. La respuesta al cliente no espera al broker ni al worker.
4. auditAPI consume (prefetch 50), escribe en ScyllaDB con un batch con log y sentencias preparadas, y hace `ack`; si falla, `nack` con reencolado tras 5 s.
5. ADMIN lee con `auditEvents`, `auditByActor`, `auditByTarget` y `auditSummary`.

La bitácora es de "al menos una vez" desde la cola y la escritura es idempotente, pero un evento publicado con el broker caído se pierde (no hay outbox). auditAPI no expone borrado ni edición.

**Cómo comprobar el Bloque B (telemetría asíncrona) paso a paso.** Requisitos: `docker compose up -d`, dependencias instaladas y `SEED=true` la primera vez. Peticiones al gateway (`http://localhost:4000/`):

```bash
# Login con la contraseña equivocada
curl -s http://localhost:4000/ -H "content-type: application/json" \
  -d '{"query":"mutation($i: LoginInput!){ login(input:$i){ token } }","variables":{"i":{"email":"admin@carnyfrut.mx","password":"incorrecta-123"}}}'
```

1. **Credenciales incorrectas: error al cliente y `LOGIN_FAILED` en la cola.** El worker debe estar detenido (si no, consume al instante). El gateway necesita a auditAPI para componer al arrancar: levantar los tres en terminales separadas (`npm run dev:campamentos`, `npm run dev:auditoria`, `npm run dev:gateway`) y, cuando el gateway responda, detener solo auditAPI con Ctrl+C. El `curl` responde `INVALID_CREDENTIALS` y en el panel *Queues → eventos-seguridad* queda **Ready: 1**.
2. **El mensaje no tiene contraseña.** *Get messages* con Ack mode `Nack message requeue true`: el cuerpo trae `"type":"LOGIN_FAILED"`, `"reason":"Contraseña incorrecta"` y `"metadata":{"email":"admin@carnyfrut.mx"}`; no hay campo `password` ni aparece `incorrecta-123`.
3. **El worker registra cada evento y la cola baja a 0.** Con mensajes acumulados (repetir el paso 1 y un login válido para tener `LOGIN_SUCCESS`), `npm run dev:auditoria` (necesita ScyllaDB) imprime una línea `📥 [SECURITY] … → ScyllaDB` por evento y *Ready* y *Unacked* llegan a 0. Los eventos se consultan con `auditEvents(category: SECURITY, day: …, type: "LOGIN_FAILED")` (ADMIN).
4. **Broker detenido: el login sigue.** `docker stop pickaroo-rabbitmq`, login válido: responde normal y mongoAPI muestra un único `⚠️  RabbitMQ no disponible…`. `docker start pickaroo-rabbitmq`: en unos segundos aparece `🔁 RabbitMQ reconectado` y los eventos vuelven a llegar. Nunca `docker compose down -v`.

`USER_REGISTERED` (`createUser`) y `ROLE_CHANGED` (`assignRole` con el token del administrador) se ven con la misma preparación. Pruebas unitarias del bloque: `services/mongoAPI/test/domain/rabbitmq.test.js`, `security-events.test.js`, `audit-plugin.test.js`, `services/auditAPI/test/worker-auditoria.test.js` y `scripts/queue-name.test.js`. El guion completo de la demostración está en [docs/DEFENSA-EN-VIVO.md](docs/DEFENSA-EN-VIVO.md).

---

## 6. Contrato GraphQL

### 6.1 El esquema de los clientes

- **`schema/api.graphql`** es el esquema que ven la app Android y el dashboard a través del gateway, sin la maquinaria de federación (`@key`, `_entities`, `join__*`). Los clientes generan sus tipos desde este archivo. Está **generado**: nunca se edita a mano.
- `npm run schema:build` compone sin conexión los `schema.graphql` de los subgrafos (`services/mongoAPI/src/schema.graphql` como `pickaroo` y `services/auditAPI/src/schema.graphql` como `auditoria`) y lo reescribe; `npm run schema:check` falla si está desactualizado (va dentro de `npm test`; tolera CRLF).
- Todo cambio en un `schema.graphql` de un subgrafo va **en el mismo commit** que el `schema/api.graphql` regenerado.
- El esquema de la API es el contrato de los dos clientes: se cambia aquí primero. Los cambios deben ser **aditivos** (campos, argumentos opcionales, tipos y códigos nuevos); no se renombra ni se quita nada que un cliente use sin coordinarlo.
- Tipos y escalares: `DateTime` (ISO-8601 UTC), `ItemType` (`PRODUCT`, `PACKAGE`; calculado), `Unit`, `OrderMode`, `UserRole`, `OrderStatus`. La selección de campos no evita lecturas repetidas: no hay DataLoader ni proyecciones derivadas de la consulta (N+1 posible en relaciones).

### 6.2 Operaciones

| Área | Queries | Mutations |
|---|---|---|
| Sesión | `me`, `myAccess`, `myMenu`, `canAccessRoute` | `login`, `refreshToken`, `logout`, `logoutAllDevices` |
| Roles | `roles`, `userAccess` | `assignRole`, `assignUserToStore`, `removeUserFromStore` |
| Usuarios | `users`, `user` | `createUser`, `addUserAddress`, `setDefaultAddress`, `removeUserAddress` |
| Categorías | `categories`, `category` | `createCategory` |
| Productos | `products`, `product` | `createProduct`, `updateProduct`, `setProductActive`, `setProductStock` |
| Paquetes | `packages`, `package` | `createPackage`, `updatePackage`, `setPackageActive` |
| Descuentos | campos `discounts`, `activeDiscountPercent`, `effectivePrice` de `Product` | `addProductDiscount`, `removeProductDiscount` |
| Sucursales | `stores`, `store` | `createStore`, `updateStore` |
| Carrito | `cart` | `addToCart`, `setCartItemQuantity`, `removeFromCart`, `clearCart`, `checkoutCart` |
| Pedidos | `quoteOrder`, `orders`, `order`, `orderByNumber`, `recentOrders` | `createOrder`, `updateOrderStatus`, `cancelOrder` |
| Reparto | `availableDeliveries`, `myDeliveries`, `currentDelivery`, `driverLocation`; campos `driver`, `assignedAt`, `driverLocation` de `Order` | `acceptDelivery`, `releaseDelivery`, `reportDriverLocation` |
| Listas | `shoppingLists`, `shoppingList` | `createShoppingList`, `addItemToShoppingList`, `removeItemFromShoppingList`, `deleteShoppingList` |
| Analítica | `salesReport`, `packageComponentDemand` | — |
| Auditoría (subgrafo `auditoria`) | `auditEvents`, `auditByActor`, `auditByTarget`, `auditSummary` | — |

### 6.3 Permisos por operación

Sin sesión: `UNAUTHENTICATED`. Sin permiso: `FORBIDDEN` con `reason`.

| Acceso | Operaciones |
|---|---|
| Público | `login`, `refreshToken`, `createUser` (registro; siempre `CUSTOMER`), `categories`, `category`, `products`, `product`, `packages`, `package`, `stores`, `store`, `quoteOrder` |
| Sesión iniciada | `me`, `myAccess`, `myMenu`, `canAccessRoute`, `logout`, `logoutAllDevices`, `cart`, `addToCart`, `setCartItemQuantity`, `removeFromCart`, `clearCart`, `checkoutCart`, `recentOrders` |
| Dueño o `users:manage` | `user`, `addUserAddress`, `setDefaultAddress`, `removeUserAddress`, `createOrder`, `shoppingLists`, `shoppingList`, `createShoppingList`, `addItemToShoppingList`, `removeItemFromShoppingList`, `deleteShoppingList` |
| Dueño o personal de la sucursal | `order`, `orderByNumber`, `orders` (ver [5.6](#56-estados-de-la-orden-e-historial)), `cancelOrder`, `updateOrderStatus` (según las reglas de órdenes), `driverLocation` (quien puede ver la orden) |
| `orders:deliver` (sucursales del alcance) | `availableDeliveries`, `acceptDelivery`, `myDeliveries`, `currentDelivery` |
| Repartidor asignado, `orders:prepare` en la sucursal o ADMIN | `releaseDelivery` |
| Repartidor asignado (`orders:deliver`; ni ADMIN ni el mostrador, salvo que ADMIN sea el asignado) | `reportDriverLocation` |
| `stock:manage` en la sucursal del producto | `setProductStock` |
| `catalog:manage` en la sucursal del artículo (alta: la `storeId` del input) | `createProduct`, `updateProduct`, `setProductActive`, `addProductDiscount`, `removeProductDiscount`, `createPackage`, `updatePackage`, `setPackageActive` |
| `catalog:manage` + `scope:all_stores` | `createCategory` |
| `reports:view` (sucursales del alcance) | `salesReport`, `packageComponentDemand` |
| `stores:manage` | `createStore`, `updateStore` |
| `users:manage` | `users`, `roles`, `userAccess`, `assignRole`, `assignUserToStore`, `removeUserFromStore`, `createUser` con un rol distinto de `CUSTOMER` |
| `audit:view` | `auditEvents`, `auditByActor`, `auditByTarget`, `auditSummary` |

Con el registro abierto cualquiera puede crear cuentas `CUSTOMER`.

### 6.4 Catálogo de códigos de error

Los clientes **traducen por `extensions.code`** y por los datos de `extensions`; nunca muestran el `message` (en español, para la bitácora y Apollo Sandbox). Cada código nombra una regla, no una redacción, y no cambia de nombre; una regla nueva añade un código nuevo. El catálogo vive en `services/mongoAPI/src/domain/errors.js` (`ERROR_CODES`, `FORBIDDEN_REASONS`). Los campos de `extensions` van en camelCase; `?` = opcional. Ejemplo: `INSUFFICIENT_STOCK` llega con `{ code, productId, name, requested, available }` y el cliente arma la frase en su idioma.

**Sesión y permisos**

| Código | Significado | `extensions` |
|---|---|---|
| `UNAUTHENTICATED` | La operación requiere sesión (falta el token o ya no es válido). | — |
| `FORBIDDEN` | Hay sesión pero no permiso; `reason` dice qué regla. | `reason`, `permission?`, `storeId?`, `status?` |
| `INVALID_CREDENTIALS` | Correo o contraseña incorrectos, o cuenta desactivada (no se distingue a propósito). | — |
| `INVALID_REFRESH_TOKEN` | Refresh token inexistente, vencido, revocado, de una familia cerrada o de una cuenta desactivada; hay que entrar con contraseña. | — |
| `REFRESH_TOKEN_REUSED` | Refresh token ya canjeado presentado fuera de la ventana de gracia (posible robo): se revocó su familia. | — |
| `SERVICE_UNAVAILABLE` | Un servicio de apoyo no responde; conviene reintentar. `service`: `SESSIONS`, `CART`, `RBAC`, `LOCATION` o `AUDIT_LOG`. | `service?` |

**Validación y datos**

| Código | Significado | `extensions` |
|---|---|---|
| `VALIDATION_ERROR` | Falló la validación de Mongoose al guardar. `violations` = `[{ field, rule }]`; `rule` es el código de dominio (p. ej. `INVALID_PRICE`) o el tipo de Mongoose (`required`, `min`, `max`, `enum`, `user defined`…). | `field?`, `violations` |
| `NOT_FOUND` | La entidad no existe. `entity`: `USER`, `STORE`, `ADDRESS`, `CATEGORY`, `PRODUCT`, `PACKAGE`, `DISCOUNT`, `ORDER`, `SHOPPING_LIST`. | `entity`, `id` |
| `DUPLICATE_VALUE` | Ya existe un registro con ese valor único (E11000 que no es `email`). | `field?` |
| `EMAIL_ALREADY_REGISTERED` | Ya hay un usuario con ese correo. | `field` |
| `PASSWORD_TOO_SHORT` | Contraseña más corta que el mínimo. | `minLength` |
| `INVALID_NAME` | Nombre de producto o paquete más corto que el mínimo. `entity`: `PRODUCT` o `PACKAGE`. | `entity`, `minLength` |
| `INVALID_PRICE` | Precio no positivo. `entity`: `PRODUCT` o `PACKAGE`. | `entity` |
| `INVALID_STOCK` | Stock que no es entero no negativo. | — |
| `INVALID_QUANTITY` | Cantidad que no es entero positivo (o excede el máximo del carrito). `context`: `ORDER_LINE`, `PACKAGE_ITEM` o `CART`. | `context`, `min?`, `max?` |
| `INVALID_DAY_FORMAT` | El día de una consulta de auditoría no es `YYYY-MM-DD`. | `field` |

**Paquetes**

| Código | Significado | `extensions` |
|---|---|---|
| `PACKAGE_SIZE_OUT_OF_RANGE` | Menos productos que el mínimo o más que el máximo. | `count`, `min`, `max` |
| `INVALID_PACKAGE_ITEM` | Un producto del paquete no trae `productId`. | — |
| `DUPLICATE_PACKAGE_PRODUCT` | El paquete repite un producto. | — |
| `PACKAGE_PRODUCT_NOT_FOUND` | Algún producto del paquete no existe. | — |
| `PACKAGE_STORE_MISMATCH` | El paquete solo puede contener productos de su sucursal (`storeId`); `productIds` son los ajenos. | `storeId`, `productIds` |

**Disponibilidad e inventario**

| Código | Significado | `extensions` |
|---|---|---|
| `ITEM_UNAVAILABLE` | Producto o paquete desactivado (o un producto del paquete). `itemType`: `PRODUCT` o `PACKAGE`. | `itemType`, `id?`, `name`, `componentId?`, `componentName?` |
| `INSUFFICIENT_STOCK` | No alcanza el stock para la cantidad pedida. | `productId`, `name`, `requested`, `available` |
| `ITEM_WITHOUT_STORE` | El artículo no pertenece a ninguna sucursal (dato sin migrar); no se puede comprar. | `itemType`, `id`, `name` |

**Carrito**

| Código | Significado | `extensions` |
|---|---|---|
| `INVALID_CART_LINE` | Una partida debe indicar `productId` o `packageId`, uno solo. | — |
| `CART_FULL` | El carrito ya tiene el máximo de partidas (50). | `maxLines` |
| `CART_EMPTY` | El carrito está vacío. | — |
| `CART_HAS_UNAVAILABLE_ITEMS` | Hay partidas que ya no se pueden comprar. `unavailable` = `[{ productId, packageId, reason, availableQuantity }]` con `reason` en `DELETED`, `INACTIVE`, `OUT_OF_STOCK`, `INSUFFICIENT_STOCK`, `OTHER_STORE`. | `unavailable` |
| `CART_STORE_MISMATCH` | El carrito ya tiene artículos de otra sucursal; hay que vaciarlo para agregar este. | `cartStoreId`, `itemStoreId` |

**Cotización y compra**

| Código | Significado | `extensions` |
|---|---|---|
| `QUOTE_EXPIRED` | La cotización expiró o no existe. | `newQuote` |
| `QUOTE_MISMATCH` | La compra ya no coincide con la cotización (productos, cantidades, sucursal o modo). | `newQuote` |
| `PRICE_CHANGED` | Los precios cambiaron; hay que confirmar el total nuevo. | `newQuote` |
| `INVALID_ORDER_MODE` | El modo no es `PICKUP` ni `DELIVERY`. | `mode` |
| `EMPTY_ORDER` | La orden no tiene productos. | — |
| `STORE_REQUIRED` | Una orden de recogida necesita sucursal. | — |
| `DELIVERY_ADDRESS_REQUIRED` | Una orden a domicilio necesita dirección. | — |
| `USER_INACTIVE` | El usuario que compra está desactivado. | — |
| `STORE_INACTIVE` | La sucursal de los artículos está desactivada. | `storeId`, `name` |
| `STORE_MISMATCH` | La sucursal indicada no es la de los artículos. | `expectedStoreId`, `itemsStoreId` |
| `MIXED_STORES` | La compra tiene artículos de más de una sucursal (ordenadas). | `storeIds` |

`newQuote` trae `quoteId`, `expiresAt`, `subtotal`, `discountTotal`, `deliveryFee`, `total` e `items`.

**Estados de la orden**

| Código | Significado | `extensions` |
|---|---|---|
| `INVALID_ORDER_STATUS` | El estado indicado no existe. | `status` |
| `ORDER_ALREADY_IN_STATUS` | La orden ya está en ese estado. | `status` |
| `INVALID_STATUS_TRANSITION` | La transición no está permitida. | `from`, `to` |
| `PICKUP_CANNOT_BE_DELIVERED` | Una orden PICKUP no puede salir a reparto. | — |

**Reparto**

| Código | Significado | `extensions` |
|---|---|---|
| `ORDER_NOT_AVAILABLE` | La orden no se puede aceptar ni liberar. `reason`: `TAKEN`, `NOT_READY`, `PICKED_UP`, `NOT_DELIVERY`, `CANCELLED`, `DELIVERED`. Lo devuelven `acceptDelivery` y `releaseDelivery`. | `orderId`, `reason` |
| `ALREADY_DELIVERING` | El repartidor ya tiene una entrega activa; solo `acceptDelivery`. | `activeOrderId` |
| `INVALID_ORDER_STATE` | La operación no aplica al estado o modalidad de la orden (`reportDriverLocation` fuera de DELIVERY + IN_DELIVERY). No es `INVALID_ORDER_STATUS` ni `INVALID_STATUS_TRANSITION`. | `status`, `mode` |
| `INVALID_LOCATION` | Coordenadas no válidas. `field`: `lat`, `lng` o `location` (el par 0,0). | `field` |

**Roles y sucursales de usuarios**

| Código | Significado | `extensions` |
|---|---|---|
| `UNKNOWN_ROLE` | El rol no existe. | `role` |
| `ROLE_GRAPH_NODE_NOT_FOUND` | El usuario o la sucursal no existen en Neo4j. | `userId`, `storeId?` |
| `USER_NOT_ASSIGNED_TO_STORE` | El usuario no está asignado a esa sucursal. | `userId`, `storeId` |

**Generados por Apollo Server** (la API no los lanza)

| Código | Significado |
|---|---|
| `INTERNAL_SERVER_ERROR` | Error inesperado (no es regla de negocio). |
| `BAD_USER_INPUT` | Una variable o argumento no es válido para su tipo (p. ej. un `DateTime` mal formado). |
| `GRAPHQL_VALIDATION_FAILED` | La consulta no valida contra el esquema. |
| `GRAPHQL_PARSE_FAILED` | La consulta no se puede interpretar como GraphQL. |

**Razones de `FORBIDDEN` (`extensions.reason`).** `FORBIDDEN` conserva su código para todas las denegaciones porque el plugin de auditoría registra `ACCESS_DENIED` por `UNAUTHENTICATED` y `FORBIDDEN`.

| `reason` | Significado |
|---|---|
| `PERMISSION_REQUIRED` | Falta el permiso `permission`. |
| `NOT_RESOURCE_OWNER` | El recurso es de otro usuario y no se tiene `users:manage`. |
| `ORDER_VIEW_DENIED` | No se puede ver esa orden. |
| `ORDER_STATUS_CHANGE_DENIED` | No se puede pasar la orden al estado `status`. |
| `ORDER_CANCEL_DENIED` | No se puede cancelar esa orden. |
| `STORE_NOT_ASSIGNED` | La sucursal `storeId` no está asignada al usuario (órdenes, catálogo, inventario o reportes). |
| `OWN_ORDERS_ONLY` | Solo se pueden consultar las órdenes propias. |
| `CANNOT_CHANGE_OWN_ROLE` | Un usuario no puede cambiar su propio rol. |
| `NOT_ASSIGNED_DRIVER` | La orden tiene otro repartidor: solo él (o ADMIN) la recoge y entrega, solo él reporta su ubicación; liberarla pueden él, el mostrador o ADMIN. Trae `status` en `updateOrderStatus`. |
| `NO_DRIVER_ASSIGNED` | La orden no tiene repartidor: primero hay que aceptarla. Trae `status` en `updateOrderStatus` (no en `reportDriverLocation`). En el reintento de `releaseDelivery` de un repartidor significa que ya se liberó. |
| `OWN_ORDER` | Un repartidor no puede aceptar una orden suya. |

**Notas:**

- `INVALID_CREDENTIALS` cubre correo inexistente, contraseña incorrecta y cuenta desactivada a propósito. `UNAUTHENTICATED` es "no hay sesión válida": el cliente canjea su refresh token una vez y reintenta.
- `INVALID_REFRESH_TOKEN` y `REFRESH_TOKEN_REUSED` solo los devuelve `refreshToken`.
- `NO_ACTIVE_STORE` ya no existe: la sucursal de una compra sale de sus artículos.
- `Cart.quoteError` es una cadena en español, no un código (limitación conocida; el esquema no cambió).
- Una prueba estática (`services/mongoAPI/test/domain/error-guard.test.js`) lee el código de los dos subgrafos (`services/*/src/**/*.js`, sin `seed.js`) y falla si hay un `new DomainError(` sin código literal del catálogo, un código literal fuera del catálogo, un `new GraphQLError(` sin `code`, o un `throw new Error/TypeError/...` plano (salvo su `ALLOWLIST`).

### 6.5 Clientes: URLs, CORS y auditoría opcional

| Cliente | URL del gateway |
|---|---|
| Dashboard (navegador, local) | `http://localhost:4000/` |
| Emulador de Android | `http://10.0.2.2:4000/` (`10.0.2.2` es el equipo anfitrión visto desde el emulador) |
| Render | `https://<servicio>.onrender.com/` |

- CORS abierto por omisión; en un despliegue se restringe con `CORS_ORIGIN`. La app Android no usa CORS.
- Con `AUDIT_ENABLED=false` el gateway quita el subgrafo `auditoria` y `npm start` no arranca auditAPI: `auditEvents`, `auditByActor`, `auditByTarget` y `auditSummary` dejan de existir en la API en ejecución, pero `schema/api.graphql` (generado sin conexión) los sigue listando. **Los clientes deben ocultar la pantalla de auditoría cuando la auditoría está apagada.**

---

## 7. Variables de entorno

### 7.1 Orden de carga de los `.env`

Cada proceso importa primero su `load-env.js` (`gateway/load-env.js`, `services/mongoAPI/src/load-env.js`, `services/auditAPI/src/load-env.js`), que llama a `loadEnvFiles` de `scripts/env-files.js`:

1. `.env` de la **raíz** del repo (resuelto desde el archivo, no desde el directorio actual);
2. el `.env` del paquete: `gateway/.env`; `services/mongoAPI/.env`; o `services/auditAPI/.env` y después `services/mongoAPI/.env` (así auditAPI comparte `JWT_SECRET` y Redis).

dotenv **no pisa** una variable ya definida: gana el entorno del proceso, luego el primer archivo que la define. Por eso el `.env` de la raíz gana sobre los de los servicios, que completan lo que falta. Sin archivos (Render) no hace nada.

- `DOTENV_CONFIG_PATH=<ruta>`: lee solo ese archivo (relativo al directorio actual).
- `PICKAROO_SKIP_DOTENV=1` (o `true`): no lee ninguno.
- Cada proceso registra una línea con los archivos leídos (nunca valores) y, si las variables de conexión del `.env` de la raíz (`MONGODB_URI`, `NEO4J_URI`, `SCYLLA_HOST`, `SCYLLADB_CONTACT_POINTS`, `RABBITMQ_URL`, `RABBITMQ_HOST`, `REDIS_URL`, `REDIS_HOST`) apuntan fuera de `localhost`, `127.0.0.1` o `::1` (`mongodb+srv` siempre cuenta como nube), el aviso `⚠️  <proceso>: usando el .env de la raíz: servicios en la nube (...), no el Docker local.`
- En el `.env` de la raíz toda línea que no sea `VARIABLE=valor` debe empezar con `#`: `docker compose` también lo lee (falla con `key cannot contain a space`) y dotenv convierte `HTTPS:` en una variable vacía.

Los nombres de cada servicio viven en un solo lugar: `services/mongoAPI/src/config.js` (MongoDB, Neo4j, RabbitMQ, Redis), `services/auditAPI/src/config.js` (copia de RabbitMQ y Redis; `scripts/service-config.test.js` comprueba que dan lo mismo), `services/auditAPI/src/scylla-options.js` (ScyllaDB) y `gateway/config.js`. Los nombres nuevos (los del `.env` de la raíz y Render) tienen prioridad y los anteriores siguen funcionando. Cada valor se usa sin espacios alrededor.

### 7.2 Tabla de variables

"Render" indica si el Blueprint la define o la pide (`sync: false`).

| Variable | Usada por | Por omisión | Render | Alias / notas |
|---|---|---|---|---|
| `NODE_ENV` | los tres | — | `production` | `production`: sin stacktrace, sin introspección, 90 reintentos del gateway, guardia del seed. |
| `PORT_GATEWAY` | gateway | — | no | si no, `PORT`; si no, 4000. |
| `PORT` | gateway | — | lo asigna Render | |
| `PORT_CAMPAMENTOS` | mongoAPI, gateway | 4001 | no | puerto de mongoAPI (nombre del boilerplate); igual en los dos archivos. |
| `PORT_AUDITORIA` | auditAPI, gateway | 4003 | no | |
| `SUBGRAPH_MONGO_URL` | gateway | `http://localhost:<PORT_CAMPAMENTOS>/graphql` | no | solo si los subgrafos no están en el mismo contenedor. |
| `SUBGRAPH_AUDIT_URL` | gateway | `http://localhost:<PORT_AUDITORIA>/graphql` | no | |
| `AUDIT_ENABLED` | gateway, `scripts/start-plan.js` | activada (solo `false` la apaga) | `true` | |
| `CORS_ORIGIN` | gateway | abierto | opcional | orígenes separados por comas. |
| `GATEWAY_COMPOSE_RETRIES` | gateway | 15 (90 en producción) | no | un intento cada 2 s. |
| `JWT_SECRET` | mongoAPI, auditAPI | mongoAPI: uno aleatorio por arranque (con aviso; los tokens no sobreviven un reinicio). auditAPI: ninguno (rechaza todo token) | generado | debe ser el mismo en los dos. |
| `JWT_TTL_SECONDS` | mongoAPI | 3600 | no | vida del token de acceso y de su sesión. |
| `REFRESH_TTL_SECONDS` | mongoAPI | 2592000 (30 días) | no | valor inválido usa 30 días. |
| `REFRESH_REUSE_GRACE_SECONDS` | mongoAPI | 10 | no | 0 la desactiva. |
| `MONGODB_URI` | mongoAPI, `migrate.js` | `mongodb://localhost:27017/pickaroodb` (sin autenticación) | sí | para el Compose: `mongodb://admin:<MONGO_INITDB_ROOT_PASSWORD>@localhost:27017/pickaroodb?authSource=admin`; una contraseña con caracteres reservados se codifica en el URI (o se pasa con `MONGODB_USER` / `MONGODB_PASSWORD`). |
| `MONGODB_DATABASE` | mongoAPI | la del path del URI | sí | |
| `MONGODB_USER`, `MONGODB_PASSWORD` | mongoAPI | — | sí | con las dos, van como opciones del driver (sin codificar) y se quitan las credenciales del URI. |
| `MONGODB_AUTH_SOURCE` | mongoAPI | `authSource` del URI; `admin` si las credenciales van aparte | no | |
| `NEO4J_URI` | mongoAPI | `bolt://localhost:7687` | sí | |
| `NEO4J_USERNAME` | mongoAPI | `neo4j` | sí | alias `NEO4J_USER`. |
| `NEO4J_PASSWORD` | mongoAPI | `pickaroo123` (el del Compose) | sí | |
| `NEO4J_DATABASE` | mongoAPI | la base por omisión del servidor | sí | |
| `NEO4J_QUERY_TIMEOUT_MS` | mongoAPI | 5000 | no | |
| `REDIS_URL` | mongoAPI, auditAPI | `redis://default:pickaroo123@localhost:6379` | sí | `rediss://` con TLS (el host va como SNI). |
| `REDIS_HOST`, `REDIS_PORT` (6379), `REDIS_TLS`, `REDIS_USERNAME` (`default`), `REDIS_PASSWORD` | mongoAPI, auditAPI | — | no | solo sin `REDIS_URL`. `UPSTASH_REDIS_REST_URL` / `_TOKEN` **no se usan**. |
| `RABBITMQ_URL` | mongoAPI, auditAPI | `amqp://guest:guest@localhost:5672` | sí | sin auditoría, déjala sin definir: nadie consumiría la cola. |
| `RABBITMQ_HOST`, `RABBITMQ_PORT` (5672; 5671 con TLS), `RABBITMQ_USERNAME`, `RABBITMQ_PASSWORD`, `RABBITMQ_VHOST`, `RABBITMQ_TLS` | mongoAPI, auditAPI | — | no | solo sin `RABBITMQ_URL`; usuario, contraseña y vhost se codifican. |
| `RABBITMQ_QUEUE` | mongoAPI, auditAPI | `eventos-seguridad` | no | mismo valor en los dos. |
| `RABBITMQ_PREFETCH` | auditAPI | 50 | no | entero de 1 a 65535. |
| `SCYLLA_HOST` | auditAPI | `127.0.0.1` | sí | alias `SCYLLADB_CONTACT_POINTS`; lista con comas, admite `host:puerto`. |
| `SCYLLA_PORT` | auditAPI | 9042 | sí | alias `SCYLLADB_PORT`. |
| `SCYLLA_USERNAME`, `SCYLLA_PASSWORD` | auditAPI | — | sí | alias `SCYLLADB_USERNAME`, `SCYLLADB_PASSWORD`; activan `PlainTextAuthProvider`. |
| `SCYLLA_KEYSPACE` | auditAPI | `auditoria` | sí | alias `SCYLLADB_KEYSPACE`. |
| `SCYLLA_TLS` | auditAPI | `false` | sí | alias `SCYLLADB_SSL`; verifica el certificado (SNI con el primer host). |
| `SCYLLADB_SSL_REJECT_UNAUTHORIZED` | auditAPI | `true` | no | `false` desactiva la verificación (explícito). |
| `SCYLLADB_DATACENTER` | auditAPI | se detecta al conectar | no | alias `SCYLLA_DATACENTER` (aquí el nombre `SCYLLADB_` tiene prioridad). |
| `SCYLLADB_CREATE_KEYSPACE` | auditAPI | `true` | no | `false` omite `CREATE KEYSPACE` (las tablas sí se crean). |
| `SCYLLADB_REPLICATION_CLASS`, `SCYLLADB_REPLICATION_FACTOR` | auditAPI | según clúster (ver [4.5](#45-scylladb)) | no | |
| `CACHE_TTL_PRODUCT` / `CACHE_TTL_USER` | mongoAPI | 120 / 3600 | no | |
| `CACHE_DEBUG` | mongoAPI | `false` | no | |
| `CART_TTL_SECONDS` | mongoAPI | 604800 | no | |
| `QUOTE_TTL_SECONDS` | mongoAPI | 900 | no | |
| `DRIVER_LOCATION_TTL_SECONDS` | mongoAPI | 600 | no | entero de 1 a 86400; otro valor usa 600. |
| `SEED` | mongoAPI | `false` (solo `true` lo activa) | a mano, `true` solo el primer despliegue | |
| `SEED_ADMIN_PASSWORD`, `SEED_CUSTOMER_PASSWORD`, `SEED_MANAGER_PASSWORD`, `SEED_STAFF_PASSWORD`, `SEED_DELIVERY_PASSWORD`, `SEED_DELIVERY2_PASSWORD`, `SEED_HUERTA_MANAGER_PASSWORD`, `SEED_HUERTA_STAFF_PASSWORD` | mongoAPI (seed) | contraseñas de demostración ([9](#9-datos-de-demostración-seed)) | sí | obligatorias con `SEED=true` y `NODE_ENV=production`. |
| `DOTENV_CONFIG_PATH`, `PICKAROO_SKIP_DOTENV` | los tres | — | no | ver [7.1](#71-orden-de-carga-de-los-env). |
| `IT_GATEWAY_PORT`, `IT_MONGOAPI_PORT`, `IT_AUDITAPI_PORT` | pruebas de integración | 5000, 5001, 5003 | — | |
| `IT_MONGO_PASSWORD`, `IT_REDIS_DB` | pruebas de integración | contraseña de `docker-compose.yml`; base lógica 1 | — | |

### 7.3 Aviso de nube

El `.env` de la raíz existe para usar los servicios alojados desde el equipo local (los mismos que Render). Mientras exista, **la API local y `docker compose` lo leen**: con él la API no usa el Docker local. Para volver al Docker, renombrarlo (p. ej. `.env.render`) y reiniciar. Comprobar en la primera línea de cada proceso qué archivos leyó y que no aparezca el aviso `servicios en la nube`.

---

## 8. Scripts y comandos

Desde la raíz:

| Comando | Qué hace |
|---|---|
| `npm install` | Instala los workspaces (`gateway`, `services/*`). `npm run install:all` hace lo mismo. |
| `npm run dev` | mongoAPI, auditAPI y gateway con `concurrently` y `node --watch`. |
| `npm run dev:campamentos` | Solo mongoAPI (apunta a `services/mongoAPI`). |
| `npm run dev:auditoria` | Solo auditAPI (el worker y su subgrafo). |
| `npm run dev:gateway` | Solo el gateway. |
| `npm start` / `node scripts/start.js` | Producción: los tres procesos sin `--watch` bajo `supervisor.js` (si uno muere o no arranca, detiene los demás y sale con 1; SIGTERM/SIGINT los detienen con un margen de 12 s antes de forzar). |
| `npm run migrate` | Migraciones de datos sin arrancar la API. |
| `npm run schema:build` / `schema:check` | Regenera / verifica `schema/api.graphql`. |
| `npm run rbac:script` / `rbac:check` | Regenera / verifica `scripts/init-rbac.cql`. |
| `npm test` | Pruebas unitarias de los workspaces, `scripts/*.test.js`, `schema:check` y `rbac:check`. |
| `npm run test:integration` | Pruebas de integración contra el Compose. |

Docker (desde la raíz):

```bash
docker compose up -d
docker compose ps
docker compose logs --tail=100 mongodb rabbitmq redis neo4j scylladb
docker compose down          # conserva los volúmenes
```

`docker compose down -v` **borra los volúmenes** (datos, sesiones, caché): no usarlo sin preguntar. Imágenes: `mongo:8.0` (standalone, sin replica set), `rabbitmq:3.13-management`, `redis/redis-stack:latest` (`--requirepass` y `--appendonly yes`: las sesiones sobreviven un reinicio), `neo4j:5.26` y `scylladb/scylla:5.4` (modo desarrollo, 1 CPU, 750 MB). Red `pickaroo-network`; volúmenes `mongodb_data`, `rabbitmq_data`, `redis_data`, `neo4j_data`, `scylla_data`. Las credenciales locales (`MONGO_INITDB_ROOT_*`, `NEO4J_AUTH`, la contraseña de Redis, `guest`/`guest`) están en `docker-compose.yml`; editar el YAML no cambia las credenciales de un volumen ya inicializado.

Direcciones locales: gateway `http://localhost:4000/`; subgrafos `http://localhost:4001/graphql` y `http://localhost:4003/graphql`; MongoDB `localhost:27017` (base `pickaroodb`); RabbitMQ `localhost:5672` y panel `http://localhost:15672/`; Redis `localhost:6379` y RedisInsight `http://localhost:8001/`; Neo4j Browser `http://localhost:7474/` y Bolt `localhost:7687`; ScyllaDB `localhost:9042` (`docker exec -it pickaroo-scylladb cqlsh`).

---

## 9. Datos de demostración (seed)

Con `SEED=true`, mongoAPI ejecuta `infrastructure/seed.js` después de escuchar (esperar `🌱 Seed OK`). En una base vacía crea:

- La sucursal **CARNYFRUT Centro** (envío $35, gratis desde $400 después de descuentos) y **Frutería La Huerta** (Calle Libertad 450, Col. Obrera; envío $25, gratis desde $250).
- Ocho usuarios (contraseñas de desarrollo; también se asignan a usuarios demo existentes sin contraseña):

  | Correo | Rol | Sucursal (`WORKS_AT`) | Contraseña local | Variable |
  |---|---|---|---|---|
  | `admin@carnyfrut.mx` | ADMIN | todas (`scope:all_stores`) | `Admin1234` | `SEED_ADMIN_PASSWORD` |
  | `gerente@carnyfrut.mx` | MANAGER | CARNYFRUT Centro | `Manager1234` | `SEED_MANAGER_PASSWORD` |
  | `empleado@carnyfrut.mx` | STAFF | CARNYFRUT Centro | `Staff1234` | `SEED_STAFF_PASSWORD` |
  | `repartidor@carnyfrut.mx` | DELIVERY | CARNYFRUT Centro | `Delivery1234` | `SEED_DELIVERY_PASSWORD` |
  | `repartidor2@carnyfrut.mx` | DELIVERY | CARNYFRUT Centro | `Delivery1234` | `SEED_DELIVERY2_PASSWORD` |
  | `gerente@lahuerta.mx` | MANAGER | Frutería La Huerta | `Manager1234` | `SEED_HUERTA_MANAGER_PASSWORD` |
  | `empleado@lahuerta.mx` | STAFF | Frutería La Huerta | `Staff1234` | `SEED_HUERTA_STAFF_PASSWORD` |
  | `cliente@demo.mx` | CUSTOMER (con dirección predeterminada) | — | `Cliente1234` | `SEED_CUSTOMER_PASSWORD` |

- En Neo4j, los ocho con su rol y el personal con su `WORKS_AT` (un rol ya existente no se cambia). Sin Neo4j durante el seed, el personal queda sin sucursal hasta volver a correrlo.
- Cuatro categorías globales: Carnes, Frutas, Verduras y Abarrotes.
- CARNYFRUT Centro: once productos y un paquete familiar para carne asada con ocho productos; un descuento del 15% en el Plátano.
- Frutería La Huerta: seis productos (manzana, naranja, aguacate, jitomate, chile jalapeño y papa) y el paquete "Canasta para guacamole y salsa" con tres de ellos.
- Con dos repartidores en CARNYFRUT Centro se puede ver la carrera por una orden: los dos aceptan la misma y uno recibe `ORDER_NOT_AVAILABLE` (`TAKEN`).

El seed no crea pedidos ni listas. Busca registros por nombre o correo (productos y paquetes, por nombre dentro de su sucursal) y no sobrescribe sus datos comerciales; no hay índice único de nombres, así que dos seeds simultáneos podrían duplicar. **Guardia de producción** (`seed-guard.js`): con `NODE_ENV=production` el seed exige las ocho `SEED_*_PASSWORD`; si falta alguna, se omite por completo (no crea ningún dato), registra `❌ SEED=true omitido: ...` con las variables que faltan y el servidor sigue arrancando. Las contraseñas de la tabla son públicas: solo para desarrollo.

Bases creadas antes del modelo actual (documentos con `slug`, `kind`, `components`, `discountPercentage` o la dirección de sucursal como texto) no son compatibles: en desarrollo, vaciar la base y volver a sembrar:

```bash
docker compose exec mongodb mongosh -u admin -p --authenticationDatabase admin pickaroodb --eval "db.dropDatabase()"
```

---

## 10. Pruebas

### 10.1 Unitarias (`npm test`, sin Docker)

- `gateway/test/config.test.js`: puerto, subgrafos, `AUDIT_ENABLED`, CORS, reintentos.
- `services/mongoAPI/test/`: `config.test.js` (nombres de variables) y `test/domain/` (entities, access, errors, error-guard, format-error, refresh-tokens, refresh-store, driver-location, migrations, rabbitmq, security-events, audit-plugin, login-long-email, seed-guard). Ejecutor integrado de Node (`node --test`).
- `services/auditAPI/test/`: config, scylla, scylla-init, scylla-options, worker-auditoria.
- `scripts/*.test.js`: env-files, start-plan, supervisor, queue-name, service-config, integration-env.
- Al final `schema:check` y `rbac:check`. Termina con código distinto de cero si algo falla.

Las pruebas usan inyección (`connect`, temporizadores, consola, `env`) para probar sin servicios. Las del dominio usan como oráculo las tablas de este archivo (reglas de órdenes, transiciones, descuentos, el ejemplo de 51 kg).

### 10.2 Integración (`npm run test:integration`)

Prueban la API completa por HTTP a través de un gateway propio y con los usuarios del seed: login por rol, modelo RBAC en Neo4j (restricciones, `MenuNode`, `CAN_ACCESS`, `canAccessRoute` y `myMenu` por rol, `init-rbac.cql` igual a `bootstrapRbac`), refresh tokens (rotación, gracia, reutilización, canjes simultáneos, vencimiento, cierre por dispositivo y total, revocación por cambios de acceso, TTL de cada clave), permisos por familia y sucursal, catálogo, carrito y compra con cotización, ciclo de pedidos, historial de estados, reparto (disponibles, aceptaciones simultáneas, una entrega activa, liberar, ruta del repartidor), ubicación (quién reporta y lee, validación, límite 1/s, TTL, un solo reloj con puntos del futuro, borrado al entregar o cancelar, bitácora silenciosa, escritura atómica), bitácora, marketplace (catálogo, carrito, compras, permisos y reportes por sucursal), visibilidad de sucursales inactivas y la migración de `storeId` (corre `migrate.js` dos veces contra `pickaroodb_it`). Viven en `test/integration/` (fuera de `npm test`), usan `node --test --test-concurrency=1` y tardan alrededor de minuto y medio (la prueba de vencimiento espera a que caduque el refresh token).

- **Qué arranca** (`stack.js`): su propia copia de mongoAPI, auditAPI y gateway como procesos `node` sin `--watch` en los puertos **5001, 5003 y 5000** (`IT_*_PORT` los cambian), con la base **`pickaroodb_it`** sembrada (`SEED=true`), un `JWT_SECRET` nuevo por corrida, `REFRESH_TTL_SECONDS=10`, `REFRESH_REUSE_GRACE_SECONDS=2`, `DRIVER_LOCATION_TTL_SECONDS=120` y la **base lógica 1 de Redis** (la 0 es la del dev; así la purga de cachés al conectar no vacía la del dev). Neo4j, RabbitMQ (cola `eventos-seguridad`) y ScyllaDB son los mismos contenedores. La contraseña de MongoDB sale de `docker-compose.yml` (o `IT_MONGO_PASSWORD`) y no se imprime. Espera `Seed OK` y a que el gateway responda. Al terminar (también si falla o con Ctrl+C) detiene sus procesos. Los logs de los hijos van a un archivo temporal (`pickaroo-it-<ts>.log`).
- **Entorno aislado** (`child-env.js`, probado en `scripts/integration-env.test.js`): ningún proceso hijo lee un `.env` (`PICKAROO_SKIP_DOTENV=1` y `DOTENV_CONFIG_PATH` a un archivo inexistente), ninguno hereda del shell variables de conexión, secretos o puertos (`SEED_`, `CACHE_`, `MONGODB_`, `NEO4J_`, `REDIS_`, `UPSTASH_`, `REFRESH_`, `DRIVER_`, `RABBITMQ_`, `SCYLLA*`, `JWT_`, `PORT_`, `SUBGRAPH_`, `DOTENV_CONFIG_`, `PICKAROO_`), los nombres de los servicios alojados quedan en blanco, y `assertLocalOnly` **cancela la corrida si alguna conexión no apunta a localhost**. Nunca toca los servicios en la nube.
- **No toca los datos del dev:** antes y después compara los documentos por colección de `pickaroodb`, las sucursales en Neo4j y que el gateway de `:4000` responda; si algo cambió, falla (usar la app del dev mientras corre también lo marcaría). Puede correr con `npm run dev` levantado.
- **Limpieza:** borra de Neo4j los `User` y `Store` con ids de `pickaroodb_it`; de Redis (base 1), sesiones, refresh tokens con sus marcas y familias, carritos, cotizaciones, ubicaciones, pedidos recientes y copias de caché de esos ids; y elimina `pickaroodb_it`. Si una corrida anterior quedó a medias, limpia sus restos al empezar. El catálogo RBAC es compartido: el mongoAPI de pruebas lo reescribe igual al arrancar.
- **No se limpia:** las filas de ScyllaDB (inmutables) y los mensajes de RabbitMQ. El auditAPI del dev y el de pruebas consumen la misma cola, así que cualquiera puede guardar un evento de la corrida; las pruebas de bitácora consultan hasta que aparece.
- **Sin Docker:** si un servicio del Compose no responde, se omiten con `integration tests skipped: MongoDB not reachable on localhost:27017` y salen con 0. Nunca arrancan Docker ni contenedores.

---

## 11. Despliegue en Render

- **`render.yaml`** (Blueprint): un Web Service `pickaroo-api`, `runtime: node`, `plan: free`, `region: oregon` (elegir la más cercana a las bases), `buildCommand: npm install`, `startCommand: node scripts/start.js`, `healthCheckPath: /health`. Define `NODE_ENV=production`, `JWT_SECRET` (`generateValue`), `AUDIT_ENABLED=true` y pide con `sync: false` las variables de MongoDB, Neo4j, ScyllaDB, `RABBITMQ_URL`, `REDIS_URL` y las ocho `SEED_*_PASSWORD`. En Render no hay archivos `.env`. `SEED=true` se añade a mano solo en el primer despliegue. `CORS_ORIGIN` es opcional.
- **Un contenedor, tres procesos:** `node scripts/start.js` (se usa `node` directo y no `npm start` para que Render mande SIGTERM al supervisor sin npm en medio) levanta mongoAPI, auditAPI (si `AUDIT_ENABLED`) y el gateway sin `--watch`; si uno muere, detiene los demás y sale con error para que Render reinicie. Los subgrafos escuchan en `localhost` (4001 y 4003); solo el gateway usa el `PORT` de Render.
- **`/health`** responde `{"status":"ok"}` sin autenticación ni dependencias.
- **Flags de producción:** `NODE_ENV=production` quita el stacktrace de las respuestas de error y Apollo desactiva la introspección; el gateway reintenta la composición 90 veces (~3 min, arranque en frío de las bases); el seed exige las `SEED_*_PASSWORD`.
- **Servicios externos:** MongoDB Atlas M0 (`MONGODB_URI` sin credenciales + `MONGODB_USER`/`MONGODB_PASSWORD`; **Network Access `0.0.0.0/0`** porque Render gratuito no tiene IP de salida fija; usuario con lectura y escritura sobre `pickaroodb`), Neo4j AuraDB Free (`neo4j+s://…`), CloudAMQP (`amqps://…` con el vhost), Redis por TCP con comandos JSON (`rediss://…`; Redis Cloud o Upstash por TCP, nunca su API REST) y ScyllaDB Cloud (las IP de salida de Render deben estar en sus IP permitidas; si no, `AUDIT_ENABLED=false`).
- **Plan gratuito:** Render duerme el servicio tras ~15 min sin tráfico y despertarlo tarda ~1 min (abrir `/health` antes de una demostración). No hay disco persistente (todo el estado está en las bases). Las bases gratuitas tienen sus límites (AuraDB Free se pausa tras días sin uso); la API degrada igual que en desarrollo ([2.5](#25-qué-pasa-si-falla-un-servicio)).
- **Dashboard** (`PickarooFrontend`) como Static Site: build `npm run build`, publish `dist`, `VITE_GRAPHQL_URL=https://<servicio-api>.onrender.com/` (se fija al compilar), rewrite `/*` → `/index.html`. Poner `CORS_ORIGIN` en la API con la URL del sitio.

---

## 12. Convenciones para cambiar el código

- **Una tarea de Jira (proyecto PIC) = una rama `codex/PIC-<n>-<slug>` = un commit** cuyo mensaje empieza con la clave (`PIC-123: ...`). Se crea desde la rama actual del repo. Una tarea que toca dos repos lleva un commit en cada uno con la misma clave.
- Preparar solo los archivos de la tarea con rutas explícitas (nunca `git add .` ni `-A`) y revisar `git diff --cached --stat`.
- **Sin líneas de coautoría ni atribución** (`Co-Authored-By`, "Generated with…", menciones a Claude/Anthropic), tampoco en las descripciones de los pull requests. Se usa la identidad de Git configurada.
- Se fusiona a `main` solo por pull request, con las pruebas y verificaciones en verde. Nunca push directo a `main` ni `--force`.
- El dev API corre desde `PickarooAPI/` en un commit verificado; el trabajo en curso se hace en un worktree aparte (`node --watch` reinicia la API ante cualquier cambio).
- **Contrato:** el esquema se cambia primero aquí; cambios aditivos; `npm run schema:build` y el `schema/api.graphql` regenerado en el mismo commit.
- **Errores:** toda regla lanza `DomainError` con un código del catálogo (o `GraphQLError` con `code`); nunca un `Error` plano. Un código nuevo se añade a `ERROR_CODES` con su descripción y sus campos, y se documenta en [6.4](#64-catálogo-de-códigos-de-error). La prueba `error-guard.test.js` lo vigila.
- **Texto para el usuario:** los clientes (Android: `values/` inglés y `values-es/` español; dashboard: i18n `en` y `es`) nunca escriben texto a mano ni muestran el `message` de la API: traducen por `extensions.code`. El `message` de la API va en español y es solo para logs.
- **RBAC:** al cambiar `domain/access.js` (roles, permisos, rutas o menú), `npm run rbac:script` y agregar `scripts/init-rbac.cql` al mismo commit.
- **Reglas puras en `domain/`** (sin Mongoose ni Apollo) y con pruebas unitarias; la infraestructura las invoca. Todo lo que toca servicios externos se inyecta para poder probarlo.
- Idioma: código, comentarios y documentación de este repo en español.
- **Documentación:** si el cambio altera algo descrito aquí (flujos, claves de Redis, variables, códigos, eventos), actualizar este archivo; y el README si cambia cómo arrancar, publicar o probar.
- Antes de commitear: `npm test` en verde; si la tarea toca resolvers, bases o flujos, también `npm run test:integration` con el Compose arriba.

---

## 13. Huecos conocidos y trampas

**Entorno y configuración**

- **`docker compose` lee el `.env` de la raíz**: si tiene líneas que no son `VARIABLE=valor` sin `#`, `docker compose up -d` falla (`key cannot contain a space`). Arreglo: comentar esas líneas, renombrar el archivo o `docker compose --env-file vacio.env up -d` con un archivo vacío.
- **Un `.env` de la raíz olvidado manda la API local a la nube.** Revisar la línea `🔧` y el aviso `⚠️  … servicios en la nube` al arrancar.
- **`services/auditAPI/.env.example` trae `JWT_SECRET=CAMBIAR…`**: como auditAPI lee su `.env` antes que el de mongoAPI, ese valor gana. Si no se iguala al de mongoAPI (o se borra la línea), auditAPI rechaza todos los tokens.
- `SCYLLADB_DATACENTER` en `services/auditAPI/.env` manda también sobre el clúster del `.env` de la raíz (tiene prioridad sobre `SCYLLA_DATACENTER`): no dejarlo en `datacenter1` si se usa ScyllaDB Cloud.
- **Cola y keyspace anteriores:** la cola `pickaroo.events` (y `transmisiones-auditoria`) y el keyspace `pickaroo_audit` quedan abandonados en las bases de desarrollo viejas: nadie consume esos mensajes y la API no ve ese historial (`auditoria` empieza vacío). Si `services/mongoAPI/.env` o `services/auditAPI/.env` definen `RABBITMQ_QUEUE=pickaroo.events` o `SCYLLADB_KEYSPACE=pickaroo_audit`, mandan sobre los valores nuevos: borrarlas o cambiarlas. Comprobar al arrancar `Cola "eventos-seguridad" lista.` y `Keyspace "auditoria"`. Para borrar la cola vieja: panel → *Queues* → `pickaroo.events` → *Delete*.
- Las variables REST de Upstash (`UPSTASH_REDIS_REST_URL` / `_TOKEN`) no se usan: la app necesita Redis por TCP.
- `JWT_SECRET` sin definir en mongoAPI genera uno aleatorio por arranque: todos los tokens mueren en cada reinicio.
- `package-lock.json` está ignorado: no hay instalación reproducible fijada.
- Puertos ocupados por otro Compose (HITO1 u otro proyecto): los dos no pueden publicar `27017`, `5672`, `6379`, `8001`, `7474`, `7687` o `9042` a la vez.
- ScyllaDB tarda ~1 min en aceptar conexiones tras `docker compose up -d`.
- En Git Bash, `docker exec -it` necesita `winpty`; en PowerShell, `curl` es un alias: usar `curl.exe`.

**Datos y migraciones**

- **Migración `MenuItem` → `MenuNode`:** una API anterior que comparta el mismo Neo4j devuelve el menú vacío hasta reiniciarse con el código nuevo. Verificar con `MATCH (m:MenuNode) RETURN count(m)` (16).
- `syncIndexes()` al arrancar puede crear o borrar índices: arrancar mongoAPI no es solo lectura sobre la base.
- Si faltara `one_active_delivery_per_driver` (datos que ya lo violan), solo hay un aviso al arrancar: corregir los pedidos y reiniciar.
- Bases anteriores al modelo actual (`slug`, `kind`, `components`…) no son compatibles: vaciar y sembrar de nuevo.
- Los nombres de producto, paquete y sucursal no tienen índice único: seeds simultáneos podrían duplicar.

**Negocio y consistencia**

- **Cancelar no es atómico con reponer stock:** se escribe el estado y luego se repone; una caída en medio deja el stock sin reponer (PIC-112). Descontar stock al comprar es atómico por producto, no una transacción con la orden.
- La comprobación de una sola sucursal en el carrito no es atómica entre dos `addToCart` simultáneos (la lectura reporta la mezcla como `OTHER_STORE`).
- Las listas guardadas pueden mezclar sucursales; el carrito rechaza los artículos de otra (`CART_STORE_MISMATCH`).
- La idempotencia de órdenes no compara el contenido de solicitudes repetidas.
- Cantidades enteras: no se puede pedir medio kilo.
- `Cart.quoteError` es texto en español, no un código.
- Un repartidor que pierde el teléfono tras recoger conserva su entrega activa hasta que el mostrador la cancele o ADMIN la entregue; no existe reasignar una orden `IN_DELIVERY`.
- `releaseDelivery` no es idempotente para el repartidor (ver [5.7](#57-reparto-asignación-del-repartidor)).
- No hay rol de dueño de sucursal (OWNER) ni relación `OWNS`: el alcance del personal sale solo de `WORKS_AT`.
- Sin DataLoader: consultas con muchas relaciones hacen lecturas por elemento. `limit` tope 100 sin validar el mínimo; otros listados sin paginar. `auditSummary` y `auditEvents` con `type` filtran en memoria.

**Seguridad y operación**

- No hay límite de intentos de `login` ni de `refreshToken`, ni recuperación o cambio de contraseña, ni operación para desactivar usuarios. Los intentos fallidos quedan en la bitácora.
- **La IP de la bitácora sale de la primera entrada de `X-Forwarded-For`**, que un cliente puede falsificar (detrás de Render): no es una IP de confianza para investigaciones.
- Registro abierto: cualquiera crea cuentas `CUSTOMER`.
- Roles editados a mano en Neo4j aplican en el siguiente login, no en las sesiones abiertas.
- La bitácora pierde los eventos publicados con el broker caído (no hay outbox). `reportDriverLocation` con un token vencido deja un `TOKEN_EXPIRED` por petición.
- El caché y las sesiones asumen un solo proceso de mongoAPI; los scripts Lua no sirven en Redis Cluster. Las copias de producto pueden tener hasta `CACHE_TTL_PRODUCT` segundos de antigüedad si MongoDB se modifica por fuera de la API (las compras siempre leen MongoDB).
- En desarrollo las respuestas de error llevan stacktrace (rutas del equipo); en producción no. CORS abierto hasta definir `CORS_ORIGIN`.
- Con `AUDIT_ENABLED=false` las operaciones de auditoría no existen en la API pero siguen en `schema/api.graphql`.
- **Plan gratuito de Render:** el servicio duerme (~1 min para despertar) y AuraDB Free se pausa tras días sin uso.

---

## 14. Diagramas

Los diagramas están en `docs/diagramas/` (PNG) y se explican en [docs/PLAN-neo4j-scylladb.md](docs/PLAN-neo4j-scylladb.md), que también trae la fuente Mermaid del diagrama de secuencia integral.

| Diagrama | Qué muestra |
|---|---|
| [arquitectura.png](docs/diagramas/arquitectura.png) | Gateway, subgrafos, bases de datos y la cola de auditoría. |
| [grafo-rbac.png](docs/diagramas/grafo-rbac.png) | Modelo de Neo4j: herencia, permisos, navegación y alcance por sucursal. |
| [uml-login.png](docs/diagramas/uml-login.png) | Secuencia del login con MongoDB, Neo4j y Redis. |
| [uml-operaciones.png](docs/diagramas/uml-operaciones.png) | Menú dinámico y ajuste de inventario según permisos y sucursal. |
| [uml-auditoria.png](docs/diagramas/uml-auditoria.png) | Respuesta al cliente y persistencia de auditoría en paralelo (RabbitMQ → ScyllaDB). |

---

## 15. Apéndice: ejemplos de operaciones

Ejecutar en el gateway. Los ids deben sustituirse por los de la base actual. La mayoría de las operaciones requieren `Authorization: Bearer <token>` (en Apollo Sandbox, pestaña *Headers*).

**Iniciar sesión, renovar y cerrar:**

```graphql
mutation Login($input: LoginInput!) {
  login(input: $input) { token expiresIn refreshToken refreshExpiresIn user { id name role } access { role permissions } menu { title children { title path } } }
}
# Variables: { "input": { "email": "admin@carnyfrut.mx", "password": "Admin1234" } }

mutation Refresh($token: String!) {
  refreshToken(token: $token) { token expiresIn refreshToken refreshExpiresIn }
}
# Sin encabezado Authorization; guardar el par nuevo: el anterior ya no sirve.
```

`query { me { id name role } }` confirma la sesión; `mutation { logout }` la cierra; `mutation { logout(refreshToken: "…") }` además olvida el dispositivo; `mutation { logoutAllDevices }` cierra todas.

**Catálogo:**

```graphql
query Catalogo {
  products(limit: 20, offset: 0) {      # todas las sucursales activas; storeId: "ID_SUCURSAL" para una
    id name unit price effectivePrice activeDiscountPercent imageUrl stock
    store { id name } category { id name }
  }
  packages { id name price availableStock alaCarteTotal savings store { id name } items { quantity product { id name unit } } }
  stores { id name address { street city } deliveryFee freeDeliveryThreshold categories { id name } products(limit: 5) { id name price } }
  users(limit: 10) { id name addresses { id label street isDefault } } # solo users:manage
}
```

**Cotizar:**

```graphql
query Cotizar($input: QuoteInput!) {
  quoteOrder(input: $input) { mode subtotal discountTotal deliveryFee total items { type name quantity unitPrice discountPercent lineTotal } }
}
# Variables: { "input": { "mode": "PICKUP", "storeId": "ID_SUCURSAL",
#   "items": [ { "packageId": "ID_PAQUETE", "quantity": 1 }, { "productId": "ID_PRODUCTO", "quantity": 2 } ] } }
```

**Crear una orden** (persiste y descuenta stock):

```graphql
mutation Comprar($input: CreateOrderInput!) {
  createOrder(input: $input) { id number status subtotal discountTotal deliveryFee total items { type name quantity lineTotal contents { quantity product { name } } } }
}
# Variables: { "input": { "userId": "ID_USUARIO", "mode": "PICKUP", "storeId": "ID_SUCURSAL",
#   "idempotencyKey": "compra-ejemplo-001", "items": [ { "packageId": "ID_PAQUETE", "quantity": 1 } ] } }
```

**Carrito y pago** (token del cliente):

```graphql
mutation { addToCart(packageId: "ID_PAQUETE", quantity: 1) { itemCount } }

query Carrito {
  cart(mode: PICKUP) {
    items { type quantity available product { name } package { name } }
    unavailable { name reason availableQuantity }
    quote { quoteId expiresAt subtotal discountTotal deliveryFee total }
    quoteError
  }
}

mutation Pagar($input: CheckoutCartInput!) { checkoutCart(input: $input) { id number total status } }
# Variables: { "input": { "mode": "PICKUP", "quoteId": "QUOTE_ID_DEL_CARRITO", "idempotencyKey": "carrito-001" } }
```

Si un precio cambió entre la consulta y el pago, llega `PRICE_CHANGED` con `extensions.newQuote`; se repite `checkoutCart` con `newQuote.quoteId`.

**Imagen de un producto:** `updateProduct(id: $id, input: { imageUrl: "https://…" }) { id imageUrl }` (para paquetes, `updatePackage` con `PackageUpdateInput`).

**Reportes:**

```graphql
query Analitica($from: DateTime!, $to: DateTime!, $storeId: ID) {
  salesReport(from: $from, to: $to, storeId: $storeId) { storeId storeName type itemId name quantity revenue orderCount }
  packageComponentDemand(from: $from, to: $to, storeId: $storeId) { storeId storeName productId name quantityNeeded packagesSold inPackages }
}
# Variables: { "from": "2026-09-01T00:00:00.000Z", "to": "2026-09-30T23:59:59.999Z" }
```

**Bitácora** (token de ADMIN):

```graphql
query { auditEvents(category: SECURITY, type: "LOGIN_FAILED", limit: 20) { type actorId actor { name } reason ip occurredAt } }
query { auditByTarget(targetType: "Order", targetId: "ID_ORDEN") { type reason metadata occurredAt } }
query { auditSummary { category type total failures } }
```
