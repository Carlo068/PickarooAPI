# PickarooAPI

Backend GraphQL de Pickaroo, un **marketplace**: cada sucursal (`Store`) es un negocio independiente con su propio catálogo de productos y paquetes, su stock y su política de reparto; las categorías son globales y las comparten todas. La API administra el catálogo de cada sucursal, usuarios, listas de compra y pedidos con recogida o entrega a domicilio, siempre de una sola sucursal por carrito y por pedido. La implementación incluye datos de demostración de dos negocios: CARNYFRUT Centro (productos para carne asada y parrilladas) y Frutería La Huerta.

El componente principal es **`services/mongoAPI`**: contiene las reglas de negocio, los modelos documentales de MongoDB y las operaciones de la API. **Apollo Gateway** publica un punto de entrada unificado, **Redis Stack** guarda las sesiones de inicio de sesión (JWT), el carrito, la última ubicación del repartidor (`driver-location`) y una copia de lectura de productos y usuarios. **Neo4j** guarda el grafo de roles, permisos, sucursales del personal y menús (RBAC). Cada acción relevante se publica en **RabbitMQ** y **`services/auditAPI`** la persiste en **ScyllaDB** como bitácora de auditoría inmutable.


> **¿Vas a tomar el relevo del proyecto?** Empieza por [docs/handover/HANDOVER.md](docs/handover/HANDOVER.md): cómo levantar los tres repositorios (API, dashboard y app Android), las reglas de trabajo, el estado de cada tarea, lo que sigue y los problemas conocidos. El plan entre repositorios está en [docs/handover/WORKSPACE-PLAN.md](docs/handover/WORKSPACE-PLAN.md).

## 1. Arquitectura y componentes

```mermaid
flowchart LR
  Cliente[Cliente GraphQL] --> Gateway[Apollo Gateway\nlocalhost:4000]
  Gateway --> API[mongoAPI\nlocalhost:4001]
  API --> Dominio[Reglas de dominio\ndomain/entities.js]
  API --> Mongoose[Modelos Mongoose]
  Mongoose --> Mongo[(MongoDB\nDocker:27017)]
  API --> Redis[(Redis Stack\nDocker:6379)]
  API --> Neo4j[(Neo4j\nDocker:7687)]
  API -- eventos --> Rabbit[RabbitMQ\nDocker:5672]
  Rabbit --> Audit[auditAPI\nlocalhost:4003]
  Gateway --> Audit
  Audit --> Scylla[(ScyllaDB\nDocker:9042)]
```

| Componente | Responsabilidad |
|---|---|
| Apollo Gateway | Componer los subgrafos `pickaroo` y `auditoria`, y reenviarles el JWT, la IP y el User-Agent del cliente. |
| mongoAPI | Ejecutar consultas y mutaciones, coordinar validaciones, persistir documentos y publicar eventos. |
| Dominio | Encapsular reglas de productos, paquetes, inventario, precios, descuentos, entrega y estados de pedidos. |
| Mongoose | Definir tipos, restricciones, subdocumentos, referencias e índices de MongoDB. |
| MongoDB | Almacenar las colecciones del negocio y ejecutar los pipelines analíticos. |
| Redis Stack | Sesiones activas del JWT (con sus permisos), carrito, cotizaciones, la última ubicación del repartidor (`driver-location`) y caché de lectura (Redis OM) de productos y usuarios. |
| Neo4j | Roles, herencia de roles, permisos, sucursales asignadas al personal y menú de navegación (RBAC). |
| RabbitMQ | Cola durable `eventos-seguridad` con los eventos de auditoría y de seguridad que publica mongoAPI. |
| auditAPI | Consumir la cola, escribir la bitácora en ScyllaDB y exponer sus consultas (permiso `audit:view`). |
| ScyllaDB | Bitácora inmutable de seguridad, administración, catálogo y órdenes. |

El Gateway, mongoAPI y auditAPI son procesos Node.js ejecutados en el equipo anfitrión. El archivo Compose levanta MongoDB, RabbitMQ, Redis Stack, Neo4j y ScyllaDB, no los procesos Node.js.

El plan de diseño de roles y bitácora está en [docs/PLAN-neo4j-scylladb.md](docs/PLAN-neo4j-scylladb.md).

### Estructura del repositorio

```text
PickarooAPI/
├── README.md
├── .env.example                  configuración compartida de desarrollo
├── package.json
├── docker-compose.yml
├── render.yaml                   Blueprint de Render (sección 15)
├── schema/
│   └── api.graphql               esquema para clientes (generado, no editar)
├── scripts/
│   ├── package.json
│   ├── build-schema.js           npm run schema:build / schema:check
│   ├── build-rbac-script.js      npm run rbac:script / rbac:check
│   ├── init-rbac.cql             catálogo RBAC para cypher-shell (generado, no editar)
│   ├── start.js                  npm start: los tres procesos en producción
│   └── supervisor.js             arranca/detiene los procesos (si uno muere, sale con error)
├── test/
│   └── integration/              npm run test:integration (contra el Compose)
├── docs/
│   └── PLAN-neo4j-scylladb.md
├── gateway/
│   ├── package.json
│   ├── .env.example
│   ├── config.js                 puertos, subgrafos y CORS desde el entorno
│   └── index.js
└── services/
    ├── auditAPI/                 bitácora: RabbitMQ → ScyllaDB + consultas GraphQL
    │   ├── package.json
    │   ├── .env.example
    │   └── src/
    │       ├── index.js
    │       ├── schema.graphql
    │       ├── auth.js           JWT + sesión de Redis (permiso audit:view)
    │       ├── worker-auditoria.js worker de RabbitMQ → ScyllaDB
    │       ├── scylla-options.js opciones de conexión a ScyllaDB desde el entorno
    │       └── scylla.js         keyspace, tablas y consultas CQL
    └── mongoAPI/
        ├── package.json
        ├── .env.example
        └── src/
            ├── index.js
            ├── migrate.js        npm run migrate (migraciones sin arrancar la API)
            ├── auth.js
            ├── schema.graphql
            ├── domain/
            │   ├── entities.js
            │   ├── errors.js     catálogo de códigos de error y DomainError
            │   ├── access.js     roles, permisos, rutas, menús y reglas de acceso
            │   ├── refresh-tokens.js  forma, hash y vencimiento de los refresh tokens
            │   ├── driver-location.js  coordenadas válidas, punto guardado y su vista (ubicación del repartidor)
            │   └── migrations.js decisiones puras de las migraciones de datos
            └── infrastructure/
                ├── neo4j.js
                ├── migrations.js migraciones de datos (MongoDB)
                ├── rbac-graph.js catálogo RBAC en Neo4j (bootstrapRbac) y administración de roles
                ├── rbac.service.js  validarAccesoRuta y obtenerMenuUsuario (consultas de lectura)
                ├── events.js     productor de eventos de auditoría
                ├── format-error.js  errores de dominio/Mongoose → extensions.code
                ├── redis-om.js
                ├── entity-cache.js
                ├── cart-store.js
                ├── quote-store.js
                ├── refresh-store.js  refresh tokens en Redis (rotación y revocación atómicas, Lua)
                ├── location-store.js  última ubicación del repartidor en Redis (escritura atómica, Lua)
                ├── recent-orders.js
                ├── passwords.js
                ├── seed.js
                └── models/
                    ├── index.js
                    ├── helpers.js
                    ├── location.js
                    ├── user.js
                    ├── category.js
                    ├── product.js
                    ├── package.js
                    ├── store.js
                    ├── order.js
                    └── shopping-list.js
```

Los archivos `.env` son configuración local y están excluidos de Git. Para `npm start`, `npm run dev` y los comandos de cada workspace, copia `.env.example` a `.env` en la raíz: los tres procesos cargan ese archivo. Las variables ya presentes en el shell (incluidas las de Render) tienen prioridad. Las plantillas `.env.example` por servicio siguen disponibles para ejecuciones directas antiguas.

## 2. Responsabilidades de mongoAPI

### Contrato GraphQL: `src/schema.graphql`

El SDL define los tipos de salida, los inputs, los enums y las operaciones disponibles. Utiliza Apollo Federation 2.3 y declara entidades con `@key(fields: "id")` para `User`, `Category`, `Product`, `Package`, `Store` y `Order`.

El cliente puede solicitar los campos que necesita, incluyendo relaciones como la categoría de un producto o el contenido de un paquete. El esquema también incorpora:

- `DateTime`: fechas serializadas como cadenas ISO-8601.
- `ItemType`: `PRODUCT` y `PACKAGE`; indica qué referencia una partida. Se calcula, no se guarda.
- `Unit`: `UNIDAD`, `KG` y `LITRO`.
- `OrderMode`: `PICKUP` y `DELIVERY`.
- `UserRole`: `CUSTOMER`, `STAFF`, `DELIVERY`, `MANAGER`, `OWNER` y `ADMIN`.
- `OrderStatus`: estados del ciclo de vida del pedido.

Los importes se exponen como `Float` en **pesos mexicanos**, no como centavos enteros. Las cantidades de carrito, paquete y stock son enteros; por ejemplo, `quantity: 2` de un producto con `unit: KG` representa dos kilogramos. El contrato actual no admite `quantity: 0.5`.

### Dominio: `src/domain/entities.js`

La capa de dominio no importa Mongoose ni Apollo. Sus clases `Product` y `Package` (con el `storeId` de su sucursal) y sus funciones centralizan las siguientes reglas:

| Elemento | Función |
|---|---|
| `assertProductPersistable` | Exigir nombre válido, precio positivo y stock entero no negativo. |
| `assertPackagePersistable` | Exigir nombre, precio positivo y entre 2 y 40 productos distintos con cantidades enteras positivas. |
| `assertPackageSameStore` | Exigir que todos los productos de un paquete sean de su sucursal (`PACKAGE_STORE_MISMATCH`). |
| `linesStoreId` | Obtener la sucursal de una cotización u orden a partir de sus partidas (`MIXED_STORES`, `STORE_MISMATCH`, `ITEM_WITHOUT_STORE`). |
| `cartStoreId` / `assertCartAccepts` | Obtener la sucursal de un carrito y rechazar artículos de otra (`CART_STORE_MISMATCH`). |
| `Package.availableStock` | Calcular cuántos paquetes completos alcanzan con el stock de sus productos. |
| `Package.alaCarteTotal` / `savings` | Comparar el precio fijo del paquete con su contenido comprado por separado. |
| `stockDemand` | Sumar cuánto de cada producto consume una compra, sea suelto o dentro de paquetes. |
| `bestDiscountPercent` | Seleccionar el mayor porcentaje entre los descuentos vigentes. |
| `applyDiscount` | Calcular el precio unitario después del descuento. |
| `priceOrder` | Construir las partidas históricas, validar stock consolidado y calcular subtotal, descuento, envío y total. |
| `deliveryFee` | Determinar el costo de entrega según la sucursal de los artículos y su umbral de envío gratuito. |
| `assertTransition` | Validar cambios de estado del pedido. |
| `buildOrderNumber` | Generar un número con formato `PK-AAAAMMDD-SUFIJO`. |

`round2` y `sumMoney` redondean los importes a dos decimales usando `Number`. Este comportamiento es distinto del cálculo en centavos con aritmética entera de HITO1.

### Persistencia: `src/infrastructure/models/`

Hay un archivo por modelo (`user.js`, `category.js`, `product.js`, `package.js`, `store.js`, `order.js`, `shopping-list.js`). `helpers.js` reúne las funciones de definición compartidas (`text`, `money`, `integer`, `ref`, `choice`…), `location.js` define la ubicación reutilizada por usuarios, sucursales y órdenes, y `index.js` exporta los modelos y la lista `models`. El resto de la aplicación importa siempre desde `infrastructure/models/index.js`.

Los modelos invocan las reglas del dominio cuando corresponde y agregan validaciones de estructura: textos con límites y `trim`, cantidades enteras, mínimos numéricos, valores enumerados, fechas y arreglos acotados.

Todos los esquemas principales habilitan `timestamps`, que genera `createdAt` y `updatedAt`, y `optimisticConcurrency` para las operaciones de guardado de documentos. Esto no equivale a una transacción entre varias colecciones.

### Coordinación y arranque: `src/index.js`

El proceso del servicio realiza estas acciones:

1. Carga las variables de entorno y lee el SDL desde disco.
2. Espera la conexión con MongoDB antes de iniciar la API.
3. Ejecuta `syncIndexes()` para cada modelo. Los errores de índices se registran como advertencias y no detienen por sí mismos el arranque.
4. Ejecuta las migraciones de datos (idempotentes, ver "Migración al marketplace" en la sección 3). Un fallo se registra y no detiene el arranque.
5. Conecta con Redis (espera hasta 3 segundos; si no responde, sigue reintentando en segundo plano).
6. Conecta con Neo4j y crea/actualiza el catálogo RBAC y las sucursales; si no responde, reintenta cada 10 segundos.
7. Intenta conectar con RabbitMQ y declarar la cola de eventos.
8. Construye y publica el subgrafo con Apollo Server; el contexto de cada petición valida el JWT.
9. Si `SEED=true`, ejecuta la carga de demostración después de que el servidor empieza a escuchar (siempre después de las migraciones).

`syncIndexes()` puede crear o eliminar índices para alinearlos con los esquemas. El inicio del servicio no es, por tanto, una operación estrictamente de solo lectura sobre la base.

### Redis: caché de lectura y sesiones

MongoDB sigue siendo la fuente de verdad. Redis Stack (RedisJSON + RediSearch) se usa de dos formas:

| Uso | Claves | TTL | Archivo |
|---|---|---|---|
| Sesiones del JWT | `session:<jti>` (JSON: usuario, rol, permisos, sucursales) | `JWT_TTL_SECONDS` (3600) | `auth.js` |
| Índice de sesiones | `user:<userId>:sessions` (SET de `jti`) | igual que la sesión | `auth.js` |
| Refresh tokens | `refresh:<hash>` (JSON: `userId`, `familyId`, `createdAt`, `expiresAt`); `<hash>` es el SHA-256 del token, que nunca se guarda | `REFRESH_TTL_SECONDS` (30 días), completo en cada canje | `refresh-store.js` |
| Refresh tokens ya canjeados | `refresh:spent:<hash>` (JSON: `familyId`, `userId`) | `REFRESH_TTL_SECONDS` desde el canje (lo que le queda a la familia) | `refresh-store.js` |
| Ventana de gracia de un canje | `refresh:grace:<hash>` (JSON: `userId`, `familyId`, `jti`, `iat`, `nonce`); ni el token canjeado ni su sucesor | `REFRESH_REUSE_GRACE_SECONDS` (10 s) | `refresh-store.js` |
| Familia (un dispositivo) | `refresh-family:<familyId>` (hash del token vigente) y `refresh-family:<familyId>:sessions` (SET de `jti` que abrió la familia; cada canje quita hasta 10 de sesiones ya vencidas) | `REFRESH_TTL_SECONDS`, se renueva en cada canje | `refresh-store.js` |
| Índice de familias | `user:<userId>:refresh-families` (SET de `familyId`) | `REFRESH_TTL_SECONDS`, se renueva en cada login o canje | `refresh-store.js` |
| Caché de productos (Redis OM, JSON) | `Product:<id>` | 120 s (`CACHE_TTL_PRODUCT`) | `entity-cache.js` |
| Caché de usuarios (Redis OM, JSON) | `User:<id>` | 3600 s (`CACHE_TTL_USER`) | `entity-cache.js` |
| Carrito | `cart:<userId>` (HASH `p:<productId>` / `k:<packageId>` → cantidad; una sola sucursal, la de sus partidas) | 7 días, se renueva con cada cambio | `cart-store.js` |
| Cotizaciones | `quote:<uuid>` (JSON con partidas, envío y total) | 15 min | `quote-store.js` |
| Pedidos recientes | `user:<userId>:orders:recent` (LIST de ids, máx. 20) | 24 h | `recent-orders.js` |
| Límite de intentos de login | `auth-login:ip:<sha256>` y `auth-login:email:<sha256>` (contador de intentos fallidos; solo el hash de la IP o del correo normalizado) | `LOGIN_RATE_LIMIT_WINDOW_SECONDS` (600 s) desde el primer fallo | `login-rate-limit.js` |
| Ubicación del repartidor (`driver-location`) | `driver:loc:<orderId>` (JSON `{ lat, lng, at, seq }`: solo el último punto de la orden; `at` y `seq` con la hora de Redis) | `DRIVER_LOCATION_TTL_SECONDS` (600 s; de 1 a 86400), se renueva con cada punto guardado; se borra al entregar o cancelar | `location-store.js` |

#### Carrito y cotizaciones: precios que cambian y productos que desaparecen

- **El carrito no guarda precios**, solo ids y cantidades. Cada lectura (`cart`) lo contrasta con el catálogo actual de MongoDB (`reconcileCart` en el dominio). Un cambio de precio se ve al instante, y lo que ya no se puede comprar aparece en `unavailable` con su motivo (`DELETED`, `INACTIVE`, `OUT_OF_STOCK`, `INSUFFICIENT_STOCK`, `OTHER_STORE`) en lugar de cobrarse. Desactivar o borrar un producto no exige recorrer los carritos.
- **Un carrito es de una sola sucursal.** No se guarda aparte: es la de sus partidas (`Cart.store`, null si está vacío). `addToCart`, `setCartItemQuantity` y `addShoppingListToCart` rechazan artículos de otra sucursal con `CART_STORE_MISMATCH`; el cliente ofrece vaciar el carrito y agregar después. Las escrituras de carrito y el checkout usan un lease lock Redis por usuario para serializar validación y persistencia, y la lista se escribe como una sola transacción Redis. El argumento `storeId` de `cart` es solo una pista: si no es la sucursal del carrito, `STORE_MISMATCH`. Un carrito antiguo que ya mezclaba sucursales se reconcilia al leerlo; las demás aparecen en `unavailable` con `OTHER_STORE`.
- **Una cotización y una orden son de una sola sucursal**: la de sus artículos. `QuoteInput.storeId`, `CreateOrderInput.storeId` y `CheckoutCartInput.storeId` son pistas opcionales: si no coinciden, `STORE_MISMATCH` (`expectedStoreId`, `itemsStoreId`); artículos de varias sucursales, `MIXED_STORES` (`storeIds`). El costo de envío y el umbral de envío gratis son los de esa sucursal.
- **Una cotización no congela el precio**: es el total que el cliente vio. `quoteOrder` y `cart` devuelven `quoteId`. Si se manda en `createOrder` o `checkoutCart`, la compra se recalcula contra MongoDB y se compara (`assertQuoteStillValid`):
  - precios, descuentos, envío o total distintos → `PRICE_CHANGED`;
  - otros productos, cantidades, sucursal o modo → `QUOTE_MISMATCH`;
  - cotización vencida o ya usada → `QUOTE_EXPIRED`.

  En los tres casos el error trae `extensions.newQuote` (con su propio `quoteId`) para que el cliente confirme el total nuevo. Cada cotización se usa una sola vez. Sin `quoteId` la orden se cobra al precio actual, como antes.
- **`checkoutCart`** compra el carrito del usuario autenticado. Si alguna partida no está disponible se rechaza con `CART_HAS_UNAVAILABLE_ITEMS` (y la lista en `extensions.unavailable`); el carrito se vacía solo cuando la orden se creó.
- **Pedidos recientes** (`recentOrders`): Redis guarda solo los ids; estado e importes se leen de MongoDB. Si la lista no existe se reconstruye desde MongoDB, y una orden nueva entra al inicio solo si la lista ya existe (`LPUSHX`), así nunca queda incompleta.
- Sin Redis: el carrito responde `SERVICE_UNAVAILABLE`; `quoteOrder` sigue cotizando pero sin `quoteId`; `recentOrders` lee de MongoDB. Al reconectar se vacían los cachés y las listas de pedidos recientes, pero **no** los carritos ni las cotizaciones (son estado, no copias).

- **Lectura (cache-aside):** `product(id)`, `User`, `Order.user`, `ShoppingList.user`, `me` y los campos `product` de partidas y paquetes consultan primero Redis; si no está la copia, leen de MongoDB y la guardan con TTL. Los listados (`products`, `users`, `packages`…) van directo a MongoDB.
- **Escritura de productos:** cualquier cambio (`updateProduct`, `setProductStock`, descuentos…) y cada compra o cancelación que mueve el stock **borra** la copia. La siguiente lectura trae el dato nuevo.
- **Escritura de usuarios:** *write-through*. Tras guardar en MongoDB se escribe la copia ya actualizada.
- **Lo que decide un cobro nunca sale del caché.** `createOrder` y `quoteOrder` calculan precios, descuentos y stock contra MongoDB, así que un cambio de precio aplica de inmediato a las compras aunque alguna copia tardara en expirar.
- **Seguridad:** el `passwordHash` no se cachea (el campo es `select: false` y la vista que se guarda no lo incluye).
- **Redis caído:** las lecturas siguen funcionando desde MongoDB; `login`, `refreshToken`, `assignRole`, `assignUserToStore` y `removeUserFromStore` responden `SERVICE_UNAVAILABLE` (`service: SESSIONS`) y los tokens existentes dejan de aceptarse hasta que Redis vuelva (las sesiones no se pueden verificar). Si Redis se cae a mitad de un canje, de `logout` o de `logoutAllDevices`, la respuesta también es `SERVICE_UNAVAILABLE` (`SESSIONS`), no un error interno: el cliente conserva su refresh token y reintenta. Con Redis caído por completo, `reportDriverLocation` y `driverLocation` responden `UNAUTHENTICATED` (el contexto no puede verificar la sesión, como en cualquier otra operación autenticada); `SERVICE_UNAVAILABLE` con `service: LOCATION` aparece solo si Redis falla a mitad de esas operaciones (y en el campo `Order.driverLocation`). Entregar o cancelar una orden sigue funcionando: la ubicación se borra sin esperarla y, si no se pudo, al vencer su TTL. Al conectar (o reconectar) se vacían `Product:*` y `User:*` para no servir copias de cambios hechos mientras Redis o la app estaban caídos.
- `CACHE_DEBUG=true` imprime cada `HIT`, `MISS`, `SAVE` y `DEL`.

La interfaz **RedisInsight** (`http://localhost:8001`) permite inspeccionar estas claves.

### Autenticación: `src/auth.js`

Autenticación híbrida **JWT + sesión activa en Redis**:

1. `registerCustomer` crea una única identidad CUSTOMER asociada a un correo normalizado, pendiente de verificación. El correo es el único identificador de acceso compartido por web y Android. `verifyCustomerEmail` consume un token de un solo uso con hash SHA-256 y expiración. La entrega usa Resend (`RESEND_API_KEY`, `MAIL_FROM_EMAIL`); Render debe configurarlos como valores privados y `CUSTOMER_WEB_URL` define el sitio de confirmación. El endpoint de registro tiene límite por IP en Redis y devuelve la misma respuesta tanto si el correo ya existe como si no.
2. `requestPasswordRecovery(email)` conserva esa misma cuenta y devuelve `{ accepted: true }` para correos válidos aunque la cuenta no exista, esté inactiva, tenga el correo sin verificar, el envío falle o se alcance un límite. Solo una cuenta activa recibe correo en su dirección registrada. El token lleva 256 bits aleatorios, se guarda únicamente como SHA-256, vence en 30 minutos y una solicitud nueva invalida las anteriores. Redis limita solicitudes a 3 por hora por IP y por digest del correo; los intentos de canje, a 10 por hora por IP y 5 por hora por digest del token. `resetPassword(token, newPassword)` responde `true` solo al cambiar la contraseña y consumir el token; ante token inválido, vencido, usado o limitado devuelve `false`. El cambio conserva identidad, roles, permisos y sucursales, y revoca sesiones y familias de refresh. El correo es bilingüe y enlaza a `${CUSTOMER_WEB_URL}/reset-password#token=…` (por defecto `https://pickaroo-web.onrender.com`). El token viaja en el fragmento URL, que el navegador no envía al servidor.
3. Una recuperación fallida a mitad de la revocación mantiene activa la barrera de sesión durante la vigencia del enlace; el mismo flujo puede reintentarse con el token vigente o con un nuevo enlace. El login y el refresh se serializan por cuenta con las operaciones de recuperación, y las sesiones anteriores quedan bloqueadas mientras el cambio se completa. No se escribe el token ni la contraseña en logs o eventos.
4. `login(input: {email, password})` busca por correo normalizado, verifica la contraseña (scrypt, comparación en tiempo constante) y rechaza cuentas sin correo verificado. Luego lee de Neo4j el rol, los permisos efectivos y las sucursales del usuario. Firma un JWT HS256 con `sub`, `name`, `email`, `role` y un `jti` único, y guarda `session:<jti>` en Redis con esos permisos y el mismo TTL. Devuelve también `access`, `menu` y un **refresh token** (`refreshToken`, `refreshExpiresIn`).

Las cuentas anteriores a la verificación conservan su mismo `_id` y quedan habilitadas mediante `emailVerified: true` por defecto, sin crear identidades paralelas. El registro y el reenvío devuelven el mismo resultado aunque el correo ya exista. `requestCustomerEmailChange` conserva el correo actual hasta confirmar el nuevo. Los cambios de contraseña piden la actual y revocan todas las sesiones y familias de refresh.
5. Cada petición envía `Authorization: Bearer <token>`. El Gateway reenvía el encabezado al subgrafo, que valida la firma y la expiración **y** que `session:<jti>` siga existiendo. Los permisos salen de la sesión: una petición no consulta Neo4j.
6. `logout` borra `session:<jti>`: el token deja de servir al instante, aunque no haya expirado.

Correo inexistente, contraseña incorrecta y cuenta desactivada devuelven el mismo mensaje (`Credenciales inválidas.`); el motivo real queda en la bitácora.

**Límite de intentos de login (PIC-156, `domain/login-rate-limit.js`).** Antes de buscar la cuenta o verificar la contraseña, `login` reserva el intento en dos contadores de Redis: uno por IP del cliente (la que resuelve el Gateway con `TRUST_PROXY_HOPS`; `::ffff:a.b.c.d` cuenta como la IPv4 y una IPv6 por su /64) y otro por correo normalizado. Si alguno ya llegó a su límite responde `RATE_LIMITED` con `retryAfterSeconds` (lo que le queda a la ventana) sin tocar MongoDB. Un login correcto devuelve su intento, así que solo cuentan los fallidos: contraseña incorrecta, correo inexistente, correo sin verificar (también con la contraseña correcta) o cuenta desactivada. Un error del servidor antes de decidir (lock ocupado, recuperación en curso, MongoDB o Redis sin responder) también lo devuelve; uno al abrir la sesión, ya con la contraseña correcta, queda contado; los logins correctos de otros no bloquean a nadie y unos fallos por debajo del límite no impiden entrar. Correo registrado o no: mismo contador, mismo error y mismo momento del rechazo (antes de la búsqueda), sin enumeración. Revisar y reservar es un solo script Lua, así que muchas peticiones simultáneas no pasan la revisión antes de contar. Por omisión, 20 intentos fallidos por IP y 8 por correo en 10 minutos (`LOGIN_RATE_LIMIT_IP_MAX`, `LOGIN_RATE_LIMIT_EMAIL_MAX`, `LOGIN_RATE_LIMIT_WINDOW_SECONDS`; ventana fija desde el primer fallo). Como los demás límites de autenticación, falla cerrado: con un error de Redis responde `SERVICE_UNAVAILABLE` (`service: RATE_LIMIT`). Cada rechazo emite `LOGIN_RATE_LIMITED` sin el correo. El límite por correo también lo puede agotar otra persona: la cuenta queda bloqueada para login hasta que pase la ventana, o hasta que recupere su contraseña (`resetPassword`) o verifique su correo (`verifyCustomerEmail`), que borran el contador de ese correo.

#### Refresh tokens: seguir con la sesión sin pedir la contraseña

El token de acceso dura una hora (`JWT_TTL_SECONDS`). Para no pedir la contraseña cada hora, `login` entrega además un refresh token que dura 30 días (`REFRESH_TTL_SECONDS`). Es la credencial que la app Android guarda cifrada detrás de la huella (inicio de sesión biométrico) y que "Olvidar este dispositivo" revoca en el servidor.

