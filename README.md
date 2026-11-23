# PickarooAPI

Pickaroo es un **marketplace** de tiendas de barrio: cada sucursal es un negocio con su propio catálogo, su stock y su costo de envío. Esta API GraphQL es el backend de la app Android y del dashboard web: catálogo, carrito, pedidos para recoger o a domicilio, reparto, roles y una bitácora de auditoría. Trae datos de demostración de dos negocios: CARNYFRUT Centro y Frutería La Huerta.

![Arquitectura: el Gateway, los dos subgrafos, las cinco bases de datos y la cola de auditoría](docs/diagramas/arquitectura.png)

> ¿Vas a cambiar el código? Lee [CONTEXT.md](CONTEXT.md): explica todo el proceso, el modelo de datos, las reglas y las convenciones. Este README solo explica cómo arrancar, probar y publicar la API.

## Qué hay dentro

| Pieza | Para qué sirve |
|---|---|
| **Gateway** (`gateway/`, puerto 4000) | La única dirección que usan los clientes. Une los dos subgrafos en un solo esquema GraphQL. |
| **mongoAPI** (`services/mongoAPI/`, puerto 4001) | Las reglas de negocio: catálogo, carrito, pedidos, reparto, sesiones y roles. |
| **auditAPI** (`services/auditAPI/`, puerto 4003) | El worker que guarda la bitácora de auditoría y las consultas para leerla (solo ADMIN). |
| **MongoDB** | Los datos del negocio: usuarios, sucursales, productos, paquetes, pedidos y listas. |
| **Redis Stack** | Lo rápido y temporal: sesiones, refresh tokens, carrito, cotizaciones, caché y la última ubicación del repartidor. |
| **Neo4j** | El grafo de roles, permisos, sucursales del personal y menús (RBAC). |
| **RabbitMQ** | La cola `eventos-seguridad`, por donde viajan los eventos de auditoría sin frenar a la API. |
| **ScyllaDB** | La bitácora de auditoría: un registro que no se edita ni se borra. |

Las cinco bases corren en Docker (`docker-compose.yml`). Los tres procesos Node.js corren en tu equipo con `npm run dev`.

## Requisitos

- Node.js 20.11 o más nuevo (con npm).
- Docker Desktop (o Docker con Docker Compose).
- Libres los puertos 4000, 4001, 4003, 27017, 5672, 15672, 6379, 8001, 7474, 7687 y 9042.

## Arrancar en local con Docker

Todos los comandos van en la carpeta `PickarooAPI`.

1. **Revisa que no haya un `.env` en la raíz.** Ese archivo es para los servicios en la nube (ver la sección siguiente) y tiene prioridad: con él la API no usaría tu Docker. Si existe, renómbralo (por ejemplo a `.env.render`).

2. **Levanta las bases de datos.** ScyllaDB tarda alrededor de un minuto en estar lista; la API la espera sola.

   ```bash
   docker compose up -d
   ```

3. **Crea los tres archivos `.env` a partir de sus plantillas** (Git los ignora). En PowerShell usa `Copy-Item` en lugar de `cp`.

   ```bash
   cp gateway/.env.example gateway/.env
   cp services/mongoAPI/.env.example services/mongoAPI/.env
   cp services/auditAPI/.env.example services/auditAPI/.env
   ```

4. **Edita `services/mongoAPI/.env`:**
   - En `MONGODB_URI`, cambia `CONTRASENA_DEL_COMPOSE` por el valor de `MONGO_INITDB_ROOT_PASSWORD` que está en `docker-compose.yml`.
   - En `JWT_SECRET`, pon un secreto largo. Para generarlo:

     ```bash
     node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
     ```

   - Pon `SEED=true` la primera vez, para cargar los usuarios y productos de demostración.

5. **Edita `services/auditAPI/.env`:** pon el **mismo** `JWT_SECRET` que en mongoAPI (o borra esa línea: auditAPI toma de `services/mongoAPI/.env` lo que su archivo no define). Si los secretos no coinciden, la bitácora rechaza todos los tokens.

6. **Instala las dependencias** (una sola vez, o cuando cambie algún `package.json`):

   ```bash
   npm install
   ```

7. **Arranca los tres procesos:**

   ```bash
   npm run dev
   ```

   Está listo cuando aparecen `Subgrafo Pickaroo (catálogo + órdenes) listo`, `Seed OK` (solo con `SEED=true`) y `API Gateway (Supergraph) unificada y lista en: http://localhost:4000/`. La primera línea de cada proceso dice qué `.env` leyó, por ejemplo `🔧 mongoAPI: variables de services/mongoAPI/.env.`

8. **Abre http://localhost:4000/** en el navegador. Es Apollo Sandbox, una página para escribir consultas GraphQL (necesita Internet para cargar).

9. **Inicia sesión con un usuario de demostración.** Pega esta operación y ejecútala:

   ```graphql
   mutation {
     login(input: { email: "admin@carnyfrut.mx", password: "Admin1234" }) {
       token
       user { name role }
     }
   }
   ```

   Copia el `token` de la respuesta. En la pestaña **Headers** agrega `Authorization` con el valor `Bearer <token>` y prueba `query { me { name role } }`. El token dura una hora.

10. Cuando ya cargó el seed, puedes volver a poner `SEED=false`. Para detener las bases: `docker compose down` (conserva los datos). **No uses `docker compose down -v`**: borra todos los datos.

Otras páginas útiles en local: panel de RabbitMQ en http://localhost:15672/ (`guest` / `guest`), RedisInsight en http://localhost:8001/ y Neo4j Browser en http://localhost:7474/ (usuario `neo4j`, contraseña de `NEO4J_AUTH` en `docker-compose.yml`). Desde el emulador de Android la API está en `http://10.0.2.2:4000/`.

## Usar los servicios en la nube (`.env` de la raíz)

Puedes correr la API en tu equipo pero contra bases de datos alojadas (MongoDB Atlas, Neo4j AuraDB, ScyllaDB Cloud, CloudAMQP y un Redis por TCP). Son los mismos servicios que usa Render.

1. Copia la plantilla de la raíz y escribe ahí los datos reales de cada servicio:

   ```bash
   cp .env.example .env
   ```

2. Cómo se combinan los archivos: cada proceso lee primero el `.env` de la raíz y después el de su carpeta, **sin pisar** lo que ya leyó. Por eso **el `.env` de la raíz gana**, y los de cada servicio solo completan lo que falta (`JWT_SECRET`, `SEED`, puertos). Una variable definida en la terminal gana sobre los dos.

3. **Toda línea que no sea `VARIABLE=valor` debe empezar con `#`** (títulos, separadores `-----`, notas como `HTTPS:`). `docker compose` también lee este archivo y falla con `key cannot contain a space`, y una línea `HTTPS:` sin `#` se vuelve una variable vacía.

4. Al arrancar, cada proceso avisa que está usando la nube, por ejemplo: `⚠️  mongoAPI: usando el .env de la raíz: servicios en la nube (MongoDB, Neo4j, ScyllaDB, RabbitMQ, Redis), no el Docker local.`

5. Para ScyllaDB Cloud, la IP de tu equipo debe estar en la lista de IP permitidas del clúster.

6. **Para volver a tu Docker local**, renombra el archivo (por ejemplo `.env.render`) y reinicia `npm run dev`. El aviso desaparece.

## Publicar en Render

La API completa (Gateway, mongoAPI y auditAPI) corre como **un solo Web Service gratuito** de Render, contra bases de datos gratuitas alojadas fuera de Render. El archivo `render.yaml` (un *Blueprint*) ya trae la configuración.

1. **Prepara las bases alojadas:**
   - **MongoDB Atlas (M0):** crea un usuario con lectura y escritura sobre `pickaroodb`. En **Network Access** permite `0.0.0.0/0`, porque Render gratuito no tiene una IP de salida fija.
   - **Neo4j AuraDB Free**, **CloudAMQP** (plan gratuito) y un **Redis por TCP** con comandos JSON (Redis Cloud o Upstash; las variables REST de Upstash no se usan).
   - **ScyllaDB Cloud:** agrega a sus IP permitidas las IP de salida que Render muestra para tu servicio. Si no es posible, pon `AUDIT_ENABLED=false`: la API funciona sin bitácora.

2. En Render, elige **New → Blueprint**, conecta el repositorio y Render encuentra `render.yaml`. Crea el servicio `pickaroo-api` (Node, plan Free, `npm install` y `node scripts/start.js`).

3. **Llena las variables** que Render pide (las marcadas `sync: false`): `MONGODB_URI`, `MONGODB_DATABASE`, `MONGODB_USER`, `MONGODB_PASSWORD`, `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD`, `NEO4J_DATABASE`, `SCYLLA_HOST`, `SCYLLA_PORT`, `SCYLLA_USERNAME`, `SCYLLA_PASSWORD`, `SCYLLA_KEYSPACE`, `SCYLLA_TLS`, `RABBITMQ_URL`, `REDIS_URL` y las ocho `SEED_*_PASSWORD`. Son los mismos nombres que el `.env` de la raíz. `JWT_SECRET` lo genera Render, `NODE_ENV=production` y `AUDIT_ENABLED=true` ya vienen puestos.