- **Opaco y de un solo uso.** Son 256 bits en base64url (43 caracteres), no un JWT: no lleva datos y solo sirve contra Redis. El del login es aleatorio; el de cada canje se deriva del canjeado (ver "Ventana de gracia"). Redis guarda únicamente su SHA-256 (`refresh:<hash>`); las búsquedas y comparaciones son por hash. El token nunca se registra en consola ni en la bitácora ni se cachea.
- **Familia.** Cada `login` empieza una familia: un inicio de sesión en un dispositivo, la cadena de tokens que se rotan a partir de él. `refresh-family:<familyId>` apunta al token vigente y `refresh-family:<familyId>:sessions` lista los `jti` de las sesiones que abrió. `user:<userId>:refresh-families` indexa las familias del usuario.
- **Rotación.** `refreshToken(token)` es pública (no lleva `Authorization`). Con un token vigente lo consume, entrega otro de la misma familia con 30 días completos (no los que le quedaban al anterior) y abre una sesión nueva igual que `login`: rol, permisos y sucursales se releen de Neo4j y el menú también. El token de acceso anterior sigue sirviendo hasta que vence o se cierra su sesión. Se registra `TOKEN_REFRESHED` (`familyId`, `jti` nuevo).
- **Ventana de gracia (`REFRESH_REUSE_GRACE_SECONDS`, 10 s; 0 la desactiva).** En una red móvil la respuesta de un canje puede perderse después de que el servidor rotó, y dos partes de la app pueden canjear el mismo token a la vez. Durante la ventana, presentar el token recién canjeado devuelve **el mismo resultado** que obtuvo el canje ganador: el mismo refresh token sucesor, el mismo token de acceso y la misma sesión (no se emite otro). Se registra `TOKEN_REFRESHED` con `metadata.grace: true`. Solo aplica mientras el sucesor siga vigente: si ya se canjeó (el token presentado tiene dos rotaciones de atraso) o la familia se revocó, el caso sigue como se describe abajo.
  - *Cómo se reentrega sin guardar el sucesor.* El sucesor no es aleatorio puro: es `HMAC-SHA256(clave = token canjeado, nonce)`, con un nonce aleatorio de 256 bits. El mismo script Lua que rota escribe `refresh:grace:<hash del canjeado>` con lo mínimo para repetir el resultado (`userId`, `familyId`, el `jti` de la sesión, el `iat` de su JWT y el nonce), con TTL igual a la ventana. En el reintento el servidor recalcula el sucesor con el token presentado y el nonce, comprueba que siga siendo el vigente de la familia y vuelve a firmar el JWT con el mismo `jti` e `iat` (HS256 es determinista: sale el mismo token). Alternativa descartada: guardar el sucesor en claro durante la ventana; quien leyera Redis (RedisInsight, un volcado RDB) se llevaría un refresh token vigente.
  - *Compromiso.* Quien tenga el token canjeado puede obtener el sucesor durante la ventana: es exactamente lo que la ventana concede (el servidor no distingue al dueño que reintenta de un ladrón tan rápido). Fuera de ella el nonce ya no existe y el token canjeado no sirve para calcular nada; Redis solo tiene hashes y el nonce, que sin el token canjeado (que Redis no guarda) no sirve. Pasada la ventana, presentarlo es reutilización. Si el nombre o el correo del usuario cambian dentro de la ventana, el JWT reentregado lleva los datos nuevos (sigue siendo de la misma sesión). `expiresIn` y `refreshExpiresIn` repiten los del ganador, unos segundos más largos que lo que de verdad queda.
- **Detección de reutilización.** Al rotar, el hash del token consumido queda marcado como usado (`refresh:spent:<hash>`, con la vida que le queda a la familia). Si alguien presenta un token ya usado fuera de la ventana de gracia y su familia sigue viva, el original fue copiado: se revoca **toda la familia** (el token vigente y todas las sesiones que abrió, la del login incluida), se responde `REFRESH_TOKEN_REUSED` y se registra `REFRESH_REUSED` (`SECURITY`, actor = el usuario del token, `metadata.familyId`; nunca el token). Si la familia ya no existe (`logout(refreshToken)`, `logoutAllDevices`, un cambio de acceso o una reutilización anterior), no hay nada que proteger: la respuesta es `INVALID_REFRESH_TOKEN` y solo se registra `REFRESH_FAILED`, sin alerta de robo.
- **Atomicidad.** Comprobar y rotar es un script Lua en Redis (`infrastructure/refresh-store.js`): Redis lo ejecuta completo sin intercalar otros comandos. Si dos canjes del mismo token llegan a la vez, exactamente uno lo consume; el otro encuentra la marca de usado y, dentro de la ventana de gracia, recibe el mismo resultado que el ganador (sin la ventana contaría como reutilización). El token nuevo, la sesión nueva y el registro de gracia se escriben en el mismo script, así una revocación posterior siempre los alcanza. El script también quita del conjunto `refresh-family:<familyId>:sessions` (y de `user:<userId>:sessions`) hasta 10 `jti` cuyas sesiones ya vencieron, para que no crezca sin límite con un costo fijo por canje. `GETDEL` no bastaba (consume, pero la marca de usado se escribiría en otro paso y el perdedor podría leer "desconocido") y `WATCH/MULTI` exige una conexión aislada y reintentos. La revocación también es un script Lua. Los scripts arman claves a partir de lo que leen: sirven en el Redis de una instancia del Compose, no en Redis Cluster.
- **Token desconocido, vencido o revocado, de una familia que ya no existe, o cuenta desactivada:** `INVALID_REFRESH_TOKEN` (no se distingue a propósito, como `INVALID_CREDENTIALS`); el motivo real queda en la bitácora como `REFRESH_FAILED`.
- **Servicios caídos durante el canje:** sin Redis (o si falla a mitad), `SERVICE_UNAVAILABLE` con `service: SESSIONS`. Sin Neo4j la sesión nueva saldría sin permisos, así que el canje se rechaza **antes de rotar** con `SERVICE_UNAVAILABLE` y `service: RBAC` (se registra `RBAC_UNAVAILABLE`): el token sigue sin gastar y el cliente reintenta con el mismo. El `login` con Neo4j caído sí entra con permisos vacíos (ver "Neo4j caído").
- **Cerrar sesión en un dispositivo:** `logout(refreshToken: "…")` borra la sesión actual y, si el refresh token es del mismo usuario, revoca su familia completa (token y sesiones): es "Olvidar este dispositivo" y la salida total. Sirve el token vigente o uno ya canjeado de la familia (la familia se encuentra por la marca de usado), por si el cliente se quedó con el anterior. Un token ajeno o desconocido se ignora; `logout` sin argumento solo cierra la sesión actual y deja vivo el refresh token (la app lo conserva para entrar con la huella).
- **Cerrar sesión en todos los dispositivos:** `logoutAllDevices` (requiere sesión) revoca todas las familias y todas las sesiones del usuario y registra `SESSIONS_REVOKED` (`SECURITY`).
- **Cambios de acceso:** `assignRole`, `assignUserToStore` y `removeUserFromStore` revocan, además de las sesiones, todas las familias del usuario: un refresh no puede revivir los permisos anteriores. Ver "Cambios de acceso inmediatos" para lo que pasa si Redis no responde.

Qué esperar de `refreshToken`:

| Caso | Respuesta |
|---|---|
| Token vigente | `AuthPayload` nuevo (otro refresh token y otra sesión) |
| Reintento con el token recién canjeado, dentro de la ventana de gracia y con el sucesor sin canjear | El mismo `AuthPayload` que recibió el canje anterior |
| Token ya canjeado, fuera de la ventana (o con el sucesor ya canjeado), de una familia viva | `REFRESH_TOKEN_REUSED` (se revoca la familia) |
| Token ya canjeado de una familia revocada (cierre de sesión, cambio de acceso, reutilización anterior) | `INVALID_REFRESH_TOKEN` |
| Token desconocido, mal formado, vencido o revocado; cuenta desactivada | `INVALID_REFRESH_TOKEN` |
| Redis no disponible o falla a mitad del canje | `SERVICE_UNAVAILABLE`, `service: SESSIONS` (el token no se gasta, salvo que la rotación ya se haya hecho: entonces el reintento cae en la ventana de gracia) |
| Neo4j no disponible | `SERVICE_UNAVAILABLE`, `service: RBAC` (el token no se gasta) |

Qué deben hacer los clientes (Android y dashboard):

1. Guardar el refresh token de forma segura (Android: cifrado con Android Keystore; detrás de la huella si el usuario activó el inicio biométrico) y reemplazarlo por el nuevo después de **cada** canje: el anterior deja de servir al terminar la ventana de gracia y presentarlo después cierra la sesión del dispositivo.
2. Ante `UNAUTHENTICATED`, llamar a `refreshToken` una vez, guardar el par nuevo y reintentar la operación **una sola vez**.
3. Si el canje no recibe respuesta (tiempo agotado, red caída), reintentarlo **con el mismo token** cuanto antes: dentro de la ventana de gracia el servidor devuelve el mismo resultado.
4. Con `SERVICE_UNAVAILABLE` (`SESSIONS` o `RBAC`): **conservar el token** y reintentar con espera creciente (*backoff*). No borrar nada ni mandar al login.
5. Con `INVALID_REFRESH_TOKEN` o `REFRESH_TOKEN_REUSED`: **borrar el token** (y el de acceso) e ir al login con contraseña. Lo mismo si el reintento de la operación vuelve a dar `UNAUTHENTICATED`.
6. Compartir un solo canje entre las peticiones que reciban `UNAUTHENTICATED` a la vez. La ventana de gracia tolera un canje doble, pero no encadenar canjes: si una parte ya canjeó el sucesor, el token viejo cuenta como reutilización.

### Alta de tiendas: solicitud pública (`StoreApplication`)

Un comercio que quiere vender en Pickaroo llena una solicitud **pública, sin cuenta**. Nada se crea en Pickaroo (tienda, sucursales, usuarios) hasta que un ADMIN la aprueba (PIC-146). Los documentos (identificación, constancia fiscal, carátula bancaria, actas, permisos) se cargan aparte y son privados: ver "Documentos de la solicitud" más abajo.

1. `startStoreApplication(email)` envía un código de 6 dígitos (Resend, mismo proveedor que la recuperación de contraseña; una llave de idempotencia aleatoria por envío). El código se guarda en `store_application_verifications` solo como HMAC-SHA256 (subllave de `STORE_APPLICATION_ENCRYPTION_KEY`), vence en 15 minutos y admite 5 intentos. Mientras haya un código vigente, pedir otro antes de 60 s no genera ni envía nada (ni reinicia sus intentos); después, uno nuevo reemplaza al anterior. Siempre responde `{ accepted: true }` (también con un correo mal formado, bloqueado o si el envío falla); solo `RATE_LIMITED` lo interrumpe.
2. `verifyStoreApplicationEmail(email, code)` canjea el código (un solo uso) por un **token opaco** de 256 bits que vale 30 días; se guarda solo su SHA-256. El código se consume solo después de abrir la solicitud: si eso falla, sigue vigente. Sin código para ese correo responde `VERIFICATION_CODE_INVALID` (sin `attemptsRemaining`); con un código incorrecto, el mismo código con `attemptsRemaining`; con uno vencido o sin intentos, `VERIFICATION_CODE_EXPIRED`. **10 códigos incorrectos en 24 h bloquean el correo 24 h** (`RATE_LIMITED` con `retryAfterSeconds`; el código vigente se anula y `startStoreApplication` no envía otro). Hay **una solicitud abierta por correo** (índice único parcial `one_open_application_per_email`): volver a verificar retoma la misma y el token anterior deja de servir. El correo verificado es el del representante legal (futuro OWNER).
3. `saveStoreApplicationDraft(token, input)` guarda por partes y **solo valida lo que llega**, sobre lo ya guardado (así un código postal nuevo se compara con la entidad guardada). Reglas de mezcla: lo ausente se conserva; `null` (o un texto vacío) lo borra y nunca se guarda `null`; las secciones objeto (`company`, `legalRepresentative`, `bank`, `consents`) se mezclan campo por campo y sus hijos objeto (`fiscalAddress`, `incorporationDeed`, `idDocument`, `powerOfAttorney`) también, un nivel; las listas (`branches`, `employees`, `socialLinks`, `weeklySchedule`, `branchIndexes`) se reemplazan completas. Si cambian las sucursales, los empleados pierden los índices que ya no existen y la respuesta trae `warnings: [{ code: EMPLOYEE_BRANCHES_PRUNED, field }]`. Solo en `DRAFT` o `CHANGES_REQUESTED` (`APPLICATION_NOT_EDITABLE` en otro estado).
4. `submitStoreApplication(token)` exige todo lo obligatorio, documentos incluidos (`APPLICATION_INCOMPLETE` con la lista `fields`, p. ej. `documents.ID_FRONT` o `documents.SANITARY_PERMIT[0]`), la constancia fiscal emitida hace 90 días o menos (`VALIDATION_ERROR`, regla `DOCUMENT_EXPIRED`), revalida el formato y las reglas entre secciones (empleados en sucursales existentes, titular de la cuenta = razón social sin distinguir acentos ni mayúsculas), pasa a `SUBMITTED`, guarda la IP y el user-agent del envío y emite `STORE_APPLICATION_SUBMITTED` (categoría ADMIN, solo el id de la solicitud).
5. `storeApplicationStatus(token)` devuelve el estado, el historial con los motivos del revisor (`reason` del rechazo; `reasons: [{ section, field, message }]` de los cambios pedidos) y los datos con la CLABE y el número de identificación enmascarados (últimos 4).

Estados: `DRAFT → SUBMITTED → IN_REVIEW → CHANGES_REQUESTED → SUBMITTED … → APPROVED | REJECTED`. Cada cambio queda en `statusHistory` como `{ status, at, actorId, reason, reasons? }` (`actorId` null cuando actúa el solicitante; la API pública no lo expone, la del revisor sí, con su nombre). La revisión está en "Revisión y aprobación", más abajo.

Validaciones (`domain/mx-identifiers.js`, catálogos en `domain/mx-catalogs.js`): RFC de 12 (moral) o 13 (física) con fecha real y homoclave según el algoritmo del SAT, sin los genéricos `XAXX010101000`/`XEXX010101000`; régimen fiscal del catálogo c_RegimenFiscal aplicable al tipo de persona; código postal de 5 dígitos de la entidad indicada; CURP con dígito verificador y la misma fecha que `birthDate` (mayor de edad); CLABE de 18 dígitos con dígito de control 3-7-1 y clave de banco del catálogo de Banxico (la respuesta trae `resolvedBank`); teléfonos de 10 dígitos; hasta 20 sucursales (al menos 1 al enviar) y 50 empleados con roles MANAGER, STAFF o DELIVERY (nunca ADMIN ni OWNER, sin contraseñas, correos únicos y distintos del representante; DELIVERY con vehículo y, en moto o auto, licencia). Los cinco consentimientos (`privacyNotice`, `merchantTerms`, `truthfulnessDeclaration`, `documentVerification`, `employeeDataAuthorization`) deben estar aceptados en la versión vigente de `domain/legal-documents.js` (por ahora `draft-2026-12`; los textos llegan en PIC-150).

Datos sensibles: la CLABE y el número de identificación se guardan cifrados con AES-256-GCM (`STORE_APPLICATION_ENCRYPTION_KEY`) junto con sus últimos 4, con el formato `v1.<kid>.<iv>.<tag>.<cifrado>` (`kid`: primeros 8 hex del SHA-256 de la llave, para rotarla más adelante) y atados a su solicitud y su campo (AAD `<applicationId>:<campo>`): un valor copiado a otra solicitud u otro campo no se descifra. RFC y CURP no son secretos, pero no van a logs ni a la bitácora (la guardia `error-guard.test.js` exige mensajes y avisos fijos en estos módulos). Privacidad: el envío guarda en la solicitud la IP (`submittedFromIp`) y el user-agent (`submittedUserAgent`) de quien la envió, como constancia del consentimiento; son datos personales del solicitante, no salen por la API pública ni en la bitácora y deben mencionarse en el aviso de privacidad (PIC-150). Límites por hora (Redis, por IP y por correo), enfriamiento y bloqueo: ver `domain/store-application-config.js`, donde también están las decisiones de producto abiertas en PIC-150 (solo México, personas físicas y morales, CLABE obligatoria, repartidores como empleados).

Sin llave (`STORE_APPLICATION_ENCRYPTION_KEY` ausente o inválida) mongoAPI arranca, registra un error y las cinco operaciones responden `SERVICE_UNAVAILABLE` con `service: STORE_APPLICATION`. En desarrollo se puede usar una llave pública derivada con `STORE_APPLICATION_ALLOW_DEV_KEY=true` (nunca en producción; las pruebas de integración la activan).

#### Documentos de la solicitud (PIC-145)

Los documentos **nunca son públicos**: se guardan en Cloudinary con `type: "authenticated"` (solo se leen con una URL firmada) y un `public_id` aleatorio en `pickaroo/private/store-applications/`, sin relación con la solicitud ni con el nombre del archivo. La API nunca devuelve el `public_id` ni una URL al solicitante, y ni los logs ni la bitácora llevan `public_id`, URLs o nombres de archivo. Reglas en `domain/store-application-documents.js`; valores en `domain/store-application-config.js`.

| `kind` | Quién | Obligatorio |
|---|---|---|
| `TAX_STATUS_CERTIFICATE` (constancia de situación fiscal) | todos | sí, con `issuedOn` (fecha de emisión declarada, YYYY-MM-DD) de hace 90 días o menos al pedir la carga **y** al enviar |
| `ID_FRONT`, `ID_BACK` (identificación del representante) | todos | sí; el reverso es opcional si la identificación es `PASSPORT` |
| `BANK_STATEMENT` (carátula del estado de cuenta con la CLABE) | todos | sí |
| `INCORPORATION_DEED` (acta constitutiva), `POWER_OF_ATTORNEY` (poder notarial) | solo `MORAL` | sí |
| `SANITARY_PERMIT` | uno por sucursal (`branchIndex`) | sí |
| `BRANCH_ADDRESS_PROOF` (comprobante de domicilio de la sucursal) | uno por sucursal | no |

Flujo (solo en `DRAFT` o `CHANGES_REQUESTED`, con el token del borrador):

1. `requestStoreApplicationUpload(token, kind, branchIndex?, contentType, size, issuedOn?)` valida el destino (el documento aplica al tipo de persona y la sucursal existe: `VALIDATION_ERROR` con `DOCUMENT_NOT_APPLICABLE` o `INVALID_BRANCH_INDEX`), el tipo (`application/pdf`, `image/jpeg` o `image/png`: `INVALID_DOCUMENT_TYPE` con `allowed`) y el tamaño (1 byte a 10 MB: `DOCUMENT_TOO_LARGE` con `maxBytes`). Devuelve un permiso de carga de 10 minutos: `uploadUrl` y `fields` firmados (`public_id`, `type=authenticated`, `overwrite=false` y, en imágenes, `allowed_formats`). El cliente hace `POST multipart/form-data` a `uploadUrl` con los `fields` tal cual y el archivo en `file`. Los PDF se guardan como recurso `raw` (su `public_id` termina en `.pdf`); las imágenes, como `image`. Hay como máximo 10 cargas pendientes; las vencidas salen al pedir otra y pasan a `discardedAssets` (ver abajo).
2. `confirmStoreApplicationUpload(token, uploadId)` comprueba con la Admin API de Cloudinary que el archivo existe, es privado y tiene el `public_id`, el tipo de recurso, el formato y el tamaño exacto pedidos. La firma de carga no fija el tipo de recurso (va en la ruta, no en la firma), así que también se busca con el otro tipo: si aparece ahí es `TYPE_MISMATCH`. En los PDF el servidor lee los primeros 5 bytes con una URL firmada de 1 minuto y exige `%PDF-` (`CONTENT_MISMATCH`); en las imágenes basta el formato que detecta Cloudinary. Si todo coincide, el espacio queda `UPLOADED` (se guardan `public_id`, formato, `bytes`, `uploadedAt` y, en la constancia, `issuedOn`). Si el archivo aún no llega responde `UPLOAD_VERIFICATION_FAILED` con `reason: NOT_UPLOADED` y la carga sigue vigente (se puede confirmar otra vez hasta que venza); con cualquier otra razón (`TYPE_MISMATCH`, `FORMAT_MISMATCH`, `SIZE_MISMATCH`, `CONTENT_MISMATCH`) el archivo y la carga se descartan. Una carga inexistente, ya confirmada o vencida da `UPLOAD_NOT_FOUND`. Reemplazar un documento borra el archivo anterior.
3. `removeStoreApplicationDocument(token, kind, branchIndex?)` vuelve el espacio a `MISSING` y borra el archivo (sin documento cargado no hace nada).

Al guardar el borrador, los espacios que desaparecen (pasar a persona física, quitar sucursales) borran sus archivos y la respuesta trae un aviso por cada uno: `warnings: [{ code: DOCUMENTS_DROPPED, field: documents.INCORPORATION_DEED }]` (o `documents.SANITARY_PERMIT[1]`).

**Archivos descartados.** Todo archivo que la solicitud deja de usar (reemplazado, quitado, de un espacio que desaparece, de una carga vencida o rechazada) se anota en `discardedAssets` **en la misma escritura** que lo suelta, se borra enseguida si se puede (como `image` y como `raw`) y su entrada se quita con `$pull`. La firma de Cloudinary de una carga se acepta hasta 1 hora (límite de Cloudinary, no configurable) y alguien podría volver a subir el mismo `public_id` con ella; por eso la entrada lleva `notBefore` = firma del permiso + 65 minutos y se queda hasta entonces: la retención lo vuelve a borrar después. Un borrado que falla nunca rompe la operación. Límites por hora, por IP y por token (solo su hash): pedir una carga 120 / 60, confirmar 120 / 60, quitar 120 / 60.

**Sin Cloudinary** (`CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` o `CLOUDINARY_API_SECRET` ausentes) mongoAPI arranca con un aviso y las tres operaciones responden `SERVICE_UNAVAILABLE` con `service: STORE_APPLICATION_DOCUMENTS`; el resto del alta funciona, pero sin documentos no se puede enviar. Son las mismas credenciales de las imágenes del catálogo.

**Revisión (PIC-146).** `createStoreApplicationDocumentAccess({ StoreApplication, storage, emitEvent })` (`infrastructure/store-application-document-access.js`) da `signedDocumentUrl(application, kind, branchIndex, { actor, ctx })`: una URL de la API de descarga de Cloudinary, firmada, que vence en 5 minutos. Antes de devolverla guarda el registro de acceso (quién, cuándo, qué documento) en `documentAccessLog` de la solicitud (los 500 más recientes) y emite `STORE_APPLICATION_DOCUMENT_ACCESSED` (categoría ADMIN, sin URL ni `public_id`); si el registro no se puede guardar, no hay URL. No verifica permisos: quien la llame debe **releer la solicitud** de la base justo antes (no usar una copia vieja: el documento pudo reemplazarse o purgarse) y **comprobar el permiso del revisor** sobre esa solicitud; `actor` es el revisor ya autenticado. Así lo hace `storeApplicationDocumentUrl` ("Revisión y aprobación", abajo).

**Retención.** `npm run store-applications:purge-documents` borra de Cloudinary:

1. los archivos de las solicitudes `REJECTED` hace más de 90 días (fecha del rechazo en el historial) y de los borradores (`DRAFT`) sin cambios hace más de 30 días. Primero las **reclama** con una escritura condicionada a la revisión y al estado leídos (espacios a `MISSING`, cargas pendientes vacías, archivos a `discardedAssets`, `documentsPurgedAt`); si la solicitud se guardó o se envió en medio, no se borra nada de ella;
2. los `discardedAssets` de cualquier solicitud cuyo `notBefore` ya pasó; solo se quitan (`$pull`) los que se borraron, nunca se reescribe la lista;
3. los **huérfanos**: archivos de `pickaroo/private/store-applications/` (image y raw, `authenticated`) con más de 2 horas que ninguna solicitud referencia; por páginas de 500, hasta 10 páginas por tipo y 500 borrados por corrida.

Con `-- --dry-run` solo cuenta (sin Cloudinary no puede contar los huérfanos). Imprime solo conteos y termina con código 1 si algún borrado falló. Usa `MONGODB_URI` y `CLOUDINARY_*` del entorno.

Para agendarla en Render, crear aparte (no está en `render.yaml`) un **Cron Job** del mismo repositorio: *Build Command* `npm install`, *Command* `npm run store-applications:purge-documents`, *Schedule* p. ej. `0 9 * * *` (diario, 03:00 en Ciudad de México; Render usa UTC), con las variables `MONGODB_URI` (y `MONGODB_DATABASE` si aplica) y `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` del servicio web. Conviene una primera corrida con `-- --dry-run` para revisar los conteos. Los Cron Jobs de Render no son gratuitos.

#### Revisión y aprobación (PIC-146)

Un ADMIN revisa las solicitudes enviadas con el permiso `store_applications:review` (solo ADMIN; ruta web `/admin/solicitudes`, menú "Solicitudes de tiendas"). Sin sesión: `UNAUTHENTICATED`; sin el permiso: `FORBIDDEN` con `reason: PERMISSION_REQUIRED`. Reglas puras en `domain/store-application-review.js`; resolvers en `infrastructure/store-application-review-resolvers.js`.

- `storeApplications(status?, search?, limit, offset)` → `{ items, total }`: la cola, la más antigua enviada primero. Sin `status`, todas menos `DRAFT`. `search` (hasta 100 caracteres) busca sin distinguir mayúsculas en el nombre comercial, la razón social, el RFC y el correo del solicitante; el texto se **escapa** antes de usarlo como expresión regular (`.*` busca esos dos caracteres, no "todo"). `limit` de 1 a 100.
- `storeApplication(id)`: el detalle completo para decidir. La CLABE y el número de identificación salen enmascarados (últimos 4) con el banco de la CLABE (`resolvedBank`); nada cifrado ni el `public_id` de los documentos. El historial trae quién hizo cada cambio (`actorId`, `actorName`), los motivos y el revisor; `approval` el avance del alta; `warnings` avisos para decidir: `DOCUMENT_EXPIRED` (la constancia fiscal ya pasó de 90 días), `APPLICANT_HAS_ACCOUNT` y `EMPLOYEE_HAS_ACCOUNT` (el correo ya tiene cuenta), `RFC_ALREADY_APPROVED` (otra solicitud aprobada con el mismo RFC). Un id inexistente o mal formado: `APPLICATION_NOT_FOUND`.
- `pendingStoreApplicationsCount`: las `SUBMITTED` y las `IN_REVIEW` (esperan una decisión).
- `storeApplicationDocumentUrl(id, kind, branchIndex?)` → `{ url, expiresAt }`: **relee** la solicitud, comprueba el permiso y llama a `signedDocumentUrl` (arriba, "Revisión"): registro de acceso en la solicitud, evento `STORE_APPLICATION_DOCUMENT_ACCESSED` y URL firmada de 5 minutos. La URL no se guarda ni va a logs.

Transiciones (escritura condicionada a la revisión leída; si otra escritura gana, se relee y se valida contra el estado nuevo). Fuera de la tabla: `APPLICATION_INVALID_TRANSITION` con `from` y `to`.

| Mutación | Cambio | Además |
|---|---|---|
| `startStoreApplicationReview(id)` | `SUBMITTED → IN_REVIEW` | anota al revisor (`reviewerId`) |
| `requestStoreApplicationChanges(id, reasons)` | `IN_REVIEW → CHANGES_REQUESTED` | `reasons: [{ section, field?, message }]`, de 1 a 30 (`VALIDATION_ERROR` si no); quedan en el historial (el solicitante los ve en `storeApplicationStatus`) y se le envían por correo con la liga a `/registrar-tienda/estado`. La solicitud sigue abierta: el solicitante corrige y vuelve a enviar. |
| `rejectStoreApplication(id, reason)` | `IN_REVIEW → REJECTED` | motivo obligatorio; la solicitud se cierra (`isOpen: false`: el correo puede empezar otra) y se le avisa por correo |
| `approveStoreApplication(id)` | `IN_REVIEW → APPROVED` | se cierra y se da de alta la tienda (abajo) |

Los correos al solicitante (`infrastructure/store-application-review-email-templates.js`, solo en español por ahora) no se esperan para responder bien: si fallan queda un aviso en el log y el cambio sigue hecho. Eventos (categoría `ADMIN`, solo ids; el revisor es el actor): `STORE_APPLICATION_REVIEW_STARTED`, `STORE_APPLICATION_CHANGES_REQUESTED`, `STORE_APPLICATION_REJECTED`, `STORE_APPLICATION_APPROVED` y `STORE_PROVISIONED`.

**Alta al aprobar** (`infrastructure/store-application-provisioning.js`):

1. Una `Store` por sucursal de la solicitud, **inactiva** (`isActive: false`) hasta que el OWNER termine de configurarla: nombre `"<nombre comercial> - <sucursal>"`, dirección, teléfono, horario (texto y `pickupConfig.hours`, con la zona horaria de su entidad), costo de envío y envío gratis. Los datos fiscales (RFC, régimen, razón social) y bancarios **no se copian**: la sucursal apunta a la solicitud con `applicationId` (y `branchIndex`). La CLABE descifrada nunca sale de la solicitud (los pagos a tiendas son trabajo futuro).
2. El **OWNER**: si el correo verificado del representante no tiene cuenta, una nueva con `emailVerified: true` (el correo se verificó con el código), **sin contraseña** (no puede iniciar sesión hasta elegirla con su invitación) y rol `OWNER`; en Neo4j `HAS_ROLE OWNER`, `OWNS` y `WORKS_AT` en cada sucursal. Si el correo ya tiene cuenta, no se duplica ni se le cambia el rol: su invitación le sumará el rol y las sucursales al aceptarla (PIC-149), y la respuesta lo dice en `notices` (`OWNER_EXISTING_ACCOUNT`).
3. Una **invitación** (`store_invitations`) para el OWNER y una por empleado: `{ applicationId, kind, email, role, storeIds, tokenHash, expiresAt (7 días), status: PENDING }`, más el nombre, el teléfono y, en repartidores, vehículo y licencia. Un empleado cuyo correo ya tiene cuenta queda con `existingAccount: true` y `userId` (notice `EMPLOYEE_EXISTING_ACCOUNT`). La liga es `<CUSTOMER_WEB_URL>/invitacion/<token>`; el token es de 256 bits y solo se guarda su SHA-256. Aceptarla (elegir la contraseña, o sumar el rol y las sucursales) y reenviarla: "Invitaciones de la tienda", abajo.
4. Los correos: la aprobación al OWNER (con su liga) y la invitación a cada empleado.

La respuesta (`StoreApprovalResult`) trae `storeIds`, `ownerUserId`, `provisioningComplete` y `notices` (`OWNER_EXISTING_ACCOUNT`, `EMPLOYEE_EXISTING_ACCOUNT`, `EMAIL_DELIVERY_FAILED`).

**Idempotencia y todo o nada.** El reclamo (`IN_REVIEW → APPROVED`) guarda en la solicitud el registro `approval` con los ids de las sucursales y del OWNER **fijados de antemano**, así cualquier reintento crea exactamente lo mismo (además, `stores` tiene el índice único parcial `one_store_per_application_branch` y `store_invitations` `one_invitation_per_application_email`). Si el despliegue admite transacciones (réplica o mongos, como Atlas; se detecta con `hello`, `infrastructure/mongo-transaction.js`), el reclamo, las sucursales, el OWNER y las invitaciones se confirman en una sola transacción o no se aplica nada. Con un MongoDB suelto (el de `docker-compose`) no hay transacción: el reclamo va primero y cada paso crea solo lo que falta; si algo falla, la solicitud queda `APPROVED` con `approval.complete: false` y **volver a llamar `approveStoreApplication` retoma** desde ahí. Neo4j va siempre fuera de la transacción: si no responde, la mutación devuelve `SERVICE_UNAVAILABLE` (`service: RBAC`) y el reintento lo completa. Sobre una solicitud ya aprobada y completa, `approveStoreApplication` devuelve el mismo resultado sin crear nada (solo vuelve a intentar los correos que hayan fallado). `STORE_PROVISIONED` se emite una sola vez, al completar.

**Correos que fallan.** Un envío fallido no deshace la aprobación: queda en la invitación (`emailStatus: FAILED`, `emailAttempts`, `emailError` con el código) y en `notices` (`EMAIL_DELIVERY_FAILED`). `npm run resend:store-invitations` (`src/resend-store-invitations.js`) reenvía las `FAILED` y las `PENDING` que llevan más de 10 minutos sin intento (el proceso cayó entre crear y enviar), hasta 10 intentos por invitación. Cada envío genera un **token nuevo** con una escritura condicionada al anterior (de dos envíos simultáneos de la misma invitación solo sale uno) y renueva los 7 días. Imprime solo conteos y termina con código 1 si algún envío falló; usa `MONGODB_URI`, `RESEND_API_KEY` y `MAIL_FROM_EMAIL`. En Render se agenda como Cron Job, igual que la retención (p. ej. cada hora).

#### Invitaciones de la tienda (PIC-149)

Cada invitado recibe la liga `/invitacion/<token>` (token de un solo uso, 256 bits, solo su SHA-256 en `store_invitations`; vence a los 7 días de su último envío; mismo mecanismo que la recuperación de contraseña de PIC-141). Reglas puras en `domain/store-invitations.js`; resolvers en `infrastructure/store-invitation-resolvers.js`. La aceptación confía en el **token** y en que el **correo de la cuenta** sea el de la invitación; nunca en `invitation.userId` (puede apuntar a una cuenta que ya no existe).

- `storeInvitation(token)` (público, 30 por hora por IP) → `StoreInvitationPreview`: `kind`, `role`, `email`, `name` (para precargar), `tradeName`, `stores [{ id, name }]`, `accountExists`, `privacyNoticeRequired` / `privacyNoticeVersion` (empleados: aviso de privacidad para empleados, `EMPLOYEE_PRIVACY_NOTICE` en `domain/legal-documents.js`) y `expiresAt`.
- `acceptStoreInvitation(input: { token, name, password, privacyNotice })` (público; 10 por hora por IP y 5 por token, este contado después de validar los datos para que un error de dedo no gaste los intentos) → `AuthPayload`, igual que `login`. Para un correo **sin cuenta con contraseña**: sin cuenta (se crea), un registro sin verificar (se toma: la liga prueba el correo y la contraseña anterior deja de servir) o el OWNER sin contraseña que creó la aprobación. Contraseña con las reglas del registro (`PASSWORD_TOO_SHORT` / `PASSWORD_TOO_LONG`), nombre de 1 a 120 caracteres, y en empleados el aviso vigente (`VALIDATION_ERROR` con `privacyNotice: REQUIRED | LEGAL_VERSION_MISMATCH`). Marca el correo verificado. Si el correo ya tiene cuenta con contraseña (o desactivada, aunque no esté verificada: una liga nunca reactiva una cuenta): `INVITATION_ACCOUNT_EXISTS`.
- `acceptStoreInvitationForAccount(token, privacyNotice?)` (con sesión) → `AuthPayload`: la cuenta de la sesión debe tener (en la base) el correo de la invitación (`INVITATION_EMAIL_MISMATCH`); solo suma el rol y las sucursales. Revoca las sesiones y los refresh tokens anteriores de la cuenta (cambió su acceso) y devuelve una sesión nueva.
- `storeInvitations(storeId)` → `[StoreInvitation]` (sin token): el OWNER de esa sucursal o un ADMIN (`FORBIDDEN` `STORE_NOT_ASSIGNED`). Al OWNER, `storeIds` solo le muestra sus sucursales.
- `reissueStoreInvitation(id)` → `StoreInvitation`: reenvía una `PENDING`, vencida o no, con un **token nuevo** y 7 días más (`createStoreInvitationDelivery().reissue`, escritura condicionada al token anterior): el anterior responde `INVITATION_NOT_FOUND`. Suma a `emailAttempts` (el tope de 10 de los reenvíos automáticos sigue valiendo) y a `reissueCount`. Un ADMIN (`store_applications:review`) cualquiera; el OWNER, las de empleados cuyas sucursales son todas suyas (`STORE_NOT_ASSIGNED`); la del OWNER, solo un ADMIN (`PERMISSION_REQUIRED`). Aceptada: `INVITATION_USED`. Un correo que falla no es error (`emailStatus: FAILED`). 30 por hora por usuario y 3 por hora por invitación. Un ADMIN también puede reenviar una `ACCEPTED` sin `completedAt` reclamada hace más de 10 minutos (el proceso cayó entre el reclamo y la cuenta): vuelve a `PENDING` con un token nuevo.

**Rol y sucursales.** Como el alta: OWNER → `OWNS` y `WORKS_AT` en cada sucursal, pero **sin quitarle una sucursal a otro dueño** (`addStoreOwnerIfUnowned`: si un ADMIN la transfirió mientras la invitación esperaba, `INVITATION_STORE_OWNER_CHANGED` con `storeId`, revisado antes de escribir la contraseña y otra vez en la escritura de Neo4j; la invitación sigue `PENDING`); empleado → su rol y `WORKS_AT` (`assignStoreStaffRole`); el espejo del rol en Mongo. El rol de una cuenta es global, así que solo se acepta si la cuenta es cliente (o nueva) o ya tiene ese mismo rol; si no, `INVITATION_ROLE_CONFLICT` (`currentRole`, `role`): un ADMIN no se degrada y el personal de otra tienda no cambia de rol en sucursales cuyo dueño no lo decidió.

**Un solo uso y fallos.** La aceptación reclama la invitación (`PENDING → ACCEPTED`, `acceptedAt`, `acceptedUserId`) con una escritura condicionada al token, al estado y a la fecha: de dos aceptaciones simultáneas gana una y la otra recibe `INVITATION_USED`. El reclamo y la cuenta van en una transacción si el despliegue la admite; sin ella, si la cuenta no se puede guardar el reclamo se devuelve. Sin Neo4j la aceptación responde `SERVICE_UNAVAILABLE` (`RBAC`) antes de gastar nada; si Neo4j falla después del reclamo, la invitación queda `ACCEPTED` sin `completedAt` y **la misma cuenta la retoma** (mismo token y contraseña, o con su sesión); cualquier otro intento recibe `INVITATION_USED`. Repetir una ya completada hace menos de 10 minutos (doble envío del formulario) con la misma cuenta devuelve otra sesión sin revocar la primera: solo la llamada que completa revoca las sesiones anteriores. Al retomar se revisan otra vez la cuenta (verificada y activa), las compuertas de Redis del login (cambio de contraseña a medias, cuenta desactivada) y el choque de roles. Si el token cambió en medio (reenvío), la aceptación responde `INVITATION_NOT_FOUND`.

Eventos (sin correo, nombre ni token): `STORE_INVITATION_ACCEPTED` (`SECURITY`; ids, rol, sucursales y `newAccount`), `STORE_INVITATION_ACCEPT_FAILED` (`SECURITY`; solo el `code`) y `STORE_INVITATION_REISSUED` (`ADMIN`; ids, el actor es quien reenvía); la sesión nueva emite `LOGIN_SUCCESS` como el login.

### Pagos con Stripe Connect: cuenta de cada sucursal (PIC-165)

Cada sucursal cobra con su propia **cuenta conectada** de Stripe (Accounts v2). La plataforma cobra con cargos de destino (PIC-166, sección siguiente), así que la cuenta solo **recibe transferencias** (configuración `recipient`, capacidad `stripe_balance.stripe_transfers`) y Pickaroo paga las comisiones y asume las pérdidas (`fees_collector` y `losses_collector` = `application`). Panel `express`, país `mx`, moneda `mxn`; sin configuración `merchant`, sin `card_payments` y nunca el `type` de las cuentas v1. La versión de la API la fija el SDK (`stripe` 23.x, `2026-11-18.endive`).

| Operación | Quién | Qué hace |
|---|---|---|
| `storePaymentAccount(storeId)` | el OWNER de la sucursal o `stores:manage` | Estado guardado, sin llamar a Stripe (funciona sin Stripe configurado). |
| `createStorePaymentOnboardingSession(storeId)` | **solo** el OWNER de la sucursal | Crea la cuenta si aún no existe y abre una sesión de los componentes incrustados (`account_onboarding`, `notification_banner`, `account_management`, `payouts` y `payments`, este sin reembolsos, disputas ni capturas: los maneja la plataforma). Devuelve `clientSecret`, `publishableKey` y `expiresAt`. |
| `createStorePaymentDashboardLink(storeId)` | **solo** el OWNER de la sucursal | Liga al panel Express (`v2.core.accountLinks`, caso `account_dashboard`); si vence, Stripe regresa a `CUSTOMER_WEB_URL` + `/sucursal/pagos` (la página llega en PIC-167). Sin cuenta: `PAYMENT_ACCOUNT_REQUIRED`. |
| `refreshStorePaymentAccount(storeId)` | el OWNER de la sucursal o `stores:manage` | Relee la cuenta en Stripe y guarda su estado. |

- **Autorización:** la sesión y la liga dan acceso a la identidad y a los datos bancarios del negocio, así que ni ADMIN las abre (`FORBIDDEN`, `STORE_NOT_ASSIGNED`). Se comprueba antes de buscar la sucursal, que no necesita estar activa. Si la sucursal cambió de dueño, el nuevo no continúa la cuenta del anterior: `PAYMENT_ACCOUNT_OWNER_CHANGED`. Todavía no hay herramienta para reiniciarla: requiere intervención manual en la base. Un registro pendiente (sin cuenta) del anterior sí se descarta.
- **Una cuenta por sucursal y modo** (colección `store_payment_accounts`, índice único `{ storeId, livemode }` y único parcial en `stripeAccountId`). Bajo un lock de Redis por sucursal se guarda primero un registro pendiente con una `creationKey` aleatoria y los parámetros congelados (correo del propietario, nombre de la sucursal); luego se crea la cuenta con esa `creationKey` como `idempotencyKey`, así que un reintento tras un corte o un timeout recibe la misma cuenta. Ante un rechazo definitivo de Stripe (4xx salvo 409 y 429) el registro pendiente se borra y el siguiente intento usa otra llave; ante red, 5xx o 429 se conserva. Los registros se leen siempre por el modo de la llave: una cuenta de pruebas nunca se reusa en producción.
- **Estado:** `transfersStatus` y `payoutsStatus` (`ACTIVE`, `PENDING`, `RESTRICTED`, `REJECTED`, `UNSUPPORTED`) salen de `configuration.recipient.capabilities.stripe_balance`; `requirementsDue` es `requirements.summary.minimum_deadline.status` en `currently_due` o `past_due`; `cardPaymentsEnabled` = pagos configurados, transferencias activas y cuenta abierta. Nunca se exponen el id de la cuenta en Stripe, el correo de contacto ni la `creationKey`.
- **Errores de Stripe:** nunca llegan al cliente: `SERVICE_UNAVAILABLE` con `service: PAYMENTS`; el registro guarda solo `type`, `code`, `status` y `requestId`.
- **Bitácora:** `STORE_PAYMENT_ACCOUNT_CREATED` y `STORE_PAYMENT_CAPABILITY_CHANGED` (categoría ADMIN; solo ids y estados).

**Variables** (raíz `.env` o el panel de Render):

| Variable | Notas |
|---|---|
| `SECRET_STRIPE_KEY` | `sk_test_…` / `sk_live_…` (o restringida `rk_…`). Sin ella mongoAPI arranca con un aviso y las mutaciones de pagos responden `SERVICE_UNAVAILABLE` (`PAYMENTS`); el estado se sigue consultando. Mal formada, o live con `NODE_ENV` distinto de `production`, cuenta como no configurada (con un error en el registro, nunca la llave). El modo (`livemode`) sale de esta llave. |
| `PUBLISHABLE_STRIPE_KEY` | `pk_…` del **mismo modo** que la secreta; si no, el onboarding responde `SERVICE_UNAVAILABLE`. |
| `STRIPE_ACCOUNTS_WEBHOOK_SECRET` | `whsec_…` del destino de eventos de las cuentas. Sin él no arranca el receptor de webhooks (el estado se actualiza solo con `refreshStorePaymentAccount`). |
| `PORT_WEBHOOKS` | Puerto del receptor de mongoAPI (4002), solo en `127.0.0.1`. El Gateway reenvía a `WEBHOOKS_MONGO_URL` (por omisión `http://127.0.0.1:${PORT_WEBHOOKS}`). |

**Webhook.** mongoAPI escucha en `127.0.0.1:PORT_WEBHOOKS` (solo con la llave secreta y el secreto de firma; si no puede escuchar lo registra y la API sigue) y el Gateway publica `POST /webhooks/stripe/accounts`: reenvía los bytes exactos con `content-type` y `stripe-signature`, devuelve el estado de mongoAPI y, si no responde, 503 para que Stripe reintente. La firma se verifica con `stripe.parseEventNotification` (eventos *thin* v2): firma inválida 400; tipo que no interesa o cuenta desconocida 200; fallo al procesar 500. Cada evento solo avisa: se relee la cuenta y se guarda su estado actual, así que los duplicados y el desorden no hacen daño. Configuración en el Dashboard de Stripe:

1. **Antes de la primera cuenta**, en el perfil de la plataforma de Connect (*Platform profile*), aceptar la responsabilidad por las pérdidas de las cuentas conectadas (*loss liability*): las cuentas se crean con `losses_collector: application`.
2. Crear un destino de eventos (*Workbench → Event destinations*) con alcance **"Your account"**, formato de evento **thin**, tipo webhook y URL `https://<api>/webhooks/stripe/accounts` (la URL pública del Gateway).
3. Suscribir: `v2.core.account[requirements].updated`, `v2.core.account[configuration.recipient].capability_status_updated`, `v2.core.account[configuration.recipient].updated`, `v2.core.account.updated` y `v2.core.account.closed`.
4. Copiar su secreto de firma a `STRIPE_ACCOUNTS_WEBHOOK_SECRET`. En local, la CLI de Stripe puede reenviar los eventos thin a `localhost:4000/webhooks/stripe/accounts`; usa entonces el secreto que imprime la CLI.

### Pagos con tarjeta de las órdenes (PIC-166)

El cliente elige `paymentMethod` en `createOrder` / `checkoutCart`: `CASH` (por omisión, en efectivo al recibir, como siempre) o `CARD`. Con tarjeta la plataforma cobra un **cargo de destino** (`transfer_data.destination` = la cuenta conectada de la sucursal) en **MXN**, **sin** `application_fee_amount` (la comisión sale de la herramienta de precios de la plataforma), **sin** `on_behalf_of` (plataforma y sucursales en México), **sin** `payment_method_types` (métodos dinámicos del Dashboard), sin meses sin intereses (`installments.enabled: false`) y con **retención** (`capture_method: manual`): se autoriza al comprar y se cobra cuando la sucursal confirma. El id de la orden va en `metadata` (`orderId`, `orderNumber`, `storeId`) y cada llamada que mueve dinero lleva una llave de idempotencia por orden y operación (`order-<id>-<op>`). Stripe repite durante 24 h la respuesta de una llave, también un rechazo: tras un rechazo definitivo del cobro o del reembolso (p. ej. saldo insuficiente en la cuenta de la sucursal) se cuenta un intento y el siguiente usa `order-<id>-<op>-<n>`. Cada petición a Stripe tiene 15 s y un reintento de red, y el lock de la orden dura 3 min, así que no vence a la mitad de una operación. Los pesos se convierten a centavos en un solo lugar (`toCentavos`, `domain/order-payment.js`). Los ids de Stripe nunca salen de la API.

**Al comprar con `CARD`** (antes de apartar nada): el total debe ser al menos 10 MXN (mínimo de Stripe) y la sucursal debe tener su cuenta lista (`cardPaymentsEnabled`) y abierta por su **propietario actual**; si no, `CARD_PAYMENTS_UNAVAILABLE` con `reason` `BELOW_MINIMUM` (con `minimumAmount`), `ACCOUNT_NOT_READY` u `OWNER_CHANGED`. Sin Stripe configurado: `SERVICE_UNAVAILABLE` (`PAYMENTS`). La orden nace `PENDING` con `paymentStatus: REQUIRES_PAYMENT`, **aparta stock y turno** y tiene 31 minutos para pagarse (`paymentExpiresAt`). Mientras no se autorice (y si se abandona) **solo la ve su cliente**: no aparece en las colas ni en los reportes de la sucursal, ni a ADMIN, y nadie más que su cliente cambia su estado.

| `cardFlow` | Cliente | Cómo paga |
|---|---|---|
| `HOSTED_CHECKOUT` (por omisión) | web | La respuesta trae `checkoutUrl`: página de pago de Stripe (Checkout Session, `mode: payment`, vence con la orden). Regresa a `CUSTOMER_WEB_URL` + `/mis-pedidos/<id>?pago=completado&session_id=…` o `?pago=cancelado`. Si Stripe no crea la sesión, la orden se abandona y se cancela (repone stock y turno) y responde `SERVICE_UNAVAILABLE`. Si la respuesta se perdió antes de crear la sesión, repetir con la misma `idempotencyKey` la crea; si para entonces faltan menos de 30 min del plazo (Stripe lo exige desde la llamada), el plazo de la orden y su apartado se amplían 31 min desde ese momento. |
| `PAYMENT_SHEET` | Android | Después de crear la orden, `createOrderPaymentSheet(orderId)` crea (una vez; repetirla devuelve el mismo) el PaymentIntent y devuelve `clientSecret`, `publishableKey` y `expiresAt` para PaymentSheet. Sin Customer ni llave efímera: no se guardan tarjetas. Solo el cliente de la orden (`FORBIDDEN` `NOT_RESOURCE_OWNER`); fuera de plazo, ya pagada o de otro flujo: `ORDER_NOT_AWAITING_PAYMENT`. |

`checkoutCart` con tarjeta **no vacía el carrito** al crear la orden: cuando la tarjeta se autoriza salen del carrito, una sola vez, **solo los artículos de la orden** (por artículo y cantidad); lo que el cliente agregó después se queda. **Repetir la compra** (misma `idempotencyKey`) de una orden con tarjeta que ya no se puede pagar (abandonada, cancelada antes de pagar o fuera de plazo) responde `ORDER_NOT_AWAITING_PAYMENT`: el cliente compra de nuevo con otra llave. `Store.acceptsCardPayments` dice si ofrecer tarjeta (cuenta lista; el cambio de propietario se revisa al comprar).

**Estados de pago** (`Order.paymentStatus`; las órdenes anteriores leen `CASH` / `NOT_REQUIRED`):

| Estado | Qué pasó | Cómo se llega |
|---|---|---|
| `NOT_REQUIRED` | Efectivo. | — |
| `REQUIRES_PAYMENT` | Tarjeta sin autorizar; oculta a la sucursal. | Al crear la orden. |
| `AUTHORIZED` | Retención hecha; la sucursal ya la ve. | Webhook (`checkout.session.completed`, `payment_intent.amount_capturable_updated`) o el barrido. |
| `CAPTURED` | Cobrada. | La sucursal confirma (`PENDING → CONFIRMED`). |
| `CANCELED` | Retención liberada. | Se canceló antes de confirmar, o la retención venció en Stripe (`payment_intent.canceled`: la orden se cancela). |
| `ABANDONED` | Nunca se autorizó; la orden queda cancelada y oculta a la sucursal. | Venció el plazo (`checkout.session.expired`, el barrido) o el cliente canceló antes de pagar. Si paga tarde, esa retención se libera. |
| `REFUNDED` | Reembolsada completa. | Cancelada después de cobrar, o reembolsada en el Dashboard (`charge.refunded`). |
| `DISPUTED` | El cliente abrió una disputa. | `charge.dispute.created`. |

**Cambios de estado de la orden con tarjeta** (bajo un lock de Redis por orden; primero el dinero, luego el estado):

- **Confirmar** (`PENDING → CONFIRMED`) cobra la retención. Si no se cobra, la orden **no** se confirma: `PAYMENT_NOT_AUTHORIZED` (sin autorizar), `PAYMENT_CAPTURE_FAILED` con `reason` `AUTHORIZATION_EXPIRED` (la retención ya no existe: la orden se cancela sola) o `DECLINED`, o `SERVICE_UNAVAILABLE` (`PAYMENTS`) si Stripe no responde (reintentar).
- **Cancelar** antes de cobrar libera la retención (cancela el PaymentIntent) o, sin pagar, vence la sesión. Después de cobrar, **reembolso total** con `reverse_transfer: true` (se recupera la transferencia a la sucursal) y `refund_application_fee: true`. Si Stripe rechaza el reembolso: `PAYMENT_REFUND_FAILED` y la orden no se cancela.
- **Disputa:** la orden queda `DISPUTED` y se revierte de la transferencia a la sucursal lo disputado (o lo que quede sin revertir): la plataforma asume las pérdidas de las cuentas (`losses_collector: application`), así que Stripe no lo descuenta solo. Cada disputa tiene su entrada (una segunda disputa del mismo cargo revierte solo lo que quede). El monto se guarda antes de llamar a Stripe, así que un reintento repite la misma reversa con la misma llave. **Una disputa ganada no se vuelve a transferir a la sucursal automáticamente:** es un paso manual en el Dashboard.
- **Barrido:** cada 5 minutos (y al arrancar) mongoAPI concilia las órdenes `REQUIRES_PAYMENT` con más de 2 minutos de vencidas: si Stripe dice que se autorizaron, pasan a `AUTHORIZED`; si no, vence la sesión, cancela el PaymentIntent y la orden pasa a `CANCELLED` / `ABANDONED` (repone stock y turno). También termina las cancelaciones que se cortaron a la mitad: una orden aún abierta con el pago `ABANDONED` o `CANCELED` se cancela (el siguiente evento de webhook de esa orden hace lo mismo). Las órdenes del otro modo de Stripe (prueba/producción) se abandonan por plazo sin llamar a Stripe.
- **Bitácora:** `ORDER_PAYMENT_STATUS_CHANGED` (categoría ORDER, `from`, `to`, número y sucursal); `ORDER_CREATED` lleva `paymentMethod`. Las cancelaciones automáticas publican `ORDER_STATUS_CHANGED` con actor `STRIPE` / `SYSTEM`.

**Webhook de pagos.** Segundo destino de eventos, con su propio secreto (`STRIPE_PAYMENTS_WEBHOOK_SECRET`): el Gateway publica `POST /webhooks/stripe/payments` y lo reenvía igual que el de cuentas al mismo receptor de mongoAPI (`127.0.0.1:PORT_WEBHOOKS`, ruta `/webhooks/stripe/payments`). Firma verificada con `stripe.webhooks.constructEvent` (eventos *snapshot*): firma inválida 400; tipo que no interesa, orden desconocida, de efectivo o de otro modo 200; fallo al procesar 500 (Stripe reintenta). Cada evento solo avisa: se releen la sesión y el PaymentIntent y se concilia la orden, así que duplicados y desorden no hacen daño. En el Dashboard de Stripe:

1. Crear otro destino de eventos (*Workbench → Event destinations*) con alcance **"Your account"**, formato **snapshot**, tipo webhook, la misma versión de API que el SDK (`2026-11-18.endive`) y URL `https://<api>/webhooks/stripe/payments`.
2. Suscribir: `checkout.session.completed`, `checkout.session.expired`, `payment_intent.amount_capturable_updated`, `payment_intent.canceled`, `payment_intent.payment_failed`, `charge.refunded` y `charge.dispute.created`.
3. Copiar su secreto de firma a `STRIPE_PAYMENTS_WEBHOOK_SECRET` (Render y `.env`). En local: `stripe listen --events <la lista> --forward-to localhost:4000/webhooks/stripe/payments` y el secreto que imprime la CLI.
4. Revisar en *Settings → Payment methods* que solo estén activos los métodos que se pueden retener (tarjeta); la retención manual ya excluye OXXO y transferencias.

| Variable | Notas |
|---|---|
| `STRIPE_PAYMENTS_WEBHOOK_SECRET` | `whsec_…` del destino de eventos de pagos. Sin él (aviso al arrancar) las órdenes con tarjeta se concilian solo con el barrido y al confirmar o cancelar; mal formado cuenta como ausente (con un error en el registro). |
| `CUSTOMER_WEB_URL` | Ya existente: base de las URL de regreso de la página de pago. |

### Autorización: roles en Neo4j (`domain/access.js`, `infrastructure/rbac-graph.js`)

```
(:User {id})-[:HAS_ROLE]->(:Role)-[:INHERITS]->(:Role)
(:Role)-[:HAS_PERMISSION]->(:Permission)
(:User)-[:WORKS_AT]->(:Store {id})
(:Role)-[:CAN_ACCESS]->(:Route)
(:Role)-[:CAN_VIEW_MENU]->(:MenuNode)-[:NAVIGATES_TO]->(:Route)
```

El modelo completo (restricciones, rutas, menú y el script `init-rbac.cql`) está en "Modelo RBAC en Neo4j", más abajo.

| Rol | Hereda de | Para quién | Permisos propios |
|---|---|---|---|
| `CUSTOMER` | — | Cliente | ninguno (lo suyo se controla por dueño) |
| `STAFF` | CUSTOMER | Empleado de mostrador | `orders:prepare`, `stock:manage` (en sus sucursales) |
| `DELIVERY` | CUSTOMER | Repartidor | `orders:deliver` |
| `MANAGER` | STAFF | Gerente de sucursal | `catalog:manage`, `reports:view` (en sus sucursales) |
| `OWNER` | MANAGER | Propietario de sucursal | `staff:manage` (personal y sucursales propias) |
| `ADMIN` | OWNER | Administrador del sistema | `orders:deliver`, `stores:manage`, `users:manage`, `audit:view`, `scope:all_stores`, `store_applications:review` |

Los permisos efectivos son los del rol más los de todos los roles que hereda (`[:INHERITS*0..]`). Los `id` de `User` y `Store` en Neo4j son los `_id` de MongoDB.

- **Fuente de verdad:** Neo4j. `users.role` en MongoDB es un espejo: se actualiza con `assignRole` y se corrige solo en el login si difiere.
- **Catálogo:** roles, permisos, herencia, rutas y menú se definen en `domain/access.js` y se crean/actualizan en Neo4j en cada arranque (y al reconectar).
- **Auto-reparación:** un usuario que aún no está en el grafo se crea en su primer login con el rol espejo de MongoDB.
- **Alcance por sucursal:** el personal (`STAFF`, `DELIVERY`, `MANAGER`) opera en sucursales con `WORKS_AT`; `OWNER` opera solo en sucursales con `OWNS`, y `scope:all_stores` (ADMIN) cubre todas. Lo mismo vale para catálogo, inventario y reportes. Fuera del alcance: `FORBIDDEN` con `reason: STORE_NOT_ASSIGNED` y `storeId`. La regla es `storeItemDenial` en `domain/access.js` (reportes: `reportStoreScope`).
- **Propiedad y personal:** ADMIN asigna al propietario con `assignStoreOwner`; `OWNS` es exclusiva por sucursal y transferirla revoca las sesiones de los propietarios afectados. OWNER puede editar sus sucursales, consultar `storeStaff` y asignar o retirar personal con `staff:manage`. Para incorporar una cuenta existente, `assignStoreStaffByEmail` recibe su correo exacto y solo acepta cuentas activas y verificadas; no expone un directorio global. El rol sigue siendo global por cuenta. OWNER no puede cambiar asignaciones fuera de su alcance ni administrar otra cuenta OWNER como personal. Al retirar a alguien de su última sucursal, su rol vuelve a CUSTOMER. OWNER no obtiene `users:manage`, `stores:manage` ni `scope:all_stores`.
- **Categorías globales:** las comparten todas las sucursales, así que crearlas exige `catalog:manage` **y** `scope:all_stores` (solo ADMIN). A un MANAGER le falta el segundo: `FORBIDDEN`, `reason: PERMISSION_REQUIRED`, `permission: scope:all_stores`.
- **Cambios de acceso inmediatos:** `assignRole`, `assignUserToStore`, `removeUserFromStore`, `assignStoreOwner`, `assignStoreStaffRole` y `removeStoreStaff` revocan las sesiones y refresh tokens de las cuentas afectadas. Si Redis no está listo, las mutaciones rechazan antes de cambiar Neo4j o MongoDB. Si Redis falla tras aplicar el cambio, las sesiones abiertas podrían conservar el acceso anterior hasta vencer; el siguiente refresh lee el acceso nuevo de Neo4j.
- **Neo4j caído:** el login funciona con permisos vacíos (`access.degraded = true`) y se registra `RBAC_UNAVAILABLE`. Nadie gana privilegios sin el grafo; los clientes compran normalmente. `refreshToken`, en cambio, responde `SERVICE_UNAVAILABLE` (`service: RBAC`) sin gastar el token, para que la sesión renovada no quede sin permisos.