4. **Solo en el primer despliegue**, agrega a mano `SEED=true` para cargar los datos de demostración. En producción el seed exige las ocho `SEED_*_PASSWORD` (una contraseña propia por usuario demo): si falta alguna, no crea nada y lo dice en el log. Cuando el log muestre `Seed OK`, cambia `SEED` a `false`.

5. **Comprueba que vive:** abre `https://<tu-servicio>.onrender.com/health`; debe responder `{"status":"ok"}`. Render usa esa misma ruta como *health check*.

6. **Plan gratuito:** Render duerme el servicio tras unos 15 minutos sin tráfico y despertarlo tarda alrededor de un minuto. Antes de una demostración abre `/health` unos minutos antes.

7. **Dashboard (repositorio `PickarooFrontend`):** créalo como **Static Site** de Render con build `npm run build`, carpeta `dist`, la variable `VITE_GRAPHQL_URL=https://<tu-servicio>.onrender.com/` y una regla *Rewrite* de `/*` a `/index.html`. Después pon en la API `CORS_ORIGIN` con la URL del sitio, para que solo el dashboard pueda llamarla desde un navegador.

## Pruebas

```bash
npm test
```

Pruebas unitarias, sin Docker ni bases de datos. También comprueba que `schema/api.graphql` y `scripts/init-rbac.cql` estén al día con el código.

```bash
npm run test:integration
```

Pruebas de toda la API por HTTP. Necesitan `docker compose up -d` (si el Compose no responde, se omiten y el comando termina bien). Levantan su propia copia de la API en los puertos 5000, 5001 y 5003, con su propia base (`pickaroodb_it`), así que pueden correr con `npm run dev` encendido sin tocar tus datos. **Nunca usan la nube:** no leen ningún `.env` y se cancelan si alguna conexión no apunta a `localhost`. Tardan alrededor de minuto y medio.

## Usuarios de demostración

El seed (`SEED=true`) crea estos usuarios. Las contraseñas son **solo de desarrollo**; en producción cada una sale de su variable `SEED_*_PASSWORD`.

| Correo | Rol | Sucursal | Contraseña local | Variable en producción |
|---|---|---|---|---|
| `admin@carnyfrut.mx` | ADMIN | todas | `Admin1234` | `SEED_ADMIN_PASSWORD` |
| `gerente@carnyfrut.mx` | MANAGER | CARNYFRUT Centro | `Manager1234` | `SEED_MANAGER_PASSWORD` |
| `empleado@carnyfrut.mx` | STAFF | CARNYFRUT Centro | `Staff1234` | `SEED_STAFF_PASSWORD` |
| `repartidor@carnyfrut.mx` | DELIVERY | CARNYFRUT Centro | `Delivery1234` | `SEED_DELIVERY_PASSWORD` |
| `repartidor2@carnyfrut.mx` | DELIVERY | CARNYFRUT Centro | `Delivery1234` | `SEED_DELIVERY2_PASSWORD` |
| `gerente@lahuerta.mx` | MANAGER | Frutería La Huerta | `Manager1234` | `SEED_HUERTA_MANAGER_PASSWORD` |
| `empleado@lahuerta.mx` | STAFF | Frutería La Huerta | `Staff1234` | `SEED_HUERTA_STAFF_PASSWORD` |
| `cliente@demo.mx` | CUSTOMER | — | `Cliente1234` | `SEED_CUSTOMER_PASSWORD` |

## Para saber más

- [CONTEXT.md](CONTEXT.md): el proceso completo y el código explicado (arquitectura, datos, reglas, errores, variables, pruebas, convenciones y trampas conocidas).
- [docs/DEFENSA-EN-VIVO.md](docs/DEFENSA-EN-VIVO.md): guion paso a paso para demostrar en vivo el RBAC, la cola de RabbitMQ y la bitácora en ScyllaDB.
- [docs/PLAN-neo4j-scylladb.md](docs/PLAN-neo4j-scylladb.md): el diseño de roles y bitácora, con los diagramas UML.
- [schema/api.graphql](schema/api.graphql): el esquema GraphQL que usan los clientes (generado, no se edita a mano).
- [docs/handover/HANDOVER.md](docs/handover/HANDOVER.md): estado del proyecto y cómo levantar los tres repositorios.