Reglas de órdenes (`canChangeOrderStatus`):

| Transición | Permiso | Además |
|---|---|---|
| → `CONFIRMED`, `PREPARING`, `READY` | `orders:prepare` | sucursal asignada |
| `READY` → `DELIVERED` (PICKUP) | `orders:prepare` | sucursal asignada |
| `READY` → `IN_DELIVERY` → `DELIVERED` (DELIVERY) | `orders:deliver` | **ser el repartidor asignado** (`acceptDelivery`), o ADMIN si la orden ya tiene repartidor; una orden PICKUP nunca sale a reparto y una DELIVERY no se salta `IN_DELIVERY` |
| → `CANCELLED` | dueño de la orden, o `orders:prepare` | sucursal asignada; no depende del repartidor |

En una orden DELIVERY, recogerla (`READY → IN_DELIVERY`) y entregarla (`IN_DELIVERY → DELIVERED`) son pasos **del repartidor asignado** (`order.driverId`), mientras siga teniendo `orders:deliver`; no se le exige la sucursal, así que si lo cambian de sucursal con una entrega en curso la puede terminar. **Invariante: una orden `IN_DELIVERY` siempre tiene repartidor.** Por eso recogerla sin repartidor da `NO_DRIVER_ASSIGNED` a todos, ADMIN incluido: ADMIN tiene `orders:deliver` y la acepta él primero. ADMIN (`orders:deliver` + `scope:all_stores`) sí puede recoger o entregar una orden asignada a otro repartidor (el repartidor sigue en `driver` y queda libre al entregarla). Otro repartidor o el personal de mostrador de la sucursal reciben `FORBIDDEN` con `reason: NOT_ASSIGNED_DRIVER`, o `NO_DRIVER_ASSIGNED` si nadie la ha aceptado. Quien no es de la sucursal recibe `ORDER_STATUS_CHANGE_DENIED`, sin enterarse de la asignación. `READY → DELIVERED` en una orden DELIVERY no es un paso de la ruta: el repartidor y ADMIN reciben `INVALID_STATUS_TRANSITION` y el personal de mostrador, sin `orders:deliver`, `ORDER_STATUS_CHANGE_DENIED`. La regla es pura (`orderStatusDenial` en `domain/access.js`; `canChangeOrderStatus` es `orderStatusDenial(...) === null`) y `changeOrderStatus` la vuelve a evaluar en cada reintento.

Permisos por operación (errores `UNAUTHENTICATED` sin sesión y `FORBIDDEN` sin permiso):

| Acceso | Operaciones |
|---|---|
| Público | `registerCustomer` (siempre `CUSTOMER`), `resendCustomerVerification`, `verifyCustomerEmail`, `login`, `refreshToken`, `categories`, `category`, `products`, `product`, `packages`, `package`, `stores`, `store`, `quoteOrder`, `startStoreApplication`, `verifyStoreApplicationEmail`; con el token del borrador (sin sesión): `saveStoreApplicationDraft`, `submitStoreApplication`, `storeApplicationStatus`, `requestStoreApplicationUpload`, `confirmStoreApplicationUpload`, `removeStoreApplicationDocument` |
| Sesión iniciada | `me`, `myAccess`, `myMenu`, `canAccessRoute`, `logout`, `logoutAllDevices`, `cart`, `addToCart`, `setCartItemQuantity`, `removeFromCart`, `clearCart`, `checkoutCart`, `recentOrders` |
| Dueño o `users:manage` | `user`, `addUserAddress`, `updateUserAddress`, `setDefaultAddress`, `removeUserAddress`, `createOrder`, `shoppingLists`, `shoppingList`, `createShoppingList`, `addItemToShoppingList`, `removeItemFromShoppingList`, `deleteShoppingList`, `addShoppingListToCart` |
| Dueño o personal de la sucursal | `order`, `orderByNumber`, `orders` (cliente: las suyas; personal de mostrador: las de sus sucursales; repartidor: las disponibles para aceptar de sus sucursales y las asignadas a él), `cancelOrder`, `updateOrderStatus` (según la tabla anterior), `driverLocation` (quien puede ver la orden: su cliente, el personal de la sucursal, su repartidor asignado y ADMIN) |
| `orders:deliver` (sucursales del alcance) | `availableDeliveries`, `acceptDelivery`, `myDeliveries`, `currentDelivery` |
| Repartidor asignado, `orders:prepare` en la sucursal o ADMIN | `releaseDelivery` |
| Repartidor asignado (`orders:deliver`; ni ADMIN ni el personal de mostrador, salvo que ADMIN sea el asignado) | `reportDriverLocation` |
| `stock:manage` en la sucursal del producto | `setProductStock` |
| `catalog:manage` en la sucursal del artículo (alta: la `storeId` del input) | `createProduct`, `updateProduct`, `setProductActive`, `addProductDiscount`, `removeProductDiscount`, `createPackage`, `updatePackage`, `setPackageActive` |
| `catalog:manage` + `scope:all_stores` | `createCategory` |
| `reports:view` (sucursales del alcance) | `salesReport`, `packageComponentDemand` |
| `stores:manage` | `createStore`, `updateStore` |
| `users:manage` | `users`, `roles`, `userAccess`, `assignRole`, `assignUserToStore`, `removeUserFromStore`, `createUser` con un rol distinto de `CUSTOMER` |
| `audit:view` | `auditEvents`, `auditByActor`, `auditByTarget`, `auditSummary` (subgrafo auditoria) |
| `store_applications:review` | `storeApplications`, `storeApplication`, `pendingStoreApplicationsCount`, `storeApplicationDocumentUrl`, `startStoreApplicationReview`, `requestStoreApplicationChanges`, `rejectStoreApplication`, `approveStoreApplication` |

La interfaz **Neo4j Browser** (`http://localhost:7474`, usuario `neo4j`) permite ver el grafo, por ejemplo con `MATCH (u:User)-[r]->(n) RETURN u, r, n`.

Guion ensayado para demostrar en vivo el RBAC, la telemetría de seguridad en RabbitMQ y la bitácora en ScyllaDB: [`docs/DEFENSA-EN-VIVO.md`](docs/DEFENSA-EN-VIVO.md).

### Modelo RBAC en Neo4j

Control de acceso basado en roles y navegación dinámica: el rol decide a qué rutas web se puede entrar (`CAN_ACCESS`) y qué botones y submenús se ven (`CAN_VIEW_MENU`); el árbol de menú está desacoplado de las rutas.

```
(:User {id}) -[:HAS_ROLE]-> (:Role {name, description})
(:Role) -[:INHERITS*0..]-> (:Role)                  (superior)-[:INHERITS]->(inferior)
(:Role) -[:CAN_ACCESS]-> (:Route {path})            solo el rol más bajo autorizado
(:Role) -[:CAN_VIEW_MENU]-> (:MenuNode {id, title, order})
(:MenuNode) -[:HAS_CHILD]-> (:MenuNode)             submenús
(:MenuNode) -[:NAVIGATES_TO]-> (:Route)             acción del clic
(:Role) -[:HAS_PERMISSION]-> (:Permission {name})   permisos de operación (orders:prepare, ...)
(:User) -[:WORKS_AT]-> (:Store {id})                asignación de personal
(:User) -[:OWNS]-> (:Store {id})                    alcance del OWNER
```

`User` y `Store` usan los `_id` de MongoDB; la API crea el `User` en su primer login (o en el seed) y le da su rol con `HAS_ROLE`. El tipo GraphQL sigue llamándose `MenuItem` (contrato de los clientes); en Neo4j la etiqueta es `MenuNode`.

**Restricciones de unicidad** (las crean `bootstrapRbac` al arrancar y `init-rbac.cql`):

```cypher
CREATE CONSTRAINT unique_user_id IF NOT EXISTS FOR (u:User) REQUIRE u.id IS UNIQUE;
CREATE CONSTRAINT unique_role_name IF NOT EXISTS FOR (r:Role) REQUIRE r.name IS UNIQUE;
CREATE CONSTRAINT unique_route_path IF NOT EXISTS FOR (rt:Route) REQUIRE rt.path IS UNIQUE;
CREATE CONSTRAINT unique_menu_id IF NOT EXISTS FOR (m:MenuNode) REQUIRE m.id IS UNIQUE;
```

Además `unique_permission_name` (`Permission.name`) y `unique_store_id` (`Store.id`).

**Jerarquía de roles** (4 niveles; el superior obtiene los permisos, rutas y menús del inferior):

| Nivel | Rol | `INHERITS` → |
|---|---|---|
| 5 | `ADMIN` | `OWNER` |
| 4 | `OWNER` | `MANAGER` |
| 3 | `MANAGER` | `STAFF` |
| 2 | `STAFF` | `CUSTOMER` |
| 2 | `DELIVERY` | `CUSTOMER` |
| 1 | `CUSTOMER` | — |

**Rutas** (`ROUTE_CATALOG` en `domain/access.js`). Cada ruta se enlaza con `CAN_ACCESS` solo con el rol más bajo autorizado; los superiores entran por transitividad de `[:INHERITS*0..]`:

| Ruta | Rol más bajo (`CAN_ACCESS`) | Entran también |
|---|---|---|
| `/catalogo`, `/carrito`, `/mis-pedidos`, `/mis-listas` | `CUSTOMER` | todos |
| `/sucursal/pedidos`, `/sucursal/inventario` | `STAFF` | `MANAGER`, `OWNER`, `ADMIN` |
| `/sucursal/sucursales`, `/sucursal/personal`, `/sucursal/pagos` | `OWNER` | `ADMIN` |
| `/admin/catalogo`, `/admin/reportes` | `MANAGER` | `OWNER`, `ADMIN` |
| `/admin/sucursales`, `/admin/usuarios`, `/admin/auditoria`, `/admin/solicitudes` | `ADMIN` | — |
| `/reparto/entregas` | `DELIVERY` y `ADMIN` | — (`ADMIN` no hereda de `DELIVERY`, por eso lleva su propia arista) |

Son las rutas del menú. Una prueba unitaria comprueba que toda ruta del menú está registrada, que quien ve un elemento del menú puede entrar a su ruta y nadie más, y que ningún rol de una ruta hereda de otro rol de la misma ruta. Las demás rutas del dashboard no se registran a propósito: `/` (escaparate) y `/login` son públicas, y `/app` (el armazón del panel y su inicio) solo exige sesión; ahí lo que decide es tener o no un token, no el rol. Una ruta sin registrar da `false` en `canAccessRoute`. La comparación es exacta: el cliente consulta la ruta base de la pantalla (`/sucursal/pedidos`, no `/sucursal/pedidos/<id>` ni con `/` final).

**Aplicar el script.** `scripts/init-rbac.cql` es un script Cypher independiente e idempotente con, en orden: las restricciones (antes borra las de nombre anterior), la migración de los nodos `MenuItem`, los roles, la jerarquía `INHERITS`, los permisos con `HAS_PERMISSION`, las rutas con `CAN_ACCESS` y el árbol `MenuNode` con `HAS_CHILD`, `NAVIGATES_TO` y `CAN_VIEW_MENU`. No crea usuarios; trae un ejemplo comentado de cómo enlazar uno con `HAS_ROLE`. Con el Compose arriba, desde la raíz (la contraseña es la de `NEO4J_AUTH` en `docker-compose.yml`):

```bash
docker exec -i pickaroo-neo4j cypher-shell -u neo4j -p <password-de-docker-compose.yml> < scripts/init-rbac.cql
```

**El script no es atómico de punta a punta.** Las restricciones y la migración de `MenuItem` (secciones 1 y 2) son comandos de esquema: cypher-shell ejecuta cada uno en su propia transacción. El catálogo (secciones 3 a 7: roles, herencia, permisos, rutas y menú) va en una sola transacción, entre `:begin` y `:commit`, así una API conectada nunca ve rutas o menús a medias y, si un enunciado falla, ese bloque no se aplica. Aun así conviene ejecutarlo con la API detenida, porque entre las secciones 1 y 2 el grafo queda un momento sin las restricciones anteriores o sin el menú anterior. Los comentarios del script no llevan `;` ni comillas (el generador lo impide), así que ningún lector los toma como separador de enunciados.

La API escribe el mismo catálogo al arrancar, así que el script sirve para preparar o revisar el grafo sin levantarla. El archivo se genera de los mismos catálogos y restricciones que usa el código: `npm run rbac:script` lo reescribe y `npm run rbac:check` falla si el archivo del repositorio está desactualizado (va dentro de `npm test`, junto a `schema:check`). Al cambiar `domain/access.js` se regenera y se agrega al mismo commit. Una prueba de integración aplica el script dos veces (respetando `:begin` y `:commit`) y comprueba que el catálogo queda idéntico al de `bootstrapRbac`; otra parte del estado anterior (restricciones con los nombres viejos y nodos `MenuItem`) y comprueba que `bootstrapRbac` lo migra.

**Migración de `MenuItem` a `MenuNode`.** En cada arranque `bootstrapRbac` borra las restricciones con los nombres anteriores (`role_name`, `user_id`, `route_path`, `menu_id`, `permission_name`, `store_id`) antes de crear las nuevas (Neo4j no crea una restricción equivalente con otro nombre), borra los nodos `(:MenuItem)` con sus relaciones (eran datos de catálogo) y vuelve a crear el árbol como `MenuNode`. Es idempotente: la segunda vez no hay nada que borrar. Una API anterior a este cambio que comparta el mismo Neo4j devuelve el menú vacío hasta que se reinicia con el código nuevo.

**Consultas** (`infrastructure/rbac.service.js`, `rbacService`). Las dos corren en una sesión de lectura y fallan cerrado: sin Neo4j, `SERVICE_UNAVAILABLE` (`service: RBAC`).

- `validarAccesoRuta(userId, path)`: ¿el rol del usuario, o uno que hereda, tiene `CAN_ACCESS` a la ruta?

  ```cypher
  MATCH (u:User {id: $userId})-[:HAS_ROLE]->(r:Role)
  MATCH (r)-[:INHERITS*0..]->(effectiveRole:Role)-[:CAN_ACCESS]->(rt:Route {path: $path})
  RETURN count(rt) > 0 AS autorizado
  ```

- `obtenerMenuUsuario(userId)`: las raíces del menú que ve el rol (o un rol heredado) con sus hijos visibles, ordenados por `order`, y la ruta de cada uno. Es lo que devuelven `myMenu` y `login.menu`. Ejemplo para Neo4j Browser (los elementos que ve un rol):

  ```cypher
  MATCH (:Role {name: 'STAFF'})-[:INHERITS*0..]->(:Role)-[:CAN_VIEW_MENU]->(m:MenuNode)
  OPTIONAL MATCH (m)-[:NAVIGATES_TO]->(rt:Route)
  RETURN DISTINCT m.id, m.title, m.order, rt.path ORDER BY m.order
  ```

  ```graphql
  query { myMenu { id title order path children { id title order path } } }
  ```

- `canAccessRoute(path: String!): Boolean!` (GraphQL, requiere sesión): `validarAccesoRuta` con el usuario de la sesión. Consulta el grafo en cada llamada, así que refleja un cambio de rol de inmediato. Sin sesión, `UNAUTHENTICATED`.

  ```graphql
  query { canAccessRoute(path: "/sucursal/pedidos") }
  # STAFF: { "data": { "canAccessRoute": true } }; CUSTOMER: false; ruta sin registrar: false
  ```

### Códigos de error y contrato de traducción

Los clientes (Android y dashboard, en español e inglés) **traducen por `extensions.code`** y por los datos estructurados de `extensions`; nunca muestran el `message`. El `message` va en español y sirve para la bitácora de auditoría y para Apollo Sandbox, no es parte del contrato. Cada código nombra una regla (no una redacción) y no cambia de nombre; las reglas nuevas añaden códigos nuevos. El catálogo vive en `services/mongoAPI/src/domain/errors.js` y una prueba estática (`test/domain/error-guard.test.js`) impide lanzar errores sin código o con un código fuera del catálogo.

Los campos de `extensions` están en camelCase y los marcados con `?` son opcionales. Ejemplo: `INSUFFICIENT_STOCK` llega con `{ code, productId, name, requested, available }`, con lo que el cliente arma la frase en su idioma.

**Sesión y permisos**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `UNAUTHENTICATED` | La operación requiere una sesión iniciada (falta el token o ya no es válido). | — |
| `FORBIDDEN` | Hay sesión, pero no permiso para la operación o el recurso. `reason` indica cuál regla (ver FORBIDDEN_REASONS). | `reason`, `permission?`, `storeId?`, `status?` |
| `INVALID_CREDENTIALS` | Correo o contraseña incorrectos, o cuenta desactivada (no se distingue a propósito). | — |
| `EMAIL_NOT_VERIFIED` | La contraseña es correcta pero el correo de la cuenta aún no se verificó; se puede pedir el reenvío del correo de verificación. Solo se devuelve con la contraseña correcta. | — |
| `RATE_LIMITED` | Demasiados intentos: en `login`, intentos fallidos por IP o por correo (la misma respuesta si el correo existe o no); también en registro, reenvío y verificación de correo, invitaciones y alta de tiendas. Esperar `retryAfterSeconds`. | `retryAfterSeconds` |
| `INVALID_REFRESH_TOKEN` | El refresh token no existe, venció, fue revocado, es de una familia ya cerrada o su cuenta está desactivada (no se distingue a propósito); hay que iniciar sesión con la contraseña. | — |
| `REFRESH_TOKEN_REUSED` | Se presentó un refresh token ya canjeado fuera de la ventana de gracia (posible robo): se revocó su familia completa (el token vigente y sus sesiones); hay que iniciar sesión con la contraseña. | — |
| `SERVICE_UNAVAILABLE` | Un servicio de apoyo no responde (sesiones, carrito, roles, ubicación del repartidor, bitácora o pagos: `service: PAYMENTS` si Stripe no está configurado, no responde o rechazó la operación; `service: STORE_INVITATION` si la cuenta cambió mientras se aceptaba una invitación); conviene reintentar. `canAccessRoute` lo responde con `service: RBAC` si Neo4j no está disponible (falla cerrado: nunca `true` sin el grafo). | `service?` |

**Validación y datos**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `VALIDATION_ERROR` | Falló la validación del modelo (Mongoose). `field` es el primer campo con error y `violations` los lista todos como [{ field, rule }]. | `field?`, `violations` |
| `NOT_FOUND` | La entidad referenciada no existe. | `entity`, `id` |
| `DUPLICATE_VALUE` | Ya existe un registro con ese valor único. | `field?` |
| `EMAIL_ALREADY_REGISTERED` | Ya hay un usuario registrado con ese correo. | `field` |
| `PASSWORD_TOO_SHORT` | La contraseña es más corta que el mínimo. | `minLength` |
| `INVALID_NAME` | El nombre del producto o paquete tiene menos del mínimo de caracteres. | `entity`, `minLength` |
| `INVALID_PRICE` | El precio del producto o paquete no es un número positivo. | `entity` |
| `INVALID_STOCK` | El stock no es un entero no negativo. | — |
| `INVALID_QUANTITY` | La cantidad no es un entero positivo (o excede el máximo del carrito). `context` indica dónde. | `context`, `min?`, `max?` |
| `INVALID_DAY_FORMAT` | El día de la consulta de auditoría no tiene el formato YYYY-MM-DD. | `field` |

**Paquetes**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `PACKAGE_SIZE_OUT_OF_RANGE` | El paquete tiene menos productos que el mínimo o más que el máximo. | `count`, `min`, `max` |
| `INVALID_PACKAGE_ITEM` | Un producto del paquete no trae productId. | — |
| `DUPLICATE_PACKAGE_PRODUCT` | El paquete repite un producto. | — |
| `PACKAGE_PRODUCT_NOT_FOUND` | Algún producto del paquete no existe en el catálogo. | — |
| `PACKAGE_STORE_MISMATCH` | Un paquete solo puede contener productos de su propia sucursal (`storeId`); `productIds` son los de otra. | `storeId`, `productIds` |

**Disponibilidad e inventario**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `ITEM_UNAVAILABLE` | El producto o paquete está desactivado (o, en un paquete, alguno de sus productos lo está). | `itemType`, `id?`, `name`, `componentId?`, `componentName?` |
| `INSUFFICIENT_STOCK` | No alcanza el stock de un producto para la cantidad pedida. | `productId`, `name`, `requested`, `available` |
| `ITEM_WITHOUT_STORE` | El producto o paquete no pertenece a ninguna sucursal (dato anterior al marketplace sin migrar); no se puede comprar. | `itemType`, `id`, `name` |

**Carrito**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `INVALID_CART_LINE` | Una partida debe indicar productId o packageId, uno solo. | — |
| `CART_FULL` | El carrito ya tiene el máximo de partidas. | `maxLines` |
| `CART_EMPTY` | El carrito está vacío. | — |
| `CART_HAS_UNAVAILABLE_ITEMS` | Hay partidas del carrito que ya no se pueden comprar. | `unavailable` |
| `CART_STORE_MISMATCH` | El carrito ya tiene artículos de otra sucursal (`cartStoreId`); para agregar este (de `itemStoreId`) hay que vaciarlo primero. | `cartStoreId`, `itemStoreId` |
| `SHOPPING_LIST_EMPTY_FOR_STORE` | La lista no tiene artículos disponibles de la sucursal elegida. | `listId`, `storeId` |

**Cotización y compra**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `QUOTE_EXPIRED` | La cotización expiró o no existe; hay que reconfirmar. | `newQuote` |
| `QUOTE_MISMATCH` | La compra ya no coincide con la cotización (productos, cantidades, sucursal o modo). | `newQuote` |
| `PRICE_CHANGED` | Los precios cambiaron desde la cotización; hay que confirmar el total nuevo. | `newQuote` |
| `INVALID_ORDER_MODE` | El modo de la orden no es PICKUP ni DELIVERY. | `mode` |
| `EMPTY_ORDER` | La orden no tiene productos. | — |
| `STORE_REQUIRED` | Una orden de recogida necesita sucursal. | — |
| `DELIVERY_ADDRESS_REQUIRED` | Una orden a domicilio necesita dirección de entrega. | — |
| `USER_INACTIVE` | El usuario que compra está desactivado. | — |
| `STORE_INACTIVE` | La sucursal de los artículos está desactivada. | `storeId`, `name` |
| `STORE_MISMATCH` | La sucursal indicada (`expectedStoreId`) no es la de los artículos (`itemsStoreId`): la compra es de la sucursal de sus artículos. | `expectedStoreId`, `itemsStoreId` |
| `MIXED_STORES` | La compra tiene artículos de más de una sucursal (`storeIds`, ordenados). | `storeIds` |

**Estados de la orden**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `INVALID_ORDER_STATUS` | El estado indicado no existe. | `status` |
| `ORDER_ALREADY_IN_STATUS` | La orden ya está en el estado pedido. | `status` |
| `INVALID_STATUS_TRANSITION` | La transición de estado no está permitida. | `from`, `to` |
| `PICKUP_CANNOT_BE_DELIVERED` | Una orden de recogida (PICKUP) no puede salir a reparto. | — |

**Reparto**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `ORDER_NOT_AVAILABLE` | La orden no se puede aceptar ni liberar. `reason`: `TAKEN` (ya tiene repartidor), `NOT_READY` (aún no está lista), `PICKED_UP` (ya salió a reparto), `NOT_DELIVERY` (es de recogida), `CANCELLED` o `DELIVERED`. | `orderId`, `reason` |
| `ALREADY_DELIVERING` | El repartidor ya tiene una entrega activa (`activeOrderId`, READY o IN_DELIVERY asignada a él); solo puede llevar una a la vez. | `activeOrderId` |
| `INVALID_ORDER_STATE` | La operación no aplica al estado o modalidad actuales de la orden (`reportDriverLocation` solo con la orden DELIVERY en IN_DELIVERY). No es `INVALID_ORDER_STATUS` (ese estado no existe) ni `INVALID_STATUS_TRANSITION` (un cambio de estado no permitido). | `status`, `mode` |
| `INVALID_LOCATION` | Las coordenadas no son válidas: no son números finitos, `lat` está fuera de [-90, 90], `lng` fuera de [-180, 180], o ambas son exactamente 0 (el valor de "sin posición"). `field` es `lat`, `lng` o `location` (el par). | `field` |

**Roles y sucursales de usuarios**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `UNKNOWN_ROLE` | El rol indicado no existe. | `role` |
| `ROLE_GRAPH_NODE_NOT_FOUND` | El usuario o la sucursal no existen en el grafo de roles (Neo4j). | `userId`, `storeId?` |
| `USER_NOT_ASSIGNED_TO_STORE` | El usuario no está asignado a esa sucursal. | `userId`, `storeId` |

**Solicitud de alta de tienda**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `INVALID_RFC` | El RFC no es válido. `reason`: `FORMAT`, `GENERIC` (XAXX010101000 o XEXX010101000), `CHECK_DIGIT` (homoclave) o `PERSON_TYPE` (12 caracteres es moral y 13 física). | `field`, `reason`, `violations` |
| `INVALID_CURP` | La CURP no es válida. `reason`: `FORMAT` o `CHECK_DIGIT`. | `field`, `reason`, `violations` |
| `INVALID_CLABE` | La CLABE no es válida. `reason`: `FORMAT`, `CHECK_DIGIT` (3-7-1) o `UNKNOWN_BANK` (clave de banco fuera del catálogo de Banxico). | `field`, `reason`, `violations` |
| `INVALID_TAX_REGIME` | El régimen fiscal no es válido. `reason`: `UNKNOWN` (no está en c_RegimenFiscal) o `PERSON_TYPE` (no aplica a ese tipo de persona). | `field`, `reason`, `violations` |
| `INVALID_POSTAL_CODE` | El código postal no es válido. `reason`: `FORMAT` o `STATE_MISMATCH` (es de otra entidad). | `field`, `reason`, `violations` |
| `APPLICATION_NOT_EDITABLE` | La solicitud no se puede editar ni enviar en su estado (`status`); solo `DRAFT` y `CHANGES_REQUESTED`. | `status` |
| `APPLICATION_TOKEN_INVALID` | El token de la solicitud no existe, venció o fue reemplazado; hay que verificar el correo otra vez. | — |
| `VERIFICATION_CODE_INVALID` | El código no es correcto (con `attemptsRemaining`) o no hay ningún código para ese correo (sin él). | `attemptsRemaining?` |
| `VERIFICATION_CODE_EXPIRED` | El código de ese correo venció o agotó sus intentos; hay que pedir otro. | — |
| `APPLICATION_INCOMPLETE` | Faltan datos obligatorios para enviar; `fields` lista sus rutas (`company.rfc`, `branches[0].phone`, `consents.privacyNotice`…). | `fields` |
| `APPLICATION_NOT_FOUND` | Revisión: la solicitud `id` no existe (o el id no es válido). | `id` |
| `APPLICATION_INVALID_TRANSITION` | Revisión: no se puede mover la solicitud de `from` a `to` (p. ej. aprobar una que no está `IN_REVIEW`). El envío del solicitante sigue usando `INVALID_STATUS_TRANSITION`. | `from`, `to` |

**Invitaciones de tienda (PIC-149)**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `INVITATION_NOT_FOUND` | La invitación no existe: token inválido, reemplazado por un reenvío o invitación revocada. | — |
| `INVITATION_EXPIRED` | La invitación venció (7 días desde su último envío); el OWNER o un ADMIN puede reenviarla. | `expiresAt` |
| `INVITATION_USED` | La invitación ya se aceptó (un solo uso). | — |
| `INVITATION_ACCOUNT_EXISTS` | El correo ya tiene cuenta con contraseña: iniciar sesión y aceptar con `acceptStoreInvitationForAccount`. | — |
| `INVITATION_EMAIL_MISMATCH` | La sesión es de una cuenta con otro correo que el de la invitación. | — |
| `INVITATION_STORE_OWNER_CHANGED` | La sucursal `storeId` de una invitación de OWNER ya tiene otro dueño (un ADMIN la transfirió); no se acepta y la invitación sigue pendiente. | `storeId` |
| `INVITATION_ROLE_CONFLICT` | La cuenta ya tiene otro rol (`currentRole`) que la invitación (`role`) no puede cambiar sin afectar otras sucursales; lo resuelve un ADMIN. | `currentRole`, `role` |

**Cuenta de pagos de la sucursal (Stripe Connect)**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `PAYMENT_ACCOUNT_REQUIRED` | La sucursal aún no tiene cuenta de pagos conectada; primero hay que iniciar el onboarding (`createStorePaymentOnboardingSession`). | — |
| `PAYMENT_ACCOUNT_OWNER_CHANGED` | La cuenta de pagos la abrió otro propietario (la sucursal cambió de dueño); el actual no puede continuar su onboarding ni abrir su panel. Todavía no hay herramienta para reiniciarla (intervención manual). | — |

**Pago de órdenes con tarjeta (PIC-166)**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `CARD_PAYMENTS_UNAVAILABLE` | La sucursal no puede cobrar con tarjeta esta compra: `ACCOUNT_NOT_READY` (sin cuenta lista), `OWNER_CHANGED` (la cuenta la abrió el propietario anterior) o `BELOW_MINIMUM` (total menor a `minimumAmount` MXN). Ofrecer efectivo. | `storeId`, `reason`, `minimumAmount` (solo `BELOW_MINIMUM`) |
| `ORDER_NOT_AWAITING_PAYMENT` | La orden no espera un pago: en `createOrderPaymentSheet`, es en efectivo o de la página web, ya se autorizó o se venció su plazo; en `createOrder` / `checkoutCart` repetidas (misma `idempotencyKey`), la orden con tarjeta ya no se puede pagar: comprar de nuevo con otra llave. | `orderId`, `paymentStatus` |
| `PAYMENT_NOT_AUTHORIZED` | No se puede confirmar: la tarjeta aún no se autoriza. | `orderId`, `paymentStatus` |
| `PAYMENT_CAPTURE_FAILED` | Stripe no cobró al confirmar; la orden no se confirmó. `AUTHORIZATION_EXPIRED`: la retención venció y la orden se canceló. `DECLINED`: otro rechazo. | `orderId`, `reason` |
| `PAYMENT_REFUND_FAILED` | Stripe rechazó el reembolso; la orden no se canceló. | `orderId` |

**Generados por Apollo Server**

| Código | Significado | Campos de `extensions` |
|---|---|---|
| `INTERNAL_SERVER_ERROR` | Error inesperado del servidor (no es una regla de negocio). | — |
| `BAD_USER_INPUT` | Una variable o argumento no tiene un valor válido para su tipo (p. ej. un DateTime mal formado). | — |
| `GRAPHQL_VALIDATION_FAILED` | La consulta no valida contra el esquema. | — |
| `GRAPHQL_PARSE_FAILED` | La consulta no se puede interpretar como GraphQL. | — |

Notas por código:

- `FORBIDDEN` conserva su código para todas las denegaciones porque el plugin de auditoría registra los accesos denegados (`ACCESS_DENIED`) por `UNAUTHENTICATED` y `FORBIDDEN`; la regla concreta va en `extensions.reason`:

| `reason` | Significado |
|---|---|
| `PERMISSION_REQUIRED` | Falta el permiso `permission` para la operación. |
| `NOT_RESOURCE_OWNER` | El recurso es de otro usuario y no se tiene users:manage. |
| `ORDER_VIEW_DENIED` | No se puede ver esa orden. |
| `ORDER_STATUS_CHANGE_DENIED` | No se puede pasar la orden al estado `status`. |
| `ORDER_CANCEL_DENIED` | No se puede cancelar esa orden. |
| `STORE_NOT_ASSIGNED` | La sucursal `storeId` no está asignada al usuario (órdenes, catálogo, inventario o reportes de otra sucursal). |
| `OWN_ORDERS_ONLY` | Solo se pueden consultar las órdenes propias. |
| `CANNOT_CHANGE_OWN_ROLE` | Un usuario no puede cambiar su propio rol. |
| `NOT_ASSIGNED_DRIVER` | La orden a domicilio tiene otro repartidor asignado: solo él (o ADMIN) la recoge y la entrega, y solo él reporta su ubicación (`reportDriverLocation`, tampoco ADMIN); liberarla pueden él, el personal de mostrador de la sucursal (`orders:prepare`) o ADMIN. Trae `status` en `updateOrderStatus`. |
| `NO_DRIVER_ASSIGNED` | La orden a domicilio no tiene repartidor asignado: primero hay que aceptarla (`acceptDelivery`). Trae `status` en `updateOrderStatus`; en `reportDriverLocation` no trae `status`. En el reintento de `releaseDelivery` de un repartidor significa que ya se liberó. |
| `OWN_ORDER` | Un repartidor no puede aceptar el reparto de una orden suya (`acceptDelivery`). |

- `INVALID_CREDENTIALS` cubre usuario/correo inexistentes, contraseña incorrecta o cuenta desactivada con el mismo código a propósito. `EMAIL_NOT_VERIFIED` solo sale en `login` cuando la contraseña es correcta, la cuenta está activa y el correo sin verificar; con contraseña incorrecta sigue siendo `INVALID_CREDENTIALS` (sin enumeración de usuarios). `UNAUTHENTICATED` queda para "no hay sesión válida": el cliente canjea su refresh token una vez y reintenta; si no tiene o el canje falla, va al login.
- `INVALID_REFRESH_TOKEN` y `REFRESH_TOKEN_REUSED` solo los devuelve `refreshToken`; en los dos casos el cliente borra los tokens guardados y va al login. `REFRESH_TOKEN_REUSED` indica que el token pudo haberse copiado (se presentó fuera de la ventana de gracia con su familia viva): la app puede avisar que se cerró la sesión de ese dispositivo por seguridad. Un token de una familia ya cerrada da `INVALID_REFRESH_TOKEN`, sin alerta. En cambio, ante `SERVICE_UNAVAILABLE` el cliente conserva el refresh token y reintenta con espera creciente.
- `NOT_FOUND.entity` es uno de `USER`, `STORE`, `ADDRESS`, `CATEGORY`, `PRODUCT`, `PACKAGE`, `DISCOUNT`, `ORDER` o `SHOPPING_LIST`; `ITEM_UNAVAILABLE.itemType`, `PRODUCT` o `PACKAGE`; `INVALID_NAME.entity` e `INVALID_PRICE.entity`, `PRODUCT` o `PACKAGE`; `INVALID_QUANTITY.context`, `ORDER_LINE`, `PACKAGE_ITEM` o `CART`; `SERVICE_UNAVAILABLE.service`, `SESSIONS`, `CART`, `RBAC`, `LOCATION`, `AUDIT_LOG` o `PAYMENTS`.
- `VALIDATION_ERROR` es la validación de Mongoose al guardar. `violations` es `[{ field, rule }]`; `rule` es el código de dominio cuando la regla viene del dominio (p. ej. `INVALID_PRICE`, `INVALID_STOCK`) o el tipo de Mongoose (`required`, `min`, `max`, `enum`, `user defined`…).
- Una clave única repetida (índice de MongoDB, error E11000) llega como `EMAIL_ALREADY_REGISTERED` si el campo es `email` y como `DUPLICATE_VALUE` con `field` en los demás casos.
- `QUOTE_EXPIRED`, `QUOTE_MISMATCH` y `PRICE_CHANGED` traen `newQuote` (`quoteId`, `expiresAt`, `subtotal`, `discountTotal`, `deliveryFee`, `total` e `items`) para reconfirmar sin otra consulta. `CART_HAS_UNAVAILABLE_ITEMS.unavailable` es `[{ productId, packageId, reason, availableQuantity }]` con `reason` en `DELETED`, `INACTIVE`, `OUT_OF_STOCK`, `INSUFFICIENT_STOCK` u `OTHER_STORE`.
- `ORDER_NOT_AVAILABLE` lo devuelven `acceptDelivery` (la orden no está en `READY` + `DELIVERY` + sin repartidor; `TAKEN` es el caso de dos repartidores que la aceptan a la vez) y `releaseDelivery` (la orden ya no está en `READY`: `PICKED_UP`, `CANCELLED`, `DELIVERED`…). La app muestra "ya no está disponible" y refresca la lista. `ALREADY_DELIVERING` solo lo devuelve `acceptDelivery`: la app lleva al repartidor a su entrega activa (`activeOrderId`). `activeOrderId` solo sería `null` si la entrega activa terminó justo entre el choque con el índice y su consulta, dos veces seguidas (no se ha visto en la práctica).
- Reintentar `releaseDelivery` tras perder la respuesta: si la primera llamada sí liberó la orden, el reintento del repartidor recibe `FORBIDDEN` con `NO_DRIVER_ASSIGNED` (la orden ya está libre) o `NOT_ASSIGNED_DRIVER` (otro repartidor ya la aceptó). En los dos casos la orden ya no es suya: la app lo trata como liberada. Para el personal de mostrador o ADMIN, el reintento sobre una orden libre devuelve la orden sin cambios.
- `reportDriverLocation` comprueba en este orden: sesión (`UNAUTHENTICATED`), permiso `orders:deliver` (`FORBIDDEN`, `PERMISSION_REQUIRED`), que la orden exista (`NOT_FOUND`), que sea del solicitante (`FORBIDDEN`: `NOT_ASSIGNED_DRIVER`, `NO_DRIVER_ASSIGNED`, o `STORE_NOT_ASSIGNED` si es repartidor de otra sucursal, que no se entera de la asignación), su estado (`INVALID_ORDER_STATE`, con `status` y `mode`) y por último las coordenadas (`INVALID_LOCATION`). La app deja de reportar **solo** ante `FORBIDDEN`, `NOT_FOUND` e `INVALID_ORDER_STATE`; ante `INVALID_LOCATION` descarta solo ese punto, y ante `SERVICE_UNAVAILABLE` (`service: LOCATION`, solo si Redis falla a mitad de la operación) o un fallo de red sigue con el siguiente. Con Redis caído por completo la sesión no se puede verificar y llega `UNAUTHENTICATED`: la app no cierra la sesión, la renueva con el refresh token y reintenta con espera creciente. Nunca encola ni reenvía puntos viejos tras una reconexión (el servidor pone la hora de recepción). Detalle en la sección 6, "Reparto: ubicación del repartidor". NaN e Infinity no llegan a la regla: no existen en JSON y se rechazan antes (variable: `BAD_USER_INPUT`; literal `1e999`: `INVALID_GRAPHQL` del gateway). `driverLocation` no devuelve errores propios: sin permiso para ver la orden, `FORBIDDEN` con `ORDER_VIEW_DENIED`; una orden inexistente, una que no va en camino o sin punto vigente dan `null`.
- Solicitud de alta de tienda: el error trae **siempre** `violations: [{ field, rule, reason? }]` con todas las reglas incumplidas de la petición (también las de código propio, con su `reason`). El código es el de la primera regla con código propio (`INVALID_RFC`, `INVALID_CURP`, `INVALID_CLABE`, `INVALID_TAX_REGIME`, `INVALID_POSTAL_CODE`), con su `field` y su `reason`; si no hay ninguna, `VALIDATION_ERROR` con el `field` de la primera. `field` es la ruta del campo (`company.rfc`, `branches[1].address.postalCode`). Las demás reglas (`rule`): `TOO_SHORT`, `TOO_LONG`, `TOO_MANY`, `INVALID_EMAIL`, `INVALID_PHONE`, `INVALID_DATE`, `UNDERAGE`, `BIRTH_DATE_MISMATCH`, `INVALID_URL`, `INVALID_SCIAN`, `INVALID_STATE`, `INVALID_LOCATION`, `INVALID_SCHEDULE`, `INVALID_AMOUNT`, `INVALID_VALUE`, `INVALID_ID_NUMBER`, `INVALID_ROLE`, `INVALID_BRANCH_INDEX`, `INVALID_LICENSE`, `DUPLICATE_EMAIL`, `REPRESENTATIVE_EMAIL`, `LEGAL_VERSION_MISMATCH`, y al enviar `UNKNOWN_BRANCH` o `ACCOUNT_HOLDER_MISMATCH`. `SERVICE_UNAVAILABLE` con `service: STORE_APPLICATION` indica que el alta de tiendas está desactivada (falta su llave de cifrado) o que la solicitud cambió tres veces seguidas mientras se guardaba (reintentar). `RATE_LIMITED` también marca el bloqueo de 24 h de un correo por códigos incorrectos.
- `NO_ACTIVE_STORE` ya no existe: la sucursal de una compra sale de sus artículos, nunca de "la primera sucursal activa".
- Limitación conocida: el campo `quoteError` del carrito (`Cart.quoteError`) es una cadena en español, no un código; el esquema no cambia en esta etapa.

## 3. Modelo documental

La aplicación exporta siete modelos. Cada dato vive en un solo lugar: lo que se puede derivar de otro dato (stock de un paquete, subtotal, descuento en pesos) se calcula en lugar de guardarse.

| Colección | Información principal | Datos incrustados o referencias |
|---|---|---|
| `users` | Nombre, correo, rol, estado, avatar y `defaultAddressId`. | `addresses[]`: hasta 25 direcciones con `_id`. |
| `categories` | Nombre (único, sin distinguir mayúsculas), icono y orden. **Globales**, compartidas por todas las sucursales. | Los productos la referencian mediante `categoryId`. |
| `products` | Sucursal (`storeId`), nombre, descripción, precio, imagen, unidad, stock y estado. | `discounts[]`: hasta 20 promociones. |
| `packages` | Sucursal (`storeId`), nombre, descripción, precio fijo, imagen y estado. **Sin stock propio.** | `items[]`: entre 2 y 40 productos de su sucursal con su cantidad. |
| `stores` | Nombre, contacto, horario y política de reparto; las creadas al aprobar una solicitud, `applicationId` y `branchIndex`. | `address`: ubicación incrustada. |
| `orders` | Número, usuario, sucursal, modalidad, estado, envío, total, notas y, en las DELIVERY aceptadas, repartidor (`driverId`) y `assignedAt`. | `items[]`: hasta 200 partidas; `deliveryAddress`: copia de la ubicación; `statusHistory[]`: hasta 20 cambios de estado (`status`, `at`, `byUserId`, `byRole`, `inferred`), solo se agrega. |
| `shopping_lists` | Usuario y nombre de la lista. | `items[]`: hasta 200 partidas de productos o paquetes. |
| `store_applications` | Solicitud pública de alta de tienda: correo del solicitante, estado, hash y vencimiento del token del borrador, revisión, IP y user-agent del envío. Ver sección 2, "Alta de tiendas". | `company`, `legalRepresentative` (identificación cifrada), `branches[]` (hasta 20), `bank` (CLABE cifrada), `employees[]` (hasta 50), `acceptedLegalTexts[]`, `documents[]` y `statusHistory[]`. |
| `store_application_verifications` | Código de verificación del correo de una solicitud: HMAC, vencimiento (índice TTL) e intentos. | — |
| `store_invitations` | Invitaciones de una tienda aprobada (OWNER y empleados): correo, rol, sucursales, hash del token, vencimiento, estado y resultado del envío del correo. | Referencias a la solicitud, a las sucursales y, si existe, a la cuenta. |

### Incrustación

Se utiliza cuando la información pertenece al documento principal, está acotada y se lee junto con él:

- Las direcciones están dentro de `users.addresses`; la predeterminada se indica con `users.defaultAddressId`.
- La dirección de una sucursal está en `stores.address`, con la misma forma (`street`, `city`, `state`, `zipCode`, `lat`, `lng`) que la de usuarios y que la copia de entrega de una orden.
- Los descuentos están dentro de `products.discounts`.
- El contenido de un paquete está dentro de `packages.items`.
- Las partidas están dentro de `orders.items` y `shopping_lists.items`.

### Referenciación

Las relaciones compartidas o sin límite de crecimiento se representan con `ObjectId`: la sucursal y la categoría de un producto, la sucursal y los productos de un paquete, el usuario y la sucursal de un pedido, y el producto **o** paquete de cada partida (`productId` o `packageId`, nunca ambos). El `storeId` de productos y paquetes es obligatorio e inmutable (`immutable` en Mongoose; los inputs de edición no lo traen).

Los pedidos se conservan en su propia colección para que el historial de un usuario crezca sin quedar incrustado en su documento. Una referencia Mongoose no es una clave foránea que MongoDB verifique automáticamente: la aplicación comprueba la existencia de entidades en distintas operaciones.

### Índices principales

- Correo de usuario único y nombre de categoría único (colación `es`, sin distinguir mayúsculas).
- Número de pedido único.
- Usuario y clave de idempotencia únicos cuando la clave es una cadena.
- Categoría y estado activo de productos, y sucursal + categoría + estado activo (catálogo de una sucursal); índice de texto sobre nombre y descripción.
- Sucursal y estado activo de paquetes; `packages.items.productId`, para saber qué paquetes contienen un producto.
- Pedidos por usuario, estado, fecha y sucursal; sucursal + estado + modalidad + repartidor + fecha (entregas disponibles); repartidor + estado + actualización (entregas de un repartidor).
- `one_active_delivery_per_driver`: `driverId` único entre los pedidos `READY` / `IN_DELIVERY` con repartidor (índice parcial). Es lo que garantiza una sola entrega activa por repartidor.
- Listas por usuario y fecha de actualización.

### Migración al marketplace

Antes del marketplace los productos y paquetes no tenían sucursal. La migración `backfillCatalogStores` (`infrastructure/migrations.js`; la decisión pura es `planCatalogStoreBackfill` en `domain/migrations.js`) asigna todo producto y paquete sin `storeId` a la **sucursal activa más antigua por `createdAt`** y registra cuántos cambió (`🧭 Migración storeId: productos N, paquetes M → "Sucursal"`).

- Corre en cada arranque de mongoAPI, después de `syncIndexes()` y antes del seed, y también sola con `npm run migrate` (usa `MONGODB_URI` y los campos de base de datos del `.env` raíz; los archivos por servicio siguen admitidos; no arranca la API).
- Es idempotente: una segunda corrida cambia 0 documentos.
- Si hay sucursales pero ninguna está activa, usa la más antigua y registra una advertencia: sus artículos quedan ocultos al público hasta reactivar esa sucursal.
- Si hay artículos sin sucursal y no existe ninguna sucursal, registra una advertencia y los deja así: no se listan (`products` y `packages` solo muestran artículos de sucursales activas) y no se pueden comprar (`ITEM_WITHOUT_STORE`) hasta crear una sucursal y volver a correrla.
- Las categorías no se migran: siguen siendo globales, incluidas las creadas a mano.

### Migración del historial de estados

Las órdenes anteriores a `statusHistory` no lo tienen. La migración `backfillStatusHistory` (`infrastructure/migrations.js`; la decisión pura es `planStatusHistoryBackfill` en `domain/migrations.js`) sintetiza, para cada orden sin historial (campo ausente o vacío), `PENDING` en `createdAt` y, si el estado actual no es `PENDING`, ese estado en `updatedAt` (la única fecha que se conservaba). Ambas entradas llevan `inferred: true` y no tienen autor (`byRole` y `by` nulos). Registra cuántas órdenes cambió (`🧭 Migración historial de estados: órdenes N`).

- Corre en cada arranque de mongoAPI junto con la anterior y también con `npm run migrate`.
- Es idempotente: cada escritura repite la condición "sin historial", así que una segunda corrida cambia 0 órdenes y una orden que cambió de estado durante la migración no se pisa.

## 4. Productos y paquetes

### Producto

Es una unidad vendible del catálogo **de una sucursal**, con precio, unidad (`UNIDAD`, `KG` o `LITRO`) y stock propios; como el stock vive en el producto, es de esa sucursal. `createProduct` exige `storeId` (una sucursal del alcance de quien lo da de alta), comprueba que exista la categoría y persiste el documento validado. `Product.store` devuelve la sucursal; `updateProduct` no la cambia.

### Catálogo por sucursal

- `products(storeId, categoryId, search, activeOnly, limit, offset)` y `packages(storeId, activeOnly)`: con `storeId`, el catálogo de esa sucursal; sin él, el de todas las sucursales activas (búsqueda del marketplace).
- `Store.products(categoryId, search, activeOnly, limit, offset)`, `Store.packages(activeOnly)` y `Store.categories` (categorías con al menos un producto activo en la sucursal) exponen el catálogo desde la sucursal.
- Los artículos de una sucursal desactivada nunca se listan al público (tampoco en `Category.products`); quien administra su catálogo o su inventario (`catalog:manage` o `stock:manage` en esa sucursal, o ADMIN) sí los ve con `storeId` o desde `Store`, igual que quien tiene `scope:all_stores`. Por id pasa lo mismo: `product(id)`, `package(id)`, `Product.packages` y los artículos de las listas guardadas dan `null` si son de una sucursal inactiva y quien consulta no la administra. Dentro de una orden ya hecha (`OrderItem.product`, `OrderItem.package` y su contenido) el artículo se sigue mostrando aunque la sucursal cierre, para no romper el historial.
- `activeOnly: false` (artículos desactivados, con su stock y precio) solo se respeta en las sucursales que quien consulta administra (`catalog:manage` o `stock:manage` en ellas) o en todas con `scope:all_stores`. Para cualquiera más se trata como `true`, en silencio y sin error. Sin `storeId`, quien administra solo algunas sucursales ve los artículos desactivados únicamente de esas.
- `addToCart` y `setCartItemQuantity` rechazan de inmediato un artículo de una sucursal inactiva con `STORE_INACTIVE`, sin esperar a la compra.

### Paquete

Un paquete (por ejemplo, el combo para carne asada) vive en su propia colección `packages` y es de una sucursal. Se crea con `createPackage`, indicando sucursal, nombre, precio y contenido; se edita con `updatePackage` (sin cambiar la sucursal) y se activa o desactiva con `setPackageActive`.

```javascript
items: [
  { productId: "ID_ARRACHERA", quantity: 2 },
  { productId: "ID_CARBON", quantity: 1 }
]
```

- Entre 2 y 40 productos distintos, con cantidades enteras positivas. Como el contenido solo puede referenciar `products`, un paquete no puede contener otro paquete ni a sí mismo.
- Todos sus productos son de la sucursal del paquete; si no, `PACKAGE_STORE_MISMATCH` con los `productIds` ajenos (también al cambiar el contenido con `updatePackage` y, por si hubiera datos inconsistentes, al cotizar o comprar el paquete: nunca se descuenta stock de otra sucursal).
- **Precio fijo** definido por el administrador. Los campos `alaCarteTotal` y `savings` lo comparan contra el precio efectivo actual de su contenido; `savings` puede ser negativo.
- **Sin stock propio.** `availableStock` es el número de paquetes completos que alcanzan con el stock de sus productos (por ejemplo, 2 kg de arrachera por paquete y 50 kg en stock permiten 25). Si alguno de sus productos está desactivado, el paquete no está disponible.
- Los paquetes no tienen descuentos propios; su precio fijo ya es la oferta.

### Imágenes

`imageUrl` está disponible en productos y paquetes. El subgrafo `mongoAPI` carga los archivos a Cloudinary; los clientes nunca reciben credenciales de almacenamiento. La mutación `uploadCatalogImage(storeId, dataUrl)` requiere el permiso `catalog:manage` sobre esa sucursal y devuelve una URL HTTPS y un `publicId`. La API valida imágenes JPEG, PNG, WebP y GIF con un máximo de 5 MB y comprueba que la firma del contenido corresponda al tipo declarado.

La carga y el guardado del producto son dos pasos: primero se sube el archivo, y después se guarda la URL devuelta en `createProduct`, `updateProduct`, `createPackage` o `updatePackage`. Al editar un producto de otra sucursal, la autorización se comprueba con la sucursal propietaria del producto; no se debe confiar en el `storeId` enviado por el cliente. `imageUrl` se sirve a los clientes desde el campo del catálogo; si no hay URL o la imagen no carga, cada cliente debe conservar su estado visual de reemplazo.

Ejemplo para obtener una URL cargada:

```graphql
mutation UploadCatalogImage($storeId: ID!, $dataUrl: String!) {
  uploadCatalogImage(storeId: $storeId, dataUrl: $dataUrl) {
    url
    publicId
  }
}
```

El `dataUrl` debe contener una imagen en base64. Guarda `url` como `imageUrl` en la mutación de producto o paquete que corresponda. Si el guardado posterior falla, la carga puede dejar un recurso huérfano en Cloudinary; la API no expone actualmente una mutación para borrarlo.

## 5. Descuentos

Las promociones se guardan como subdocumentos de `products.discounts`, con identificador propio:

| Campo | Significado |
|---|---|
| `percent` | Porcentaje entre 0.01 y 100. Por ejemplo, `10` significa 10%. |
| `label` | Descripción opcional de la promoción. |
| `startsAt` | Inicio opcional; `null` significa sin restricción de inicio. |
| `endsAt` | Fin opcional; `null` significa sin vencimiento. |

Una promoción está vigente dentro de su ventana de fechas; `isCurrent` lo indica en GraphQL. Para detenerla se elimina con `removeProductDiscount` o se registra con un `endsAt`. Cuando hay varias vigentes se utiliza el mayor porcentaje y no se acumulan.

`activeDiscountPercent` muestra el porcentaje elegido y `effectivePrice` el precio unitario resultante. Al comprar, la partida conserva el precio de lista, el porcentaje aplicado y el importe.

El esquema admite 100%, por lo que el importe final puede ser cero aunque el precio base sea positivo. La etiqueta de una promoción es descriptiva: escribir `2x1` no implementa una mecánica de dos por uno.

## 6. Cotización y ciclo de pedidos

### Cotizar sin guardar

`quoteOrder` recibe modalidad, partidas y una sucursal opcional (pista); cada partida indica `productId` **o** `packageId`. Carga el catálogo, obtiene la sucursal de los artículos (todas las partidas deben ser de la misma: `MIXED_STORES`; la pista debe coincidir: `STORE_MISMATCH`), comprueba disponibilidad y calcula importes sin crear un pedido ni descontar stock.

El cálculo utiliza:

```text
precio unitario efectivo = redondear(precio base × (1 − porcentaje / 100))
importe de partida       = redondear(precio unitario efectivo × cantidad)
descuento de partida     = precio base × cantidad − importe de partida
subtotal                 = suma de precios base × cantidades
total                    = subtotal − descuentos + envío
```

Un paquete se cobra a su precio fijo, sin porcentaje. La disponibilidad se valida **consolidada por producto**: si el carrito lleva 1 paquete con 2 kg de arrachera y además 49 kg sueltos, se exigen 51 kg. La cotización no reserva existencias.

### Política de entrega

- `PICKUP`: el envío cuesta cero.
- `DELIVERY`: utiliza `deliveryFee` de la sucursal de los artículos.
- Si el subtotal después de descuentos alcanza `freeDeliveryThreshold` de esa sucursal, el envío cuesta cero.
- La sucursal siempre es la de los artículos; si está inactiva, la compra se rechaza con `STORE_INACTIVE`.

Al crear una orden de entrega, la ubicación se obtiene, en este orden, de una ubicación enviada explícitamente, un `addressId` del usuario, su dirección predeterminada o la primera disponible. Se exige dirección al crear la orden de entrega, pero no al cotizar.

### Crear y conservar el historial

`createOrder` verifica que el usuario exista y esté activo, obtiene la sucursal de los artículos, vuelve a calcular precios, **aparta el stock**, guarda el pedido con estado inicial `PENDING` y publica `ORDER_CREATED`. `checkoutCart` hace lo mismo con las partidas del carrito. Con `paymentMethod: CARD` la orden espera el pago con tarjeta (sección 2, "Pagos con tarjeta de las órdenes").

La orden es un recibo inmutable. Cada partida guarda solo lo cobrado: referencia (`productId` o `packageId`), nombre, unidad, cantidad, precio de lista, porcentaje aplicado e importe. Si se compró un paquete, copia su contenido (`contents`). La orden guarda además `deliveryFee` y `total` (lo cobrado al cliente). El descuento en pesos de cada partida, el `subtotal` y el `discountTotal` **se derivan** de las partidas y GraphQL los calcula al consultarlos. La ubicación de entrega también se copia; editar luego la dirección del usuario no modifica el pedido.

La clave opcional `idempotencyKey` evita crear otra orden para el mismo usuario y clave. El código devuelve la orden existente sin comparar el contenido de las dos solicitudes; una compra nueva debe usar una clave nueva.

### Estados permitidos

| Estado actual | Estados siguientes |
|---|---|
| `PENDING` | `CONFIRMED`, `CANCELLED` |
| `CONFIRMED` | `PREPARING`, `CANCELLED` |
| `PREPARING` | `READY`, `CANCELLED` |
| `READY` | `IN_DELIVERY` (solo DELIVERY), `DELIVERED` (solo PICKUP), `CANCELLED` |
| `IN_DELIVERY` | `DELIVERED`, `CANCELLED` |
| `DELIVERED` | Ninguno |
| `CANCELLED` | Ninguno |

`updateOrderStatus` aplica estas transiciones y publica `ORDER_STATUS_CHANGED`. `cancelOrder` delega en esa operación. Repetir el mismo estado se rechaza. La modalidad decide el camino desde `READY`: una orden PICKUP se entrega en mostrador (`READY → DELIVERED`; `IN_DELIVERY` da `PICKUP_CANNOT_BE_DELIVERED`) y una DELIVERY sale a reparto (`READY → IN_DELIVERY → DELIVERED`; `READY → DELIVERED` da `INVALID_STATUS_TRANSITION`).

### Historial de estados: `statusHistory`

Cada orden guarda su línea de tiempo en `statusHistory: [{ status, at, byUserId, byRole, inferred }]`, de la más antigua a la más reciente. Es un modelo de lectura para el cliente y el personal: la bitácora de auditoría (sección 9) sigue siendo el registro de seguridad, solo la lee ADMIN y no cambia (`ORDER_STATUS_CHANGED` se sigue publicando).

- **Solo se agrega**, una entrada por transición, con tope de 20 (hay siete estados y las transiciones no regresan; lo valida el modelo). `createOrder` y `checkoutCart` escriben la entrada inicial `PENDING` con el cliente como autor (`byRole: CUSTOMER`); cada cambio exitoso, incluida la cancelación (que repone el stock), agrega `{ status: destino, at: ahora, byUserId, byRole }` del usuario de la sesión.
- **Atómico con el cambio de estado.** `changeOrderStatus` valida la transición y la aplica con un solo `findOneAndUpdate` condicionado al estado validado (`{ _id, status: previo }`) que hace `$set` del estado y `$push` de la entrada. Si otra petición movió la orden antes, la escritura no hace nada, se relee la orden y se valida de nuevo contra el estado real: el perdedor recibe `ORDER_ALREADY_IN_STATUS` o `INVALID_STATUS_TRANSITION`, y si la transición sigue siendo válida (por ejemplo cancelar tras confirmar) se aplica y deja su propia entrada. Nunca hay una transición sin su entrada ni una entrada sin transición. Antes se hacía cargar y guardar con `optimisticConcurrency`, que fallaba el guardado del perdedor sin una respuesta de dominio; la actualización condicionada conserva esa exclusión y da el error correcto. La escritura incrementa `__v` para no romper a quien guarde un documento ya cargado.
- **GraphQL:** `Order.statusHistory: [OrderStatusChange!]!` con `{ status, at, byRole, by, inferred }`. Lo lee quien puede leer la orden (`canViewOrder`); no hay permiso nuevo.
- **Privacidad de `by`.** `by` es `OrderActor { id, name }`, no el `User` completo: ni correo ni direcciones de quien hizo el cambio (por ejemplo, el personal de mostrador no ve el domicilio del repartidor). Solo se resuelve para quien no es el cliente de la orden: el personal de la sucursal que puede verla, su repartidor o ADMIN (`canSeeStatusActor` en `domain/access.js`). Para el cliente es `null`, pero sigue viendo `byRole` (`STAFF`, `DELIVERY`...). Si el cliente es además ADMIN, en su propia orden tampoco ve `by`.
- **Órdenes anteriores.** Las creadas antes del historial se completan con la migración `backfillStatusHistory` (sección 3): entradas `inferred: true` y sin autor. Las nuevas son siempre `inferred: false`.

### Reparto: asignación del repartidor

Una orden DELIVERY en `READY` queda disponible para los repartidores de su sucursal. El flujo es **disponibles → aceptar → recoger → entregar**, con la opción de **liberar** mientras siga en `READY`:

1. **Disponibles:** `availableDeliveries(storeId, limit, offset)` lista las órdenes `DELIVERY` en `READY` y sin repartidor (`driverId: null`) de las sucursales del alcance de quien consulta (`orders:deliver`; con `storeId`, esa sucursal, que debe ser del alcance: si no, `STORE_NOT_ASSIGNED`; ADMIN ve todas), **la más antigua primero** (por `createdAt`).
2. **Aceptar:** `acceptDelivery(orderId)` exige `orders:deliver`, que la sucursal de la orden sea del alcance y que no sea una orden propia (`FORBIDDEN`, `OWN_ORDER`: nadie se reparte a sí mismo). Es **una sola escritura atómica**: `findOneAndUpdate` condicionado a `{ _id, status: READY, mode: DELIVERY, driverId: null }` que fija `driverId` y `assignedAt`. De dos aceptaciones simultáneas solo una encuentra la orden libre; la otra no escribe nada, relee la orden y recibe `ORDER_NOT_AVAILABLE` con `reason: TAKEN` (o `NOT_READY`, `PICKED_UP`, `NOT_DELIVERY`, `CANCELLED`, `DELIVERED` según la orden). Si el mismo repartidor la vuelve a aceptar (por ejemplo, al reintentar tras un corte de red) recibe la orden sin error. El estado no cambia (sigue `READY`), así que `statusHistory` no registra nada: la asignación se lee en `Order.driver` y `Order.assignedAt`. Se publica `DELIVERY_ACCEPTED`.
3. **Recoger y entregar:** `updateOrderStatus` a `IN_DELIVERY` y luego a `DELIVERED`, solo el repartidor asignado (o ADMIN si la orden ya tiene repartidor; ver "Reglas de órdenes" en la sección 2), sin saltarse `IN_DELIVERY`. Cada paso deja su entrada en `statusHistory` con `byRole: DELIVERY`. La escritura condicionada de `changeOrderStatus` incluye el `driverId` validado, así que si la orden se liberó o la tomó otro entre la validación y la escritura, se relee y se vuelve a validar quién puede: un repartidor que la recoge mientras alguien la libera recibe `NO_DRIVER_ASSIGNED` si la liberación llegó primero, y nunca queda una orden `IN_DELIVERY` sin repartidor.
4. **Liberar:** `releaseDelivery(orderId)` la devuelve a la lista de disponibles (limpia `driverId` y `assignedAt`) y publica `DELIVERY_RELEASED`. Pueden hacerlo el repartidor asignado (mientras tenga `orders:deliver`), el personal de mostrador de la sucursal (`orders:prepare`) o ADMIN, y solo mientras siga en `READY`: después de recogerla, `ORDER_NOT_AVAILABLE` con `reason: PICKED_UP`. Otro repartidor recibe `NOT_ASSIGNED_DRIVER`, o `NO_DRIVER_ASSIGNED` si la orden ya está libre. Liberar no es idempotente para el repartidor: si repite la llamada (por ejemplo, porque se perdió la respuesta) y la primera sí la liberó, ya no es su orden y recibe `NO_DRIVER_ASSIGNED` (o `NOT_ASSIGNED_DRIVER` si otro la aceptó en medio); la app debe tratar esos dos códigos, en un reintento, como "liberada". Para el personal de mostrador y ADMIN sí lo es: liberar una orden que ya está libre la devuelve sin cambios y sin evento.

**Una entrega activa por repartidor.** Una orden asignada en `READY` o `IN_DELIVERY` es la entrega activa de su repartidor, y solo puede tener una: aceptar otra da `ALREADY_DELIVERING` con `activeOrderId`. La garantía la da MongoDB con el índice único parcial `one_active_delivery_per_driver` (`driverId` único entre las órdenes con repartidor en `READY` / `IN_DELIVERY`): dos aceptaciones simultáneas del mismo repartidor para dos órdenes distintas no pueden quedar las dos escritas, porque la segunda viola el índice (E11000) y se responde `ALREADY_DELIVERING`. Al entregarla, cancelarla o liberarla, la orden sale del índice y el repartidor queda libre. No hace falta un documento guardián por repartidor ni limpiarlo si el proceso cae a la mitad: la regla vive en los propios pedidos.

- **Si el índice falta.** Al arrancar, después de `syncIndexes()`, mongoAPI comprueba que `one_active_delivery_per_driver` existe y, si no (por ejemplo, porque datos anteriores ya tienen dos órdenes activas con el mismo `driverId` y la creación falló), escribe un aviso `🚨 ÍNDICE AUSENTE` imposible de pasar por alto; la API sigue arrancando. Como defensa en profundidad, `acceptDelivery` consulta antes de escribir si el repartidor ya tiene otra entrega activa y responde `ALREADY_DELIVERING`: eso impide una segunda entrega en serie aunque falte el índice, pero ante dos aceptaciones simultáneas solo el índice es atómico. Se corrigen los pedidos duplicados y se reinicia mongoAPI.
- **Limitación conocida.** Un repartidor que pierde el teléfono (o deja de responder) después de recoger la orden conserva su entrega activa: no puede aceptar otra hasta que el personal de mostrador cancele la orden o ADMIN la entregue. Reasignar una orden `IN_DELIVERY` a otro repartidor queda fuera de esta etapa.

**Sin repartidor.** Una orden `IN_DELIVERY` siempre tiene repartidor: recoger una orden DELIVERY sin repartidor da `NO_DRIVER_ASSIGNED` a todos, ADMIN incluido. Si nadie la acepta, ADMIN la acepta él mismo (`acceptDelivery`; cuenta como su entrega activa) y la lleva: `driver` es el administrador y `statusHistory` registra `byRole: ADMIN`. ADMIN también puede recoger o entregar una orden que ya aceptó otro repartidor; el repartidor sigue en `driver` y queda libre al entregarla. Solo una orden `IN_DELIVERY` sin repartidor anterior a esta regla puede entregarla ADMIN tal cual.

**Cancelar** sigue las reglas de siempre (el cliente, o `orders:prepare` en la sucursal), también con la orden asignada o en camino. Cancelar una orden asignada conserva su `driverId` como historia (sigue saliendo en `driver` y en el historial del repartidor) y libera al repartidor.

**Qué ve cada quien.** La orden la leen su cliente, el personal de mostrador de la sucursal, su repartidor asignado (en cualquier estado y aunque lo hayan cambiado de sucursal, mientras siga teniendo `orders:deliver`: si vuelve a CUSTOMER deja de verla) y ADMIN; los demás repartidores de la sucursal, solo mientras está disponible. `Order.driver` es `OrderDriver { id, name }`: el cliente ve el nombre de su repartidor, nunca su correo ni su rol. En `orders`, el rol DELIVERY ve **solo las disponibles de sus sucursales más las asignadas a él** (antes veía todas las DELIVERY de su sucursal, en cualquier estado y de cualquier repartidor); `status` y `storeId` filtran sobre eso.

**Vistas del repartidor** (`orders:deliver`): `currentDelivery` devuelve su entrega activa o `null`; `myDeliveries(active: true)` la devuelve en una lista y `myDeliveries` (o `active: false`) su historial, entregadas y canceladas, la más reciente primero, con `limit` y `offset`. Una orden que liberó ya no es suya y no aparece.

### Reparto: ubicación del repartidor

Mientras una orden DELIVERY está `IN_DELIVERY`, la app del repartidor reporta su posición (cada 3 s) y la app del cliente y el dashboard la consultan (cada 2 s). La API guarda **solo el último punto de cada orden**, en Redis (`driver-location`): no hay recorrido ni historial.

- **Reportar:** `reportDriverLocation(orderId, lat, lng): Boolean!`. Solo su repartidor asignado (`order.driverId`) mientras siga con `orders:deliver`, y solo con la orden `DELIVERY` en `IN_DELIVERY`. ADMIN no reporta por otro repartidor (`NOT_ASSIGNED_DRIVER`); si es él quien aceptó la orden, sí. Las comprobaciones van en este orden: sesión, permiso, que la orden exista (`NOT_FOUND`), que sea suya (`FORBIDDEN`), su estado (`INVALID_ORDER_STATE` con `status` y `mode`) y, al final, las coordenadas (`INVALID_LOCATION` con `field`). Así la app se detiene ante "no es tuya" y ante "ya no está en reparto" aunque el punto trajera coordenadas inválidas. Los errores y sus campos están en la sección 2.
- **Coordenadas válidas:** números finitos, `lat` en [-90, 90], `lng` en [-180, 180] y no (0, 0), el valor que muchos teléfonos mandan cuando aún no tienen posición (`field: location`). La regla es `assertValidLocation` (`domain/driver-location.js`).
- **Guardado:** `driver:loc:<orderId>` es un JSON `{ lat, lng, at, seq }` con TTL `DRIVER_LOCATION_TTL_SECONDS` (600 s por omisión; entero de 1 a 86400, y cualquier otro valor usa el de 600), que se renueva con cada punto guardado: si el repartidor deja de reportar (se quedó sin señal o sin batería), el punto caduca solo y `driverLocation` pasa a `null`. `at` es la hora ISO en que el servidor recibió el reporte (no la del teléfono) y `seq` esa misma hora en milisegundos. No se guarda quién reportó (el repartidor es el de la orden, `order.driverId`), ni ningún otro dato.
- **Un solo reloj: el de Redis.** `at` y `seq` salen del comando `TIME` de Redis (`locationStore.now()`), no del reloj de Node; los scripts de escritura y de lectura también leen `TIME` dentro de Redis. Si el reloj del proceso de la API se adelantara o se atrasara (o dos réplicas no coincidieran), un `seq` del futuro quedaría guardado y todo reporte siguiente se ignoraría devolviendo `true` hasta que venciera el TTL, y una edad negativa recortada a 0 haría pasar por reciente un punto viejo. Con un solo reloj eso no ocurre. Aun así, un punto guardado con hora posterior a la de Redis (porque el reloj de Redis retrocedió, o alguien lo escribió a mano) no congela nada: el script lo reemplaza con el siguiente reporte, y al leerlo, si su hora está más de 5 s en el futuro (`FUTURE_TOLERANCE_MS`) se considera no confiable y `driverLocation` devuelve `null`; dentro de esos 5 s se trata como recién llegado (`ageSeconds: 0`). Costo: un viaje más a Redis por reporte (`TIME`, antes de leer MongoDB). `TIME` dentro de un script exige Redis 5 o más (el Compose usa `redis-stack`).
- **Escritura atómica y límite de 1 por segundo por orden.** Guardar es un script Lua (`infrastructure/location-store.js`, `WRITE_LOCATION_SCRIPT`): Redis lo ejecuta completo sin intercalar otros comandos y escribe el punto solo si su `seq` es al menos 1000 ms mayor que el del punto guardado. Esa sola comparación resuelve dos casos: un reporte que llegó tarde (su petición esperó en la red o en MongoDB mientras otro más nuevo ya se guardó) nunca reemplaza a uno más nuevo, y dos reportes con menos de un segundo de diferencia no se guardan los dos. El `seq` se toma, con la hora de Redis, al empezar el resolver y antes de leer MongoDB, para que refleje el orden de llegada. Un reporte ignorado por el límite o por llegar tarde **devuelve `true`**, sin error: un cliente insistente no es una falla, y la app no debe tratarlo como tal. Con un GET y luego un SET, dos peticiones en vuelo leerían el mismo punto viejo y ganaría la más lenta; un SET a secas no compara. La regla en JavaScript es `shouldReplaceLocation` y una prueba la compara con el script. Si el valor guardado es ilegible se sobrescribe.
- **Ruta caliente barata:** la orden se lee con una proyección mínima (`status`, `mode`, `driverId`, `storeId`, `userId`), sin el resto del documento, y la consulta `driverLocation` comprueba la sesión antes de tocar MongoDB.
- **Leer:** `driverLocation(orderId): DriverLocation` y el campo `Order.driverLocation`, con las mismas reglas. Lo lee quien puede ver la orden (`canViewOrder`): su cliente, el personal de la sucursal, su repartidor asignado y ADMIN; a otro cliente u otro repartidor, `FORBIDDEN` con `ORDER_VIEW_DENIED`. Devuelve el punto vigente mientras la orden sea DELIVERY e `IN_DELIVERY`; es `null` si no hay punto (aún no se reportó o venció el TTL), si la orden ya no va en camino, si no existe, o si el punto tiene una hora del futuro no confiable (ver arriba). `DriverLocation` es `{ lat, lng, updatedAt, ageSeconds }`: `updatedAt` es `at` y `ageSeconds` los segundos (enteros, nunca negativos) desde entonces según la hora de Redis, para que la app marque la posición como vieja.
- **Privacidad:** de la ubicación solo salen las coordenadas y los tiempos; no se guarda ni se expone quién la reportó. La identidad del repartidor la sigue dando `Order.driver` (id y nombre). Una orden que ya no está `IN_DELIVERY` no devuelve su última posición aunque la clave siguiera ahí.
- **Al terminar la entrega:** cuando la orden sale de `IN_DELIVERY` (entregada o cancelada) `finishStatusChange` lanza el borrado de la clave **sin esperarlo**, después de que la escritura de MongoDB salió bien: un Redis lento o colgado no retrasa la reposición de stock, el evento ni la respuesta. El borrado nunca lanza ni rechaza; si falla se registra un aviso y el TTL limpia. La clave desaparece en unos milisegundos, y la lectura ya devuelve `null` desde el momento en que la orden cambia de estado. Un reporte que ya había leído la orden en camino puede escribir justo después del borrado; ese punto queda hasta que venza su TTL y no se sirve nunca, porque la lectura exige `IN_DELIVERY`.
- **Redis caído, y lo que ve el cliente.** Con Redis caído **por completo** el contexto de autenticación no puede verificar la sesión (las sesiones viven en Redis) y la petición llega como `UNAUTHENTICATED` antes de llegar a `reportDriverLocation`: no es un error de ubicación. `SERVICE_UNAVAILABLE` con `service: LOCATION` (no `SESSIONS`) aparece solo si Redis falla **a mitad** de la operación, con la sesión ya verificada. En `driverLocation` y `Order.driverLocation` es igual.
- **Qué hace la app del repartidor (y cualquier cliente que reporte):**
  1. Ante `UNAUTHENTICATED`, **no cerrar la sesión de inmediato**: puede ser un token vencido o una caída de Redis. Renovar la sesión con el refresh token (sección 2, "Qué deben hacer los clientes") y reintentar con espera creciente (*backoff*). Ir al login solo si el canje responde `INVALID_REFRESH_TOKEN` o `REFRESH_TOKEN_REUSED`.
  2. Dejar de reportar **solo** ante `FORBIDDEN`, `NOT_FOUND` o `INVALID_ORDER_STATE`: la entrega ya no es suya, no existe o ya no está en reparto.
  3. Ante `INVALID_LOCATION`, descartar ese punto y seguir con el siguiente. Ante `SERVICE_UNAVAILABLE` o un fallo de red, seguir con el siguiente.
  4. **No encolar ni reenviar puntos viejos** tras una reconexión: el servidor pone la hora de recepción, así que un punto reenviado se guardaría como si fuera de ahora. Mandar siempre la posición actual.
- **Bitácora:** un reporte no deja ningún evento. En particular, el `UNAUTHENTICATED` de `reportDriverLocation` no se registra como `ACCESS_DENIED`, a diferencia de las demás operaciones (`QUIET_UNAUTHENTICATED` en `infrastructure/events.js`): la app lo manda cada 3 s y una sesión vencida o una caída de Redis inundaría RabbitMQ y ScyllaDB. Su `FORBIDDEN` sí se registra. Limitación conocida: un token de acceso vencido o inválido sigue registrando `TOKEN_EXPIRED` o `TOKEN_INVALID` (`SECURITY`) por petición, porque eso ocurre al construir el contexto, antes de saber qué operación es; el cliente debe renovar la sesión en cuanto recibe `UNAUTHENTICATED` (punto 1) para que no se repita cada 3 s.
- **Sin historial.** Se valoró publicar el punto como evento de la bitácora (RabbitMQ → ScyllaDB, como máximo uno cada 30 s por orden) y no se hizo: auditAPI escribe cada evento en `events_by_day` (por categoría y día), `events_by_actor`, `events_by_target` y `logs_eventos`, de modo que un `DRIVER_LOCATION` cada 30 s llenaría el feed de la categoría `ORDER` que lee ADMIN y los conteos de `auditSummary`, y guardaría para siempre, en un registro inmutable y sin retención, el recorrido de cada repartidor. Un historial de ubicaciones necesita su propia tabla en ScyllaDB (`locations_by_order`, con TTL) y su ruta en auditAPI, y eso cambia auditAPI.

### Inventario

El stock vive **solo** en `products.stock`. Como cada producto es de una sucursal, el stock es por sucursal por construcción: dos negocios que venden "lo mismo" tienen productos distintos. Los paquetes no tienen stock: vender un paquete descuenta cada producto de su contenido multiplicado por la cantidad comprada.

Al crear una orden, cada producto se descuenta con un `updateOne` condicionado a `stock >= cantidad`. Si algún producto no alcanza, se devuelve lo ya descontado y la compra se rechaza; si falla el guardado de la orden, también se devuelve el stock. Esto evita la sobreventa entre compras concurrentes, aunque no es una transacción multidocumento. Al cancelar se guarda el estado y luego se repone el stock consumido, incluido el contenido de los paquetes.

## 7. Operaciones GraphQL

El SDL es la referencia completa de argumentos y tipos. Las operaciones se organizan así:

| Área | Queries | Mutations |
|---|---|---|
| Sesión | `me`, `myAccess`, `myMenu`, `canAccessRoute` | `login`, `logout` |
| Usuarios | `users`, `user` | `createUser`, `addUserAddress`, `updateUserAddress`, `setDefaultAddress`, `removeUserAddress` |
| Categorías | `categories`, `category` | `createCategory` |
| Productos | `products`, `product` | `createProduct`, `updateProduct`, `setProductActive`, `setProductStock` |
| Paquetes | `packages`, `package` | `createPackage`, `updatePackage`, `setPackageActive` |
| Descuentos | Campos `discounts`, `activeDiscountPercent`, `effectivePrice` de `Product` | `addProductDiscount`, `removeProductDiscount` |
| Sucursales | `stores`, `store` | `createStore`, `updateStore` |
| Carrito | `cart` | `addToCart`, `setCartItemQuantity`, `removeFromCart`, `clearCart`, `checkoutCart` |
| Pedidos | `quoteOrder`, `orders`, `order`, `orderByNumber`, `recentOrders` | `createOrder`, `updateOrderStatus`, `cancelOrder` |
| Reparto | `availableDeliveries`, `myDeliveries`, `currentDelivery`, `driverLocation`; campos `driver`, `assignedAt` y `driverLocation` de `Order` | `acceptDelivery`, `releaseDelivery`, `reportDriverLocation` |
| Listas | `shoppingLists`, `shoppingList` | `createShoppingList`, `addItemToShoppingList`, `removeItemFromShoppingList`, `deleteShoppingList`, `addShoppingListToCart` |
| Analítica | `salesReport`, `packageComponentDemand` | — |
| Contenido comercial | `storefrontContent`, `collectionProducts`, `commercialCollections`, `portfolios`, `homeBanners` | Alta/edición/activación/desactivación de colecciones, portafolios y banners |

### Contenido comercial para la tienda

El panel web `/app/admin/catalogo` usa `catalog:manage` para crear y editar productos mediante las mutaciones existentes, y colecciones, portafolios y banners mediante las operaciones de contenido. Los gestores quedan limitados a sus sucursales por la misma política de `WORKS_AT`; solo quien tenga alcance global puede guardar contenido sin `storeId`. Desactivar o retirar contenido conserva sus registros y la auditoría.

`storefrontContent(storeId)` devuelve un máximo de cinco banners, doce colecciones y doce portafolios vigentes para una sucursal. Un banner tiene una sola imagen, un texto de botón y exactamente un destino interno: `productId` o `collectionId`. El contenido global se combina por posición/slug y el contenido local de la sucursal lo reemplaza. Una fecha de inicio es inclusiva y la expiración es exclusiva; el API no devuelve contenido aún no iniciado, vencido o inactivo. `collectionProducts(collectionId, storeId, offset, limit)` aplica la regla de la colección y limita cada página a 48 productos.

`storeCatalog(storeId, limit, offset)` reúne en una sola consulta GraphQL la sucursal activa, sus categorías, productos paginados, paquetes, colecciones vigentes (grupos), portafolios y banners elegibles. Los grupos se ordenan por `priority` descendente y luego por `position` ascendente; `position` es el `sortOrder` existente. `hasMoreProducts` indica si hay otra página, y `priority` se puede ajustar al crear o editar una colección. La consulta conserva los límites de vigencia UTC y el aislamiento por sucursal; no crea un endpoint REST paralelo.

Las imágenes se cargan usando `uploadCatalogImage(storeId, dataUrl)`, la integración de medios ya configurada. Acepta JPEG, PNG, GIF o WebP con un máximo de 5 MiB, verifica la firma del archivo y aplica una transformación de tamaño/formatos de entrega. No se guardan datos de imagen dentro de MongoDB.

`products` admite filtros por sucursal, categoría, búsqueda de texto y estado activo; `packages`, por sucursal y estado activo. `Store` expone `products`, `packages` y `categories`. Los reportes aceptan `storeId`. Productos, usuarios y pedidos usan `limit` y `offset`; el código limita el máximo de `limit` a 100, pero no implementa una validación completa de límites inferiores. Otros listados no están paginados.

GraphQL permite seleccionar campos de respuesta. Sin embargo, los resolvers actuales no implementan DataLoader ni derivan proyecciones MongoDB de la selección del cliente; una consulta con muchas relaciones puede ejecutar lecturas adicionales por cada elemento.

## 8. Consultas analíticas en MongoDB

Los dos reportes son **por sucursal**. Sin `storeId` cubren todas las sucursales del alcance de quien consulta (ADMIN: todas; MANAGER: sus `WORKS_AT`); con `storeId`, esa sucursal, que debe estar en el alcance (si no, `FORBIDDEN` con `reason: STORE_NOT_ASSIGNED`). Cada fila trae `storeId` y `storeName`.

### `salesReport(from, to, storeId)`

Consolida las ventas de pedidos `DELIVERED` cuya **fecha de creación** está dentro del rango, con ambos extremos inclusivos.

```text
$match(sucursales del alcance) → $unwind(items) → $group(storeId, productId, packageId) → $sort(revenue)
```

Devuelve sucursal, tipo (`PRODUCT` o `PACKAGE`), identificador, nombre, cantidad, ingresos netos de partidas y número de pedidos distintos. Los ingresos no incluyen la tarifa de envío ni distribuyen el ingreso de un paquete entre su contenido.

### `packageComponentDemand(from, to, storeId)`

Calcula los productos necesarios para surtir paquetes de pedidos no cancelados. Incluye pedidos pendientes; no representa exclusivamente ventas entregadas.

```text
$match(pedidos de las sucursales del alcance)
→ $unwind(items)
→ $match(items.packageId existe)
→ $unwind(items.contents)
→ $group(storeId, productId)
→ $lookup(products)
→ $sort(quantityNeeded)
```

Multiplica la cantidad de cada producto del contenido por el número de paquetes comprados y devuelve:

- `quantityNeeded`: unidades requeridas del producto.
- `packagesSold`: cantidad de paquetes que lo incluyen dentro del rango consultado.
- `inPackages`: número de paquetes distintos que lo incluyen.

Es un reporte de demanda para planear compras; el stock ya se descuenta al vender. El nombre del producto se obtiene del catálogo actual. Las cantidades de diferentes unidades no deben sumarse como si fueran equivalentes.

## 9. Bitácora de auditoría: RabbitMQ → ScyllaDB

mongoAPI **nunca** escribe en ScyllaDB: publica cada evento en la cola durable `eventos-seguridad` (`RABBITMQ_QUEUE`, mensajes `persistent`) y sigue. `services/auditAPI` consume la cola y es el único servicio que escribe y lee ScyllaDB. Si RabbitMQ no está disponible el evento se descarta con un aviso: una caída del broker nunca interrumpe una compra o un login, y el productor reconecta solo (ver "Telemetría de seguridad asíncrona", más abajo).

> La cola anterior, `pickaroo.events`, se abandona: en un RabbitMQ de desarrollo que ya la tenga, los mensajes que guarde no los consume nadie. Si tiene mensajes pendientes, bórrala desde el panel (`http://localhost:15672/` → *Queues* → `pickaroo.events` → *Delete*). Para conservar el nombre anterior basta `RABBITMQ_QUEUE=pickaroo.events` en los dos servicios.
>
> **Si tu `services/mongoAPI/.env` o tu `services/auditAPI/.env` ya define `RABBITMQ_QUEUE=pickaroo.events`, borra o cambia esa línea**; mientras esté ahí, el cambio de nombre no tiene efecto (el `.env` manda sobre el valor por omisión). Al arrancar, mongoAPI registra `Cola "…" lista.` y auditAPI `Consumiendo la cola "…"`: comprueba que ambas muestren `eventos-seguridad`.

### Eventos

| Categoría | Eventos |
|---|---|
| `SECURITY` | `LOGIN_SUCCESS`, `LOGIN_FAILED` (con el motivo real), `LOGOUT`, `TOKEN_INVALID`, `TOKEN_EXPIRED`, `SESSION_REVOKED`, `ACCESS_DENIED` (operación y motivo), `RBAC_UNAVAILABLE`, `LOGIN_RATE_LIMITED` (`scope`), `TOKEN_REFRESHED` (`familyId`, `jti` nuevo), `REFRESH_FAILED` (con el motivo real), `REFRESH_REUSED` (`familyId`), `SESSIONS_REVOKED` (`logoutAllDevices`) |
| `ADMIN` | `USER_REGISTERED`, `ROLE_CHANGED`, `STORE_ASSIGNMENT_CHANGED`, `SESSIONS_REVOKED` (cambio de rol o de sucursales; sesiones y familias de refresh tokens revocadas), `STORE_CREATED`, `STORE_UPDATED`; alta de tiendas (solo ids): `STORE_APPLICATION_SUBMITTED`, `STORE_APPLICATION_DOCUMENT_ACCESSED`, `STORE_APPLICATION_REVIEW_STARTED`, `STORE_APPLICATION_CHANGES_REQUESTED`, `STORE_APPLICATION_REJECTED`, `STORE_APPLICATION_APPROVED`, `STORE_PROVISIONED`; cuenta de pagos de la sucursal (solo ids y estados): `STORE_PAYMENT_ACCOUNT_CREATED`, `STORE_PAYMENT_CAPABILITY_CHANGED` |
| `CATALOG` | `CATEGORY_CREATED`, `PRODUCT_CREATED`, `PRODUCT_UPDATED` (cambios `{ from, to }`, p. ej. precio), `PRODUCT_ACTIVE_CHANGED`, `STOCK_SET`, `DISCOUNT_ADDED`, `DISCOUNT_REMOVED`, `PACKAGE_CREATED`, `PACKAGE_UPDATED`, `PACKAGE_ACTIVE_CHANGED` |
| `ORDER` | `ORDER_CREATED`, `ORDER_STATUS_CHANGED` (`from → to` y quién), `ORDER_PAYMENT_STATUS_CHANGED` (pago con tarjeta, `from → to`), `ORDER_REJECTED` (`PRICE_CHANGED`, `QUOTE_*`, `CART_*`, `MIXED_STORES`, `STORE_MISMATCH`, stock insuficiente), `DELIVERY_ACCEPTED` y `DELIVERY_RELEASED` (objetivo la orden; `metadata.driverId` es el repartidor que la aceptó o al que se le quitó) |

Los eventos de productos, paquetes, descuentos y stock (`CATALOG`) y los de órdenes `ORDER_CREATED`, `ORDER_STATUS_CHANGED`, `DELIVERY_ACCEPTED` y `DELIVERY_RELEASED` llevan la sucursal en `metadata.storeId`. `CATEGORY_CREATED` no la lleva (las categorías son globales) y `ORDER_REJECTED` tampoco (la compra no llegó a tener sucursal).

`ACCESS_DENIED` y `ORDER_REJECTED` se registran en un solo lugar: un plugin de Apollo (`auditPlugin` en `infrastructure/events.js`) que revisa los errores de cada operación. Excepción: el `UNAUTHENTICATED` de `reportDriverLocation` no se registra (la app lo manda cada 3 s; ver sección 6, "Reparto: ubicación del repartidor"); su `FORBIDDEN` sí. Nunca se registran contraseñas, hashes ni tokens (ver "Qué lleva y qué no lleva cada evento").

Sobre de cada mensaje:

```javascript
{
  eventId: "uuid",            // lo genera el productor: idempotencia
  type: "PRODUCT_UPDATED",
  category: "CATALOG",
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

### Tablas en ScyllaDB (keyspace `auditoria`)

Diseño por consulta: cada evento se escribe (batch con log) en las tablas que le corresponden, ordenadas de lo más reciente a lo más antiguo.

| Tabla | Clave de partición | Responde | Consulta GraphQL |
|---|---|---|---|
| `events_by_day` | `(category, day)` | "eventos de seguridad de hoy" | `auditEvents(category, day, type, limit)`, `auditSummary(day)` |
| `events_by_actor` | `(actor_id)` | "qué hizo este usuario" (no se escribe para `ANONYMOUS`) | `auditByActor(actorId, limit)` |
| `events_by_target` | `(target_type, target_id)` | "historia de la orden X", "historial de precios del producto Y" | `auditByTarget(targetType, targetId, limit)` |
| `logs_eventos` | `(fecha_dia, tipo_evento)` | "eventos de un tipo en un día" (es la tabla que se revisa con `cqlsh`) | ninguna: no la lee la API, es la vista directa de la bitácora |

- `day` es la fecha UTC del evento (`YYYY-MM-DD`).
- `AuditEvent.actor` es la entidad `User` federada: el gateway la completa con el subgrafo `pickaroo` (nombre, correo…).
- El worker (`worker-auditoria.js`, prefetch 50, `ack` manual) hace `ack` solo después de escribir. Si la escritura falla, el mensaje vuelve a la cola (`nack` con reencolado) tras 5 segundos. Si ScyllaDB no está listo al arrancar, auditAPI no consume y los eventos esperan en RabbitMQ.
- El `eventId` lo pone el productor, así que un mensaje reentregado reescribe la misma fila. Los mensajes del formato anterior (`{ event, payload }`) también se aceptan.
- auditAPI valida el mismo JWT y la misma sesión de Redis que mongoAPI, y exige el permiso `audit:view` (solo ADMIN).

#### `logs_eventos`: diseño Query-First

La pregunta que manda es **"¿qué eventos de tipo X hubo el día Y?"** (por ejemplo, todos los `LOGIN_FAILED` de hoy). El modelo sale de ella:

- **Clave de partición compuesta `((fecha_dia, tipo_evento))`.** Toda la respuesta vive en una sola partición, así que la consulta lee un único nodo y sin `ALLOW FILTERING`. Una partición solo guarda un tipo en un día: está acotada y no crece sin límite como lo haría una partición por tipo solo. Separar por tipo también reparte la escritura entre muchas particiones (un pico de `LOGIN_FAILED` no satura a las particiones de otros tipos).
- **Clustering `(timestamp, evento_id)`.** `timestamp` ordena por hora; `evento_id` (`timeuuid`) desempata eventos del mismo instante, de modo que dos eventos con la misma marca de tiempo no se pisan.
- **Orden físico `CLUSTERING ORDER BY (timestamp DESC, evento_id DESC)`.** Lo más reciente se lee primero y sin ordenar en memoria: el disco ya está en ese orden.
- **Escritura idempotente.** `evento_id` es un `timeuuid` derivado del `eventId` del productor (la hora es la de `occurredAt`; el resto sale de su sha1). Un mensaje que RabbitMQ reentrega reescribe la misma fila en lugar de duplicarla.
- Se escribe en el mismo batch con log que las otras tres tablas, con sentencias preparadas (`prepare: true`) y `ack` solo cuando ScyllaDB confirmó (`services/auditAPI/src/worker-auditoria.js`).

Comandos para revisarla (ScyllaDB debe estar arriba y el worker haber guardado algún evento):

```bash
# Los últimos eventos guardados
docker exec -it pickaroo-scylladb cqlsh -e "SELECT * FROM auditoria.logs_eventos LIMIT 20;"

# Los LOGIN_FAILED de un día, del más reciente al más antiguo
docker exec -it pickaroo-scylladb cqlsh -e "SELECT * FROM auditoria.logs_eventos WHERE fecha_dia = '2026-11-18' AND tipo_evento = 'LOGIN_FAILED';"

# La definición (clave de partición, clustering y orden físico)
docker exec -it pickaroo-scylladb cqlsh -e "DESCRIBE TABLE auditoria.logs_eventos;"
```

**Keyspace.** El keyspace por omisión es `auditoria` (`SCYLLADB_KEYSPACE` lo cambia). Versiones anteriores usaban `pickaroo_audit`; en las bases de desarrollo que ya existen ese keyspace queda abandonado: su historial sigue ahí, pero la API no lo ve hasta que se vuelva a poner `SCYLLADB_KEYSPACE=pickaroo_audit`. `auditoria` empieza vacío: `logs_eventos` y las otras tres tablas solo contienen los eventos guardados desde el cambio.

### Telemetría de seguridad asíncrona (Bloque B: RabbitMQ)

Esta sección relaciona el enunciado del Bloque B ("Telemetría de Seguridad Asíncrona con RabbitMQ") con el código. La API publica los eventos de seguridad en una cola y un worker aparte los consume; la petición del usuario nunca espera ni depende de RabbitMQ.

| Enunciado | Implementación |
|---|---|
| Productor `rabbitmq.js` | `services/mongoAPI/src/infrastructure/rabbitmq.js`: conexión, `assertQueue` durable, publicación `persistent`, reconexión. `infrastructure/events.js` arma el evento (`emitEvent`) y llama a `publish`; `infrastructure/security-events.js` tiene las fábricas de los cuatro eventos |
| Cola `eventos-seguridad` | Valor por omisión en productor y worker; `RABBITMQ_QUEUE` lo cambia en los dos (`services/auditAPI/src/queue.js` y `rabbitmq.js` comparten el mismo valor; `scripts/queue-name.test.js` lo comprueba) |
| Eventos `LOGIN_FAILED`, `LOGIN_SUCCESS`, `USER_REGISTERED`, `ROLE_CHANGED` | Mismos nombres en el código: `login` (`auth.js`) emite `LOGIN_FAILED` y `LOGIN_SUCCESS`; `createUser` (`index.js`) emite `USER_REGISTERED`; `assignRole` (`auth.js`, cuando un administrador cambia el rol de un usuario) emite `ROLE_CHANGED`. Los dos últimos viajan con `category: "ADMIN"`; los de login, con `"SECURITY"`. Los demás eventos de la sección "Eventos" usan la misma cola |
| Sin contraseñas ni tokens (CWE-532) | Ver "Qué lleva y qué no lleva cada evento" |
| Worker con prefetch 50 y `ack`/`nack` manual | `services/auditAPI/src/worker-auditoria.js` (el servicio auditAPI): `prefetch(50)` (`RABBITMQ_PREFETCH`), `ack` tras escribir en ScyllaDB, `nack` con reencolado tras 5 s si la escritura falla; un mensaje que no es JSON válido se confirma y se descarta; un evento que falla 5 veces seguidas al guardarse (mismo `eventId`) se descarta con `nack` sin reencolar y una línea de error, para que un mensaje venenoso no se reintente para siempre. Si el canal o la conexión se cierran, el worker reconecta con un único bucle de reintento (cada 5 s). `RABBITMQ_PREFETCH` solo acepta enteros decimales de 1 a 65535; otro valor usa 50 y deja un aviso |
| Log de cada evento en consola | El worker imprime una línea por evento (abajo) |
| Fail-safe con el broker caído | Un login válido sigue funcionando y solo se registra un aviso (abajo) |

#### Qué lleva y qué no lleva cada evento

| Evento | Quién y cuándo | `actorId` / `actorRole` | `reason` | `metadata` |
|---|---|---|---|---|
| `LOGIN_FAILED` | `login` con correo inexistente, contraseña incorrecta, correo sin verificar o cuenta desactivada | el usuario (o `ANONYMOUS`) | texto fijo: `Correo no registrado`, `Contraseña incorrecta`, `Correo sin verificar` o `Cuenta desactivada` | `{ email }` (el correo normalizado; si lo escrito no tiene `@`, se guarda `[invalid-email]` porque suele ser una contraseña escrita en el campo equivocado) |
| `LOGIN_RATE_LIMITED` | `login` rechazado por el límite de intentos | `ANONYMOUS` | `Demasiados intentos de inicio de sesión` | `{ scope }` (`ip`, `email` o ambos: qué contador se agotó); ni el correo ni su hash |
| `LOGIN_SUCCESS` | `login` correcto | el usuario y su rol | `Autenticación correcta` | `{ jti, familyId, permissions, stores }` (identificadores y conteos) |
| `USER_REGISTERED` | `createUser`: registro abierto o alta por un administrador | quien lo hizo | `Registro abierto` o `Alta hecha por un administrador` | `{ email, role }` |
| `ROLE_CHANGED` | `assignRole` | el administrador; objetivo: el usuario | `Rol X → Y` | `{ from, to }` |

Todos llevan además `eventId`, `ip`, `userAgent`, `success` y `occurredAt` (ver el sobre de la sección "Eventos"). **Nunca** llevan la contraseña (ni la escrita ni su hash), el JWT ni el refresh token. Tres capas:

1. Las fábricas de `security-events.js` no reciben esos datos: no hay por dónde colarlos. El `reason` de `LOGIN_FAILED` es un texto fijo, no repite lo que escribió el usuario.
2. `emitEvent` trunca cada texto a 512 caracteres (`ip` y `userAgent`, a 256) antes de revisarlo y pasa `metadata` por `scrubMetadata`: borra, a cualquier profundidad, las claves que coincidan con `/pass(word)?|token|secret|hash|authorization|jwt|refresh/i` (excepto los identificadores `jti`, `familyId` y el conteo `refreshFamilies`) y tacha con `[REDACTED]` los valores con forma de JWT, de hash `scrypt$…` o de refresh token (también en `reason`).
El login rechaza con `INVALID_CREDENTIALS`, sin consultar la base, un correo de más de 320 caracteres (también queda como `LOGIN_FAILED`, truncado).
3. El worker no imprime `metadata`, `reason` ni `userAgent`.

Línea del worker por cada evento (los campos van sin saltos de línea ni caracteres de control, con tope de 80 caracteres y sin marcas bidireccionales ni de ancho cero, para que un valor hostil no falsifique líneas del log):

```
📥 [SECURITY] LOGIN_FAILED actor=ANONYMOUS role=- success=false ip=::1 at=2026-11-17T18:00:00.000Z → ScyllaDB
```

#### Fail-safe y reconexión del productor

- `initEvents()` no bloquea el arranque ni lanza: si RabbitMQ no responde, la API arranca y reintenta.
- Si el broker se cae (o nunca estuvo), `publish` descarta el evento sin esperar y deja **un solo** aviso por caída (`⚠️  RabbitMQ no disponible…`), no uno por evento. La petición (login, compra…) no se retrasa ni falla.
- La reconexión es automática con espera exponencial: 1 s, 2 s, 4 s… hasta 30 s; al reconectar vuelve a 1 s, se registra `🔁 RabbitMQ reconectado` y se arma de nuevo el aviso único para la siguiente caída. Mientras el broker no responda, el motivo de cada reintento fallido se repite como mucho una vez por minuto. Si el canal se llena (`sendToQueue` devuelve `false`) o el broker bloquea la conexión (`blocked`), los eventos también se omiten, con un solo aviso, hasta el `drain` / `unblocked`. Los eventos publicados durante la caída se pierden (no hay buffer): es telemetría, no una cola de negocio.

#### Cómo comprobar cada fila de validación

Requisitos: `docker compose up -d`, las dependencias instaladas y `SEED=true` en el `.env` raíz la primera vez (usuarios de la sección 11). Panel de RabbitMQ: `http://localhost:15672/`, usuario `guest`, contraseña `guest` (las de `docker-compose.yml`). Las peticiones van al Gateway (`http://localhost:4000/`); abajo, con `curl`:

```bash
# Login con la contraseña equivocada
curl -s http://localhost:4000/ -H "content-type: application/json" \
  -d '{"query":"mutation($i: LoginInput!){ login(input:$i){ token } }","variables":{"i":{"email":"admin@carnyfrut.mx","password":"incorrecta-123"}}}'
```

1. **Credenciales incorrectas: error al cliente y `LOGIN_FAILED` en RabbitMQ.** Para ver el mensaje en la cola el worker (auditAPI) debe estar detenido; si no, lo consume al instante. El Gateway necesita a auditAPI para componer el esquema al arrancar, así que se levantan los tres en terminales separadas (`npm run dev:campamentos`, `npm run dev:auditoria`, `npm run dev:gateway`) y, cuando el Gateway ya responde, se detiene solo la terminal de auditAPI con Ctrl+C. Ejecutar el `curl` de arriba: responde con `extensions.code` `INVALID_CREDENTIALS` ("Credenciales inválidas.") y, en el panel, *Queues → eventos-seguridad* pasa a **Ready: 1**.
2. **El JSON del mensaje no tiene contraseña.** En *Queues → eventos-seguridad → Get messages* (Ack mode: `Nack message requeue true`, Messages: 1) el cuerpo es el sobre con `"type":"LOGIN_FAILED"`, `"reason":"Contraseña incorrecta"` y `"metadata":{"email":"admin@carnyfrut.mx"}`; no existe ningún campo `password` y el texto `incorrecta-123` no aparece. Con `Nack message requeue true` el mensaje se queda en la cola.
3. **Arrancar el worker: loguea cada evento y la cola baja a 0.** Con mensajes acumulados (repetir el paso 1 y hacer también un login válido, `admin@carnyfrut.mx` / `Admin1234`, para tener `LOGIN_SUCCESS`), arrancar el worker, que es el servicio auditAPI: `npm run dev:auditoria` (necesita ScyllaDB arriba). Imprime una línea `📥 [SECURITY] … → ScyllaDB` por evento y en el panel *Ready* y *Unacked* llegan a 0. Los eventos quedan en ScyllaDB: `auditEvents(category: SECURITY, day: …, type: "LOGIN_FAILED")` (permiso `audit:view`, ADMIN).
4. **Broker detenido: un login válido sigue funcionando.** Con la API en marcha: `docker stop pickaroo-rabbitmq`. Hacer un login con credenciales válidas (`admin@carnyfrut.mx` / `Admin1234`): responde con el token normalmente y la consola de mongoAPI muestra un único `⚠️  RabbitMQ no disponible…` por caída (mientras tanto reintenta con espera creciente). Después `docker start pickaroo-rabbitmq`: en unos segundos aparece `🔁 RabbitMQ reconectado` y los eventos nuevos vuelven a llegar a la cola. Nunca usar `docker compose down -v`: borra los volúmenes con los datos.

Para ver `USER_REGISTERED` (mutación `createUser`, registro abierto) y `ROLE_CHANGED` (`assignRole` con el token del administrador) basta ejecutarlas con la misma preparación.

Pruebas unitarias (sin Docker): `services/mongoAPI/test/domain/rabbitmq.test.js` (cola por omisión y `RABBITMQ_QUEUE`, espera exponencial, un aviso por caída, reconexión), `security-events.test.js` (limpieza de secretos y cuatro eventos sin datos sensibles), `services/auditAPI/test/worker-auditoria.test.js` (línea de log, `ack`/`nack`, prefetch) y `scripts/queue-name.test.js`.

## 10. Configuración y ejecución local

### Requisitos

- Node.js compatible con las versiones de Apollo Server declaradas en los paquetes.
- npm con soporte para workspaces.
- Docker Desktop o un motor Docker con Docker Compose activo.
- Puertos `27017`, `5672`, `15672`, `6379`, `8001`, `7474`, `7687`, `9042`, `4000`, `4001` y `4003` disponibles.

### Instalar dependencias

Desde la raíz de PickarooAPI:

```bash
npm install
```

El proyecto utiliza workspaces para `gateway` y `services/*`. También existe `npm run install:all`, que ejecuta `npm install`. El `.gitignore` actual excluye `package-lock.json`; la instalación no queda fijada por un lockfile versionado en el repositorio.

### Variables de mongoAPI

Para el arranque habitual, copia la plantilla raíz **`.env.example`** a **`.env`** y define los valores de los servicios allí. Las opciones siguientes describen las variables de mongoAPI; también se aceptan en los archivos locales por servicio para conservar compatibilidad con ejecuciones antiguas.

Crear **`services/mongoAPI/.env`** solo si ejecutas el servicio directamente sin el preloader raíz:

```dotenv
MONGODB_URI=mongodb://admin:CONTRASENA_DEL_COMPOSE@localhost:27017/pickaroodb?authSource=admin
PORT_CAMPAMENTOS=4001
RABBITMQ_URL=amqp://guest:guest@localhost:5672
RABBITMQ_QUEUE=eventos-seguridad
REDIS_URL=redis://default:pickaroo123@localhost:6379
JWT_SECRET=CAMBIAR_POR_UN_SECRETO_LARGO_Y_ALEATORIO
JWT_TTL_SECONDS=3600
REFRESH_TTL_SECONDS=2592000
REFRESH_REUSE_GRACE_SECONDS=10
LOGIN_RATE_LIMIT_IP_MAX=20
LOGIN_RATE_LIMIT_EMAIL_MAX=8
LOGIN_RATE_LIMIT_WINDOW_SECONDS=600
SEED=false
```

`REDIS_URL` coincide con la contraseña (`--requirepass`) del servicio `redis` del Compose y es también el valor de respaldo del código. `JWT_SECRET` debe definirse: si falta, el servicio genera uno aleatorio al arrancar y todos los tokens dejan de ser válidos en cada reinicio. `JWT_TTL_SECONDS` es la vida del token de acceso y de su sesión (1 hora por omisión); `REFRESH_TTL_SECONDS`, la de cada refresh token (30 días por omisión; cada canje entrega uno con la vida completa); `REFRESH_REUSE_GRACE_SECONDS`, la ventana de gracia de un canje (10 s por omisión, 0 la desactiva). `LOGIN_RATE_LIMIT_IP_MAX`, `LOGIN_RATE_LIMIT_EMAIL_MAX` y `LOGIN_RATE_LIMIT_WINDOW_SECONDS` son los intentos fallidos de login permitidos por IP y por correo dentro de la ventana (20, 8 y 600 s por omisión; un valor inválido usa el de omisión). Para generar uno:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Neo4j (los valores de respaldo coinciden con el Compose):

```dotenv
NEO4J_URI=bolt://localhost:7687
NEO4J_USERNAME=neo4j
NEO4J_PASSWORD=pickaroo123
```

`STORE_APPLICATION_ENCRYPTION_KEY` cifra la CLABE y el número de identificación de las solicitudes de alta de tienda (AES-256-GCM): base64 de exactamente 32 bytes (`openssl rand -base64 32`). Si falta o no es válida, mongoAPI arranca igual, registra un error y el alta de tiendas queda desactivada (`SERVICE_UNAVAILABLE`, `service: STORE_APPLICATION`), en cualquier entorno. En desarrollo, `STORE_APPLICATION_ALLOW_DEV_KEY=true` usa en su lugar una llave derivada fija y pública (con un aviso); en producción se ignora. Cambiar la llave deja ilegibles los datos ya cifrados.

`CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` y `CLOUDINARY_API_SECRET` sirven a las imágenes públicas del catálogo y a los documentos privados de las solicitudes de alta de tienda. Sin ellas mongoAPI arranca igual; la carga de documentos responde `SERVICE_UNAVAILABLE` (`service: STORE_APPLICATION_DOCUMENTS`).

`SECRET_STRIPE_KEY`, `PUBLISHABLE_STRIPE_KEY`, `STRIPE_ACCOUNTS_WEBHOOK_SECRET`, `STRIPE_PAYMENTS_WEBHOOK_SECRET` y `PORT_WEBHOOKS` configuran los pagos con Stripe Connect (sección 2, "Pagos con Stripe Connect"). Sin ellas mongoAPI arranca igual y las mutaciones de pagos responden `SERVICE_UNAVAILABLE` (`service: PAYMENTS`).

Opcionales: `CACHE_TTL_PRODUCT` (120), `CACHE_TTL_USER` (3600), `DRIVER_LOCATION_TTL_SECONDS` (600; vida de la última ubicación del repartidor, entero de 1 a 86400: cualquier otro valor usa el de 600) y `CACHE_DEBUG=true`.

`npm run migrate` (desde la raíz) aplica las migraciones de datos con este mismo `MONGODB_URI`, sin arrancar la API. No hace falta en el uso normal: mongoAPI las corre al arrancar.

### Variables de auditAPI

El arranque habitual comparte `JWT_SECRET` y `REDIS_URL` desde el `.env` raíz. Si ejecutas auditAPI directamente, conserva compatibilidad con **`services/auditAPI/.env`** y con los valores faltantes de **`services/mongoAPI/.env`**. En producción ambos servicios deben recibir el mismo `JWT_SECRET`.

```dotenv
PORT_AUDITORIA=4003
SCYLLA_HOST=127.0.0.1
SCYLLA_PORT=9042
SCYLLA_KEYSPACE=auditoria
RABBITMQ_URL=amqp://guest:guest@localhost:5672
# RABBITMQ_QUEUE=eventos-seguridad  (por omisión; debe ser el mismo valor que en mongoAPI)
# RABBITMQ_PREFETCH=50              (por omisión)
```

Sustituir `CONTRASENA_DEL_COMPOSE` por el valor de `MONGO_INITDB_ROOT_PASSWORD` del YAML. Si contiene caracteres reservados de una URI, deben codificarse. El usuario y contraseña deben coincidir con los que inicializaron el volumen de MongoDB; editar el YAML no cambia automáticamente las credenciales de un volumen existente.

El valor de respaldo del código es `mongodb://localhost:27017/pickaroodb`, sin autenticación. Para el MongoDB autenticado del Compose se necesita la URI completa.

### Variables del Gateway

Crear **`gateway/.env`** solo para ejecutar el gateway directamente sin el preloader raíz:

```dotenv
PORT_GATEWAY=4000
TRUST_PROXY_HOPS=0
PORT_CAMPAMENTOS=4001
PORT_AUDITORIA=4003
```

`PORT_WEBHOOKS` (4002) es el puerto del receptor de webhooks de Stripe de mongoAPI: el Gateway le reenvía `POST /webhooks/stripe/accounts` y `POST /webhooks/stripe/payments` (o a `WEBHOOKS_MONGO_URL`, si se define). Debe ser el mismo valor en los dos procesos.

`PORT_CAMPAMENTOS` conserva un nombre del boilerplate, pero configura el puerto de mongoAPI. Con `npm run dev`, un solo `.env` raíz se comparte entre procesos; los archivos por servicio solo completan valores ausentes.

`TRUST_PROXY_HOPS` configura cuántos proxies numéricos se confían en el Gateway. Para peticiones directas locales se usa `0`, por lo que el valor recibido en `X-Forwarded-For` no cambia la IP del socket. En Render la plantilla declara `1`: Render agrega la IP visitante al final de la cadena y Express calcula `req.ip` desde el proxy inmediato hacia el cliente. El Gateway reenvía esa IP resuelta como un solo valor a los subgrafos; no se debe leer manualmente el primer elemento ni habilitar `trust proxy=true`. La configuración admite enteros de `0` a `8` y el proceso falla al iniciar si el valor no es válido. Si cambia la topología de ingreso de Render, verifica la cadena real antes de modificar el número.

### Levantar servicios

Desde la raíz:

```bash
docker compose up -d
npm run dev
```

`npm run dev` arranca mongoAPI, auditAPI y el Gateway. Para arrancarlos por separado, cada uno en su terminal:

```bash
npm run dev:campamentos
```

```bash
npm run dev:auditoria
```

```bash
npm run dev:gateway
```

ScyllaDB tarda alrededor de un minuto en aceptar conexiones después de `docker compose up`; auditAPI reintenta solo y empieza a consumir cuando está listo.

El comando `dev:campamentos` apunta a `services/mongoAPI`; no se debe sustituir por un nombre de script que no esté definido en `package.json`.

### Pruebas

Desde la raíz, sin levantar Docker:

```bash
npm test
```

Ejecuta las pruebas unitarias de configuración (`gateway/test/`, `services/auditAPI/test/` y `scripts/*.test.js`: puertos, subgrafos, ScyllaDB y arranque de producción), las del dominio y del contrato de errores (`services/mongoAPI/test/`, con el ejecutor integrado de Node; incluye una guardia estática que revisa el código de ambos subgrafos), `npm run schema:check` y `npm run rbac:check`, de modo que un `schema/api.graphql` o un `scripts/init-rbac.cql` desactualizados también hacen fallar el comando. Termina con código distinto de cero si algo falla.

| Servicio | Dirección local |
|---|---|
| Gateway GraphQL | `http://localhost:4000/` |
| Subgrafo mongoAPI | `http://localhost:4001/graphql` |
| Subgrafo auditAPI | `http://localhost:4003/graphql` |
| Webhooks de Stripe (receptor de mongoAPI) | `http://127.0.0.1:4002/webhooks/stripe/accounts` (público: `http://localhost:4000/webhooks/stripe/accounts`) |
| MongoDB | `localhost:27017`, base recomendada `pickaroodb` |
| RabbitMQ AMQP | `localhost:5672` |
| Panel RabbitMQ | `http://localhost:15672/` |
| Redis Stack | `localhost:6379` |
| RedisInsight | `http://localhost:8001/` |
| Neo4j Browser | `http://localhost:7474/` (usuario `neo4j`) |
| Neo4j Bolt | `localhost:7687` |
| ScyllaDB (CQL) | `localhost:9042`, keyspace `auditoria` |

El Gateway intenta componer los subgrafos hasta 15 veces, con una espera de dos segundos entre fallos. mongoAPI y auditAPI deben estar disponibles dentro de ese periodo (auditAPI responde aunque ScyllaDB aún no esté listo).

### Pruebas de integración

Con el Compose arriba (`docker compose up -d`), desde la raíz:

```bash
npm run test:integration
```

Prueban la API completa por HTTP, a través de un Gateway propio y con los usuarios del seed: inicio de sesión por rol y su límite de intentos, el modelo RBAC en Neo4j (restricciones, `MenuNode`, `CAN_ACCESS` de cada ruta, `canAccessRoute` y `myMenu` por rol, y que `scripts/init-rbac.cql` deja el mismo catálogo que `bootstrapRbac`), refresh tokens (rotación, ventana de gracia, reutilización, canjes simultáneos, vencimiento, cierre de sesión por dispositivo y en todos, revocación por cambios de acceso, TTL de cada clave en Redis), permisos por familia y por sucursal, catálogo, carrito y compra con cotización, ciclo de pedidos, reparto (entregas disponibles, aceptaciones simultáneas, una entrega activa por repartidor, liberar, la ruta del repartidor asignado), ubicación del repartidor (quién reporta y quién lee, validación, límite de 1 por segundo, TTL, un solo reloj con puntos guardados del futuro, borrado al entregar o cancelar, que la bitácora no se llene y la escritura atómica en Redis), bitácora, el marketplace (catálogo, carrito, compras, permisos y reportes por sucursal) y la migración de `storeId` (corre `migrate.js` dos veces contra `pickaroodb_it`). Están en `test/integration/` (fuera de `services/mongoAPI/test/`, así `npm test` sigue siendo rápido y sin Docker) y usan el ejecutor integrado de Node. Una corrida tarda alrededor de minuto y medio (la prueba de vencimiento del refresh token espera a que caduque).

- **Qué arranca:** su propia copia de mongoAPI, auditAPI y el Gateway como procesos `node` (sin `--watch`) en los puertos 5001, 5003 y 5000, con la base `pickaroodb_it` sembrada (`SEED=true`), un `JWT_SECRET` nuevo en cada corrida, `REFRESH_TTL_SECONDS=10` (para probar el vencimiento), `REFRESH_REUSE_GRACE_SECONDS=2` (para probar lo que pasa después de la ventana), `DRIVER_LOCATION_TTL_SECONDS=120` (distinto del de 600 para comprobar que la clave usa el configurado), `LOGIN_RATE_LIMIT_EMAIL_MAX=3` (para probar el límite de login con pocos intentos), `LOGIN_RATE_LIMIT_IP_MAX=1000` (todas las pruebas llegan desde la misma IP; el alcance por IP se prueba con los scripts directamente) y la limpieza borra los contadores `auth-login:*` y la base lógica 1 de Redis (la 0 es la del dev). Neo4j, RabbitMQ (cola `eventos-seguridad`) y ScyllaDB son los mismos contenedores. La configuración va en el entorno de cada proceso: no lee ni escribe archivos `.env`. La contraseña de MongoDB sale de `docker-compose.yml` (o de `IT_MONGO_PASSWORD`) y no se imprime. Espera el `Seed OK` y a que el Gateway responda; al terminar, también si una prueba falla o con Ctrl+C, detiene sus procesos. Los puertos se cambian con `IT_GATEWAY_PORT`, `IT_MONGOAPI_PORT` e `IT_AUDITAPI_PORT`. Sin `STRIPE_*` ni `WEBHOOKS_*` (los pagos quedan desactivados) y con `PORT_WEBHOOKS` en 5002 (`IT_WEBHOOKS_PORT`), donde nada escucha: el webhook que llega al Gateway de pruebas responde 503.
- **No toca los datos del dev:** puede correr con `npm run dev` levantado. Antes y después compara los documentos por colección de `pickaroodb`, las sucursales en Neo4j y que el Gateway de `:4000` responda; si algo cambió, la corrida falla (usar la app del dev mientras corre también lo marcaría).
- **Limpieza:** borra de Neo4j los nodos `User` y `Store` con los ids de `pickaroodb_it`; de Redis, las sesiones (por `jti`), los refresh tokens con sus marcas de usado, sus registros de gracia y sus familias, carritos, cotizaciones, ubicaciones del repartidor (`driver:loc:<orderId>`), pedidos recientes y copias de caché de esos ids; y elimina `pickaroodb_it`. Si una corrida anterior quedó a medias, limpia sus restos al empezar. El catálogo RBAC de Neo4j (roles, permisos, rutas y menú) es compartido: el mongoAPI de pruebas lo vuelve a escribir igual al arrancar, y la prueba del script lo aplica dos veces y termina con `bootstrapRbac`.
- **Lo que no se limpia:** las filas de auditoría en ScyllaDB (la bitácora es inmutable) y los mensajes de RabbitMQ. El auditAPI del dev y el de pruebas consumen la misma cola y escriben en la misma ScyllaDB, así que cualquiera de los dos puede guardar un evento de la corrida; las pruebas de bitácora consultan hasta que aparece.
- **Sin Docker:** si un servicio del Compose no responde, las pruebas se omiten con un mensaje (`integration tests skipped: MongoDB not reachable on localhost:27017`) y el comando termina con código 0. Nunca arranca Docker ni contenedores.

### Persistencia y apagado

Compose utiliza `mongo:8.0`, `rabbitmq:3.13-management`, `redis/redis-stack:latest`, `neo4j:5.26` y `scylladb/scylla:5.4` (modo desarrollo, 1 CPU, 750 MB), con la red `pickaroo-network` y los volúmenes:

- `mongodb_data`, montado en `/data/db`.
- `rabbitmq_data`, montado en `/var/lib/rabbitmq`.
- `redis_data`, montado en `/data` (Redis con `--appendonly yes`, así las sesiones sobreviven a un reinicio del contenedor).
- `neo4j_data`, montado en `/data` del contenedor de Neo4j.
- `scylla_data`, montado en `/var/lib/scylla`.

```bash
docker compose ps
docker compose logs --tail=100 mongodb rabbitmq redis neo4j scylladb
docker compose down
```

`down` conserva los volúmenes; `down -v` los elimina (y con ellos las sesiones y el caché). MongoDB está configurado como standalone, sin replica set. Si el MongoDB, RabbitMQ, Redis, Neo4j o ScyllaDB de HITO1 (o de otro proyecto) sigue publicando los puertos `27017`, `5672`, `6379`, `8001`, `7474`, `7687` o `9042`, ambos Compose no podrán utilizarlos simultáneamente.

## 11. Datos de demostración

Para habilitar el seed, establecer `SEED=true` en el `.env` raíz y reiniciar el proceso. La carga se ejecuta después de iniciar el servidor, por lo que debe esperarse al mensaje `Seed OK` antes de consultar los ejemplos.

En una base vacía crea dos negocios independientes del marketplace:

- La sucursal `CARNYFRUT Centro`, con tarifa de reparto de $35 y envío gratuito desde $400 después de descuentos.
- La sucursal `Frutería La Huerta` (Calle Libertad 450, Col. Obrera), con tarifa de reparto de $25 y envío gratuito desde $250.
- Diez usuarios de demostración (contraseñas solo de desarrollo). El seed asigna la contraseña también a usuarios demo ya existentes que no tengan una.

  | Correo | Rol | Sucursal / acceso | Contraseña | Variable para cambiarla |
  |---|---|---|---|---|
  | `admin@carnyfrut.mx` | ADMIN | todas (`scope:all_stores`) | `Admin1234` | `SEED_ADMIN_PASSWORD` |
  | `gerente@carnyfrut.mx` | MANAGER | CARNYFRUT Centro | `Manager1234` | `SEED_MANAGER_PASSWORD` |
  | `empleado@carnyfrut.mx` | STAFF | CARNYFRUT Centro | `Staff1234` | `SEED_STAFF_PASSWORD` |
  | `repartidor@carnyfrut.mx` | DELIVERY | CARNYFRUT Centro | `Delivery1234` | `SEED_DELIVERY_PASSWORD` |
  | `repartidor2@carnyfrut.mx` | DELIVERY | CARNYFRUT Centro | `Delivery1234` | `SEED_DELIVERY2_PASSWORD` |
  | `dueno@lahuerta.mx` | OWNER | Frutería La Huerta (`OWNS`) | `Owner1234` | `SEED_HUERTA_OWNER_PASSWORD` |
  | `gerente@lahuerta.mx` | MANAGER | Frutería La Huerta | `Manager1234` | `SEED_HUERTA_MANAGER_PASSWORD` |
  | `empleado@lahuerta.mx` | STAFF | Frutería La Huerta | `Staff1234` | `SEED_HUERTA_STAFF_PASSWORD` |
  | `repartidor@lahuerta.mx` | DELIVERY | Frutería La Huerta | `Delivery1234` | `SEED_HUERTA_DELIVERY_PASSWORD` |
  | `cliente@demo.mx` | CUSTOMER (con dirección predeterminada) | — | `Cliente1234` | `SEED_CUSTOMER_PASSWORD` |

- En Neo4j, los diez usuarios con su rol, el personal asignado a su sucursal (`WORKS_AT`) y el propietario de La Huerta (`OWNS`). Un rol ya existente en el grafo no se cambia. Si Neo4j no está arriba durante el seed, el personal queda sin sucursal hasta volver a ejecutarlo.
- Catorce pedidos de demostración idempotentes: uno por cada estado permitido en cada sucursal. No reservan ni descuentan inventario; incluyen direcciones de ejemplo para entrega y dos pedidos `IN_DELIVERY` (uno por tienda) con repartidor y ubicación en Redis. Al volver a ejecutar el seed, la ubicación se renueva respetando el TTL configurado.
- Cuatro categorías globales: Carnes, Frutas, Verduras y Abarrotes.
- En CARNYFRUT Centro: once productos y un paquete familiar para carne asada con ocho productos; una promoción del 15% incrustada en el producto Plátano.
- En Frutería La Huerta: seis productos de Frutas y Verduras (manzana, naranja, aguacate, jitomate, chile jalapeño y papa) y el paquete "Canasta para guacamole y salsa" con tres de ellos.

Con dos repartidores en CARNYFRUT Centro se puede ver la carrera por una orden: los dos aceptan la misma orden lista y solo uno gana (el otro recibe `ORDER_NOT_AVAILABLE`, `TAKEN`).

El seed no crea pedidos ni listas de compra. Busca registros existentes por nombre o correo (productos y paquetes, por nombre dentro de su sucursal) y no sobrescribe sus datos comerciales. Esta estrategia evita duplicados en ejecuciones secuenciales normales, pero los nombres de producto, paquete y sucursal no tienen un índice único que garantice lo mismo ante ejecuciones concurrentes.

> **Bases creadas antes del marketplace:** los productos y paquetes sin `storeId` se asignan solos a la sucursal activa más antigua al arrancar (sección 3, "Migración al marketplace").
>
> **Bases creadas antes de este modelo:** los documentos con `slug`, `kind`, `components`, `discountPercentage` o la dirección de sucursal como texto no son compatibles. En desarrollo, vaciar la base (`docker compose exec mongodb mongosh -u admin -p --authenticationDatabase admin pickaroodb --eval "db.dropDatabase()"`) y volver a cargar el seed.

Los datos, precios y cantidades del seed son demostrativos. No equivalen a los 14 productos y seis portafolios preparados en HITO1. Después de cargar los ejemplos puede establecerse `SEED=false` para evitar repetir el proceso en cada arranque.

## 12. Ejemplos de uso

Ejecutar las operaciones en el Gateway. Los identificadores de los ejemplos deben sustituirse por los obtenidos de la base actual.

### Iniciar sesión

La mayoría de las operaciones requieren sesión (ver la tabla de permisos en la sección 2). Para el seed:

```graphql
mutation Login($input: LoginInput!) {
  login(input: $input) {
    token
    expiresIn
    refreshToken
    refreshExpiresIn
    user { id name role }
  }
}
```

Variables: `{ "input": { "email": "admin@carnyfrut.mx", "password": "Admin1234" } }`.

Copiar `token` y enviarlo en cada petición como encabezado `Authorization: Bearer <token>` (en Apollo Sandbox, pestaña *Headers*). `query { me { id name role } }` confirma la sesión y `mutation { logout }` la revoca.

Para seguir sin la contraseña cuando el token vence, canjear el refresh token (sin encabezado `Authorization`) y guardar el par nuevo: el anterior ya no sirve.

```graphql
mutation Refresh($token: String!) {
  refreshToken(token: $token) { token expiresIn refreshToken refreshExpiresIn }
}
```

`mutation { logout(refreshToken: "…") }` cierra la sesión y además revoca ese dispositivo; `mutation { logoutAllDevices }` cierra todas las sesiones del usuario.

Las demás consultas de este apartado se ejecutan con ese encabezado; el catálogo (`products`, `packages`, `stores`) y `quoteOrder` también funcionan sin él. Para `users`, los reportes y las mutaciones de catálogo se necesita el token del administrador; para `createOrder` y las listas, el del cliente (o el del administrador).

### Explorar catálogo y paquetes

```graphql
query Catalogo {
  products(limit: 20, offset: 0) {      # todas las sucursales activas; storeId: "ID_SUCURSAL" para una
    id
    name
    unit
    price
    effectivePrice
    activeDiscountPercent
    imageUrl
    stock
    store { id name }
    category { id name }
  }
  packages {
    id
    name
    price
    availableStock
    alaCarteTotal
    savings
    store { id name }
    items {
      quantity
      product { id name unit }
    }
  }
  stores {
    id name address { street city } deliveryFee freeDeliveryThreshold
    categories { id name }
    products(limit: 5) { id name price }
  }
  users(limit: 10) { id name addresses { id label street isDefault } } # solo ADMIN
}
```

### Cotizar un carrito

```graphql
query Cotizar($input: QuoteInput!) {
  quoteOrder(input: $input) {
    mode
    subtotal
    discountTotal
    deliveryFee
    total
    items { type name quantity unitPrice discountPercent lineTotal }
  }
}
```

Variables (cada partida lleva `productId` **o** `packageId`, todas de la misma sucursal; `storeId` es opcional y, si se manda, debe ser la de los artículos):

```json
{
  "input": {
    "mode": "PICKUP",
    "storeId": "ID_SUCURSAL",
    "items": [
      { "packageId": "ID_PAQUETE", "quantity": 1 },
      { "productId": "ID_PRODUCTO", "quantity": 2 }
    ]
  }
}
```

### Crear una orden

Esta operación persiste una orden y descuenta stock; no es una consulta de prueba sin efectos. Los valores de enum (`mode`) van sin comillas cuando se escriben directamente en la operación.

```graphql
mutation Comprar($input: CreateOrderInput!) {
  createOrder(input: $input) {
    id
    number
    status
    subtotal
    discountTotal
    deliveryFee
    total
    items { type name quantity lineTotal contents { quantity product { name } } }
  }
}
```

Variables:

```json
{
  "input": {
    "userId": "ID_USUARIO",
    "mode": "PICKUP",
    "storeId": "ID_SUCURSAL",
    "idempotencyKey": "compra-ejemplo-001",
    "items": [
      { "packageId": "ID_PAQUETE", "quantity": 1 }
    ]
  }
}
```

### Comprar con el carrito (Redis)

Con el token del cliente:

```graphql
mutation { addToCart(packageId: "ID_PAQUETE", quantity: 1) { itemCount } }
```

```graphql
query Carrito {
  cart(mode: PICKUP) {
    items { type quantity available product { name } package { name } }
    unavailable { name reason availableQuantity }
    quote { quoteId expiresAt subtotal discountTotal deliveryFee total }
    quoteError
  }
}
```

```graphql
mutation Pagar($input: CheckoutCartInput!) {
  checkoutCart(input: $input) { id number total status }
}
```

Variables: `{ "input": { "mode": "PICKUP", "quoteId": "QUOTE_ID_DEL_CARRITO", "idempotencyKey": "carrito-001" } }`.

Si un administrador cambió un precio entre la consulta del carrito y el pago, la respuesta es un error `PRICE_CHANGED` con `extensions.newQuote`; se repite `checkoutCart` con `newQuote.quoteId` para aceptar el total nuevo.

### Asociar una imagen

```graphql
mutation Imagen($id: ID!, $input: ProductUpdateInput!) {
  updateProduct(id: $id, input: $input) {
    id
    name
    imageUrl
  }
}
```

Enviar en `input` un objeto con `imageUrl` igual a la URL pública real de la imagen. Para un paquete se usa `updatePackage` con `PackageUpdateInput`.

### Reportes

```graphql
query Analitica($from: DateTime!, $to: DateTime!, $storeId: ID) {
  salesReport(from: $from, to: $to, storeId: $storeId) {
    storeId storeName type itemId name quantity revenue orderCount
  }
  packageComponentDemand(from: $from, to: $to, storeId: $storeId) {
    storeId storeName productId name quantityNeeded packagesSold inPackages
  }
}
```

Variables:

```json
{
  "from": "2026-09-01T00:00:00.000Z",
  "to": "2026-09-30T23:59:59.999Z"
}
```

`storeId` es opcional: sin él, las sucursales del alcance de quien consulta. Los reportes pueden devolver arreglos vacíos si no existen pedidos en los estados y fechas correspondientes.

## 13. Clientes: esquema y conexión

**`schema/api.graphql`** es el esquema que ven los clientes (app Android y dashboard) a través del gateway, sin la maquinaria de federación (`@key`, `_entities`, `join__*`…). Los clientes generan sus tipos a partir de este archivo, sin levantar servidores ni bases de datos. Está generado: no se edita a mano.

```bash
npm run schema:build   # compone los schema.graphql de los subgrafos y escribe schema/api.graphql
npm run schema:check   # falla si el archivo está desactualizado; no lo modifica
```

Los errores se traducen por `extensions.code` (catálogo completo en la sección 2, "Códigos de error y contrato de traducción"); el `message` es solo para logs.

Todo cambio en un `schema.graphql` de un subgrafo debe ir acompañado, **en el mismo commit**, del `schema/api.graphql` regenerado.

URLs del gateway para los clientes:

| Cliente | URL |
|---|---|
| Dashboard (navegador) | `http://localhost:4000/` |
| Emulador de Android | `http://10.0.2.2:4000/` (`10.0.2.2` es la dirección del equipo anfitrión vista desde el emulador) |

El CORS del gateway está abierto por omisión; en un despliegue se restringe con `CORS_ORIGIN` (lista separada por comas, sección 15).

La configuración recomendada es copiar `.env.example` a `.env` en la raíz; así los tres procesos comparten una sola configuración. Las plantillas por servicio siguen disponibles para ejecución directa y compatibilidad. Los secretos son marcadores de posición que deben sustituirse.

## 14. Alcance y consideraciones de mantenimiento

Esta versión contiene los elementos de Docker, dominio, Mongoose, GraphQL y agregación del núcleo documental, pero su presencia no equivale a una certificación de funcionamiento bajo carga o en producción.

Aspectos relevantes al continuar el desarrollo:

- La autenticación es JWT + sesión en Redis, con refresh tokens rotativos de un solo uso. No hay limitación de intentos de `login` ni de `refreshToken`, recuperación ni cambio de contraseña, ni una operación para desactivar usuarios. Los intentos fallidos sí quedan en la bitácora (`LOGIN_FAILED`).
- Detrás de Render la IP que queda en la bitácora sale de `X-Forwarded-For`, y un cliente puede falsificar su primera entrada; no es una IP de confianza para investigaciones.
- Los roles viven en Neo4j; MongoDB guarda un espejo. Si se edita el grafo a mano (sin `assignRole`), el cambio aplica en el siguiente login del usuario, no en sus sesiones abiertas.
- Cada sucursal es un negocio con su propio catálogo y stock. OWNER y `OWNS` permiten administrar el alcance propio; los roles de personal siguen siendo globales por cuenta.
- La bitácora es de "al menos una vez": si RabbitMQ no está disponible cuando mongoAPI publica, ese evento se pierde (no hay outbox). auditAPI no expone borrado ni edición de eventos.
- Las contraseñas se guardan con `scrypt` y sal aleatoria (`scrypt$sal$hash`). Con el registro abierto (`createUser` sin sesión) cualquiera puede crear cuentas `CUSTOMER`.
- Sin Redis nadie puede iniciar sesión ni usar un token existente (falla cerrado); el catálogo público sigue disponible.
- El caché es de lectura. Las copias de producto pueden mostrar datos de hasta `CACHE_TTL_PRODUCT` segundos de antigüedad si MongoDB se modifica por fuera de la API; las compras siempre usan MongoDB. El caché y las sesiones asumen un solo proceso de mongoAPI.
- El stock es de cada producto y, por lo tanto, de su sucursal. El descuento de stock al comprar es atómico por producto pero no es una transacción multidocumento junto con la orden.
- Las listas guardadas (`shoppingLists`) pueden mezclar artículos de varias sucursales. `addShoppingListToCart(listId, storeId)` agrega en una sola operación solo las partidas de la sucursal elegida, valida que el carrito actual pertenezca a esa sucursal y no deja cambios parciales si otra sucursal ya ocupa el carrito (`CART_STORE_MISMATCH`).
- La idempotencia no compara el contenido de solicitudes repetidas.
- Las cantidades son enteras: no se puede pedir medio kilo de un producto vendido por `KG`.
- La selección de campos GraphQL no evita por sí sola consultas repetidas al resolver relaciones.
- Existen pruebas unitarias de las reglas de dominio (`domain/entities.js` y `domain/access.js`), que se ejecutan con `npm test` y no necesitan Docker ni bases de datos, y pruebas de integración contra el Compose (`npm run test:integration`, sección 10) que recorren el Gateway, los resolvers y las bases. Los ejemplos de este README son procedimientos de uso, no evidencia de pruebas ejecutadas.

Para cambiar estas conductas debe modificarse la implementación y mantenerse sincronizada la documentación. Este README no altera modelos, operaciones, datos ni infraestructura.

## 15. Deploy on Render with free hosted databases

La API completa (Gateway, mongoAPI y auditAPI) corre como **un solo Web Service de Render**, contra bases de datos gratuitas alojadas fuera de Render. El comportamiento de desarrollo (`docker compose up -d` y `npm run dev`) no cambia: todo lo de esta sección se activa solo con variables de entorno.

### Servicios externos

| Función | Servicio gratuito | Variable | Formato de ejemplo |
|---|---|---|---|
| MongoDB | MongoDB Atlas | `MONGODB_URI`, `MONGODB_DATABASE`, `MONGODB_USER`, `MONGODB_PASSWORD` | URI completa preferida; los demás campos son opcionales |
| Redis Stack (sesiones, carrito, caché; necesita JSON y Search para Redis OM) | Redis compatible | `REDIS_URL` o `REDIS_HOST`, `REDIS_PORT`, `REDIS_TLS` | URL nativa `redis://` o `rediss://`; también acepta credenciales separadas |
| Neo4j (roles y permisos) | Neo4j AuraDB | `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD`, `NEO4J_DATABASE` | `NEO4J_USER` sigue aceptado como alias anterior |
| RabbitMQ (eventos de auditoría) | RabbitMQ compatible | `RABBITMQ_URL` o `RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_USERNAME`, `RABBITMQ_PASSWORD`, `RABBITMQ_VHOST`, `RABBITMQ_TLS` | Una URL completa tiene prioridad |
| ScyllaDB (bitácora), opcional | ScyllaDB Cloud | `SCYLLA_HOST`, `SCYLLA_PORT`, `SCYLLA_USERNAME`, `SCYLLA_PASSWORD`, `SCYLLA_KEYSPACE`, `SCYLLA_TLS` | El centro de datos se detecta al conectar si no se especifica |

En Atlas, **Network Access** debe permitir `0.0.0.0/0`: Render gratuito no tiene IP de salida fija. Crear un usuario de base de datos con permisos de lectura y escritura sobre `pickaroodb`.

### Configuración del Web Service

El repositorio incluye `render.yaml` (Blueprint) con esto ya definido; también se puede crear a mano:

| Ajuste | Valor |
|---|---|
| Tipo | Web Service |
| Runtime | Node (20.11 o superior) |
| Root directory | la raíz del repositorio |
| Build command | `npm install` |
| Start command | `node scripts/start.js` (equivale a `npm start`) |
| Health check path | `/health` (responde `{"status":"ok"}` sin autenticación) |
| Instance type | Free |
| Región | la más cercana a las bases de datos (idealmente la misma región de Atlas, Redis Cloud y AuraDB) |

`node scripts/start.js` (el script `npm start` hace lo mismo; se usa `node` directo para que Render envíe SIGTERM al supervisor sin el intermediario de npm): levanta mongoAPI, auditAPI y el Gateway como procesos `node` (sin `--watch`) y, si uno muere, detiene los demás y sale con error para que Render reinicie el servicio. Los subgrafos escuchan en `localhost` (4001 y 4003) dentro del contenedor; solo el Gateway usa el puerto `PORT` que asigna Render. El health check es `/health` porque el servidor de Apollo no expone un endpoint de salud propio: un `GET` simple a `/` responde 400 (protección CSRF).

### Variables de entorno

| Variable | Valor | Notas |
|---|---|---|
| `NODE_ENV` | `production` | El Gateway, mongoAPI y auditAPI comparten la misma política Apollo: quita el stacktrace de las respuestas de error y desactiva la introspección en producción. La prueba `scripts/apollo-error-policy.test.js` verifica esta regla. |
| `JWT_SECRET` | cadena larga aleatoria | Un solo valor: lo comparten los tres procesos. El Blueprint lo genera. |
| `MONGODB_URI` | URI `mongodb+srv://...` de Atlas | `MONGODB_DATABASE` permite fijar la base; `MONGODB_USER` y `MONGODB_PASSWORD` complementan la conexión si hace falta. |
| `REDIS_URL` | URL nativa de Redis | También admite `REDIS_HOST`, `REDIS_PORT`, `REDIS_TLS` y credenciales separadas. Una URL completa tiene prioridad. |
| `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD` | datos de AuraDB | `NEO4J_USER` se mantiene como alias heredado; `NEO4J_DATABASE` solo si no es `neo4j`. |
| `RABBITMQ_URL` | URL completa de RabbitMQ | Alternativa: `RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_USERNAME`, `RABBITMQ_PASSWORD`, `RABBITMQ_VHOST` y `RABBITMQ_TLS`. Solo se necesita para auditoría activa. |
| `AUDIT_ENABLED` | `true` o `false` | `false` (por omisión en el Blueprint) quita el subgrafo `auditoria` del Gateway y `npm start` no arranca auditAPI; no hace falta ScyllaDB. Las consultas de la bitácora (`auditEvents`, `auditByActor`, `auditByTarget`, `auditSummary`) dejan de existir en la API en ejecución; `schema/api.graphql` no cambia porque se genera sin conexión y sigue listando las operaciones de auditoría, así que **los clientes (app y dashboard) deben ocultar la pantalla de auditoría cuando `AUDIT_ENABLED=false`**. |
| `SCYLLA_HOST`, `SCYLLA_PORT` | host(s) y puerto | Con `AUDIT_ENABLED=true`; se aceptan varios hosts separados por comas. `SCYLLADB_CONTACT_POINTS` y `SCYLLADB_PORT` siguen funcionando. |
| `SCYLLA_USERNAME`, `SCYLLA_PASSWORD` | credenciales del clúster | Activan `PlainTextAuthProvider`; `SCYLLADB_USERNAME/PASSWORD` siguen funcionando. |
| `SCYLLA_DATACENTER` | centro de datos local opcional | Si se omite para un endpoint alojado, se consulta `system.local` antes de crear el cliente normal. `SCYLLADB_DATACENTER` sigue funcionando. |
| `SCYLLA_TLS` | `true` | TLS verificando certificados; también se acepta `SCYLLADB_SSL`. El opt-out explícito sigue siendo `SCYLLADB_SSL_REJECT_UNAUTHORIZED=false`. |
| `SCYLLADB_CREATE_KEYSPACE` | `false` | Omite `CREATE KEYSPACE` (el keyspace debe existir; las tablas sí se crean). Por omisión `true`. |
| `SCYLLADB_KEYSPACE`, `SCYLLADB_REPLICATION_CLASS`, `SCYLLADB_REPLICATION_FACTOR` | `auditoria`, `SimpleStrategy`, `1` | Solo si el keyspace lo crea la API. Con `NetworkTopologyStrategy` replica en `SCYLLADB_DATACENTER`. |
| `STORE_APPLICATION_ENCRYPTION_KEY` | base64 de 32 bytes (`openssl rand -base64 32`) | Cifra la CLABE y la identificación de las solicitudes de alta de tienda. Sin ella el servicio arranca pero el alta de tiendas responde `SERVICE_UNAVAILABLE` (no definir `STORE_APPLICATION_ALLOW_DEV_KEY` en producción: se ignora). Guardarla aparte; cambiarla deja ilegibles los datos ya cifrados. |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | credenciales de Cloudinary | Imágenes del catálogo y documentos privados del alta de tiendas. Sin ellas la carga de documentos responde `SERVICE_UNAVAILABLE` y no se puede enviar una solicitud. La retención de documentos es un Cron Job aparte (sección "Documentos de la solicitud"). |
| `SEED` | `true` solo en el primer despliegue; después `false` | Carga los datos de demostración (la sección 11 explica las cuentas). Es idempotente, pero no hace falta repetirlo. |
| `SEED_ADMIN_PASSWORD`, `SEED_CUSTOMER_PASSWORD`, `SEED_MANAGER_PASSWORD`, `SEED_STAFF_PASSWORD`, `SEED_DELIVERY_PASSWORD`, `SEED_DELIVERY2_PASSWORD`, `SEED_HUERTA_OWNER_PASSWORD`, `SEED_HUERTA_MANAGER_PASSWORD`, `SEED_HUERTA_STAFF_PASSWORD`, `SEED_HUERTA_DELIVERY_PASSWORD` | una contraseña propia por cada una | **Obligatorias con `SEED=true` y `NODE_ENV=production`**: las contraseñas de demostración del README son públicas, así que en producción el seed no las usa. Si falta alguna, el seed se omite por completo (no crea ningún dato), registra un error con las variables que faltan y el servidor sigue arrancando; basta definirlas y redesplegar. |
| `GATEWAY_COMPOSE_RETRIES` | opcional | Intentos de composición inicial del Gateway, uno cada 2 s. Por omisión 15 y, con `NODE_ENV=production`, 90 (~3 min, el arranque en frío de las bases alojadas). |
| `CORS_ORIGIN` | orígenes separados por comas | Sin definir, CORS queda abierto. Ejemplo: la URL del dashboard. Se ignora la barra final de cada origen. |
| `SECRET_STRIPE_KEY`, `PUBLISHABLE_STRIPE_KEY`, `STRIPE_ACCOUNTS_WEBHOOK_SECRET`, `STRIPE_PAYMENTS_WEBHOOK_SECRET` | llaves y secretos de firma de Stripe | Pagos con Stripe Connect (sección 2, "Pagos con Stripe Connect" y "Pagos con tarjeta de las órdenes"): la publicable del mismo modo que la secreta; cada secreto de firma, el de su destino de eventos (`https://<api>/webhooks/stripe/accounts` y `https://<api>/webhooks/stripe/payments`). Sin la secreta el servicio arranca y los pagos responden `SERVICE_UNAVAILABLE`. |
| `SUBGRAPH_MONGO_URL`, `SUBGRAPH_AUDIT_URL` | opcionales | Solo si los subgrafos no están en el mismo contenedor. Por omisión `http://localhost:4001/graphql` y `http://localhost:4003/graphql`. |

El resto de variables (TTL, caché, etc.) mantiene sus valores por omisión; la plantilla raíz y las plantillas heredadas por servicio las documentan.

### Pruebas de integración

`npm run test:integration` usa la base aislada `pickaroodb_it`, Redis DB 1, la cola `pickaroo.events.it` y el keyspace `pickaroo_audit_it`. Al terminar, elimina únicamente esos datos de prueba. Las credenciales locales se leen desde `docker-compose.yml` (o desde variables `IT_*`) y se redactan en los logs, incluso si el valor llega dividido entre fragmentos de salida. Sin los servicios locales, el comando informa que se omitió; en CI, o con `IT_REQUIRE=1`, la ausencia de cualquier servicio requerido produce un código de salida distinto de cero.

### Limitaciones del plan gratuito

- Render duerme el servicio tras unos 15 minutos sin tráfico y despertarlo tarda alrededor de un minuto (arranque en frío más la conexión a las bases). Antes de una demostración, abrir `/health` unos minutos antes.
- El plan gratuito no tiene disco persistente. No es un problema: todo el estado está en las bases externas.
- Los planes gratuitos de las bases tienen sus propios límites (por ejemplo, AuraDB Free se pausa tras unos días sin uso). Si Neo4j o Redis no responden, la API degrada igual que en desarrollo: sin Neo4j el login no otorga permisos; sin Redis no se puede iniciar sesión y las lecturas van directo a MongoDB.
- mongoAPI se conecta a RabbitMQ una sola vez al arrancar; si CloudAMQP no estaba disponible en ese momento, los eventos se omiten hasta el siguiente reinicio.

### Dashboard como Render Static Site

El dashboard (repositorio `PickarooFrontend`) se despliega como **Static Site** de Render:

| Ajuste | Valor |
|---|---|
| Build command | `npm run build` |
| Publish directory | `dist` |
| Variable de entorno | `VITE_GRAPHQL_URL=https://<servicio-api>.onrender.com/` (se fija al compilar) |
| Redirects/Rewrites | `/*` → `/index.html` (acción Rewrite, para las rutas del lado del cliente) |

Para que solo el dashboard pueda llamar a la API desde un navegador, definir `CORS_ORIGIN` en el servicio de la API con la URL del sitio estático. La app Android no usa CORS.
