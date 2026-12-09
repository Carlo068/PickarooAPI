// ============================================================
// CATÁLOGO DE ERRORES DE LA API (dominio puro)
//
// Contrato con los clientes (Android y dashboard web): se traducen por
// `extensions.code` y los datos estructurados de `extensions`; el `message`
// (en español) es solo para bitácora y Apollo Sandbox, nunca se muestra.
//
// Cada código describe UNA regla, no una redacción. `fields` lista los campos
// de `extensions` que acompañan al código (siempre camelCase). Un campo con `?`
// al final es opcional. Los códigos con `source: 'apollo'` los genera Apollo
// Server; esta API no los lanza.
// ============================================================

export const ERROR_CODES = {
  // ---------- Sesión y permisos ----------
  UNAUTHENTICATED: { description: 'La operación requiere una sesión iniciada (falta el token o ya no es válido).', fields: [] },
  FORBIDDEN: {
    description: 'Hay sesión, pero no permiso para la operación o el recurso. `reason` indica cuál regla (ver FORBIDDEN_REASONS).',
    fields: ['reason', 'permission?', 'storeId?', 'status?'],
  },
  LAST_ACTIVE_ADMIN: { description: 'La operación dejaría el sistema sin un administrador activo.', fields: [] },
  INVALID_CREDENTIALS: { description: 'Usuario o correo incorrectos, contraseña incorrecta o cuenta desactivada (no se distingue a propósito).', fields: [] },
  EMAIL_NOT_VERIFIED: { description: 'La contraseña es correcta pero el correo de la cuenta aún no se verificó; se puede pedir el reenvío del correo de verificación. Solo se devuelve con la contraseña correcta.', fields: [] },
  INVALID_REFRESH_TOKEN: {
    description: 'El refresh token no existe, venció, fue revocado, es de una familia ya cerrada o su cuenta está desactivada (no se distingue a propósito); hay que iniciar sesión con la contraseña.',
    fields: [],
  },
  REFRESH_TOKEN_REUSED: {
    description: 'Se presentó un refresh token ya canjeado fuera de la ventana de gracia (posible robo): se revocó su familia completa (el token vigente y sus sesiones); hay que iniciar sesión con la contraseña.',
    fields: [],
  },
  SERVICE_UNAVAILABLE: {
    description: 'Un servicio de apoyo no responde (sesiones, carrito, roles, ubicación del repartidor, bitácora o alta de tiendas: STORE_APPLICATION, también si falta su llave de cifrado; STORE_APPLICATION_DOCUMENTS si falta la configuración de Cloudinary o no responde; PAYMENTS si Stripe no está configurado, no responde o rechazó la operación; STORE_INVITATION si la cuenta cambió mientras se aceptaba una invitación); conviene reintentar.',
    fields: ['service?'],
  },
  RATE_LIMITED: { description: 'Se excedió el límite de solicitudes de autenticación (también los intentos fallidos de login por IP o por correo, igual si el correo existe o no; o el correo de una solicitud de alta de tienda está bloqueado por códigos incorrectos); esperar `retryAfterSeconds` antes de intentar de nuevo.', fields: ['retryAfterSeconds'] },

  // ---------- Validación y datos ----------
  VALIDATION_ERROR: {
    description: 'Falló la validación del modelo (Mongoose) o de los datos de una solicitud de alta de tienda (también de sus documentos: DOCUMENT_NOT_APPLICABLE, INVALID_BRANCH_INDEX, INVALID_SIZE, REQUIRED, INVALID_DATE, DOCUMENT_EXPIRED). `field` es el primer campo con error y `violations` los lista todos como [{ field, rule, reason? }].',
    fields: ['field?', 'violations'],
  },
  NOT_FOUND: { description: 'La entidad referenciada no existe.', fields: ['entity', 'id'] },
  DUPLICATE_VALUE: { description: 'Ya existe un registro con ese valor único.', fields: ['field?'] },
  EMAIL_ALREADY_REGISTERED: { description: 'Ya hay un usuario registrado con ese correo.', fields: ['field'] },
  EMAIL_DELIVERY_UNAVAILABLE: { description: 'No se pudo entregar el correo transaccional; se puede solicitar un reenvío.', fields: ['status?'] },
  PASSWORD_TOO_SHORT: { description: 'La contraseña es más corta que el mínimo.', fields: ['minLength'] },
  PASSWORD_TOO_LONG: { description: 'La contraseña excede el máximo permitido.', fields: ['maxLength'] },
  INVALID_NAME: { description: 'El nombre del producto o paquete tiene menos del mínimo de caracteres.', fields: ['entity', 'minLength'] },
  INVALID_PRICE: { description: 'El precio del producto o paquete no es un número positivo.', fields: ['entity'] },
  INVALID_STOCK: { description: 'El stock no es un entero no negativo.', fields: [] },
  INVALID_QUANTITY: {
    description: 'La cantidad no es un entero positivo (o excede el máximo del carrito). `context` indica dónde.',
    fields: ['context', 'min?', 'max?'],
  },
  INVALID_DAY_FORMAT: { description: 'El día de la consulta de auditoría no tiene el formato YYYY-MM-DD.', fields: ['field'] },
  INVALID_PROMOTION_ORDER: { description: 'El orden o la prioridad de presentación de la colección no es válido.', fields: [] },
  PROMOTION_CATEGORY_REQUIRED: { description: 'Una colección por categoría requiere una categoría.', fields: [] },
  PROMOTION_PRODUCTS_REQUIRED: { description: 'Una colección curada requiere productos.', fields: [] },
  PROMOTION_PRODUCT_LIMIT: { description: 'La colección supera el máximo de productos seleccionados.', fields: [] },
  PROMOTION_DUPLICATE_PRODUCT: { description: 'La colección contiene productos repetidos.', fields: [] },
  PROMOTION_SCOPE_IMMUTABLE: { description: 'No se puede cambiar el alcance de sucursal de una colección ya creada.', fields: [] },
  PROMOTION_STORE_MISMATCH: { description: 'El contenido o destino pertenece a otra sucursal.', fields: [] },
  PROMOTION_STORE_REQUIRED: { description: 'Este banner requiere una sucursal para mostrar un producto.', fields: [] },
  INVALID_BANNER_SLOT: { description: 'La posición del banner debe estar entre 1 y 5.', fields: [] },
  INVALID_BANNER_DESTINATION: { description: 'El destino del banner no existe o está inactivo.', fields: [] },

  // ---------- Paquetes ----------
  PACKAGE_SIZE_OUT_OF_RANGE: { description: 'El paquete tiene menos productos que el mínimo o más que el máximo.', fields: ['count', 'min', 'max'] },
  INVALID_PACKAGE_ITEM: { description: 'Un producto del paquete no trae productId.', fields: [] },
  DUPLICATE_PACKAGE_PRODUCT: { description: 'El paquete repite un producto.', fields: [] },
  PACKAGE_PRODUCT_NOT_FOUND: { description: 'Algún producto del paquete no existe en el catálogo.', fields: [] },
  PACKAGE_STORE_MISMATCH: {
    description: 'Un paquete solo puede contener productos de su propia sucursal (`storeId`); `productIds` son los de otra.',
    fields: ['storeId', 'productIds'],
  },

  // ---------- Disponibilidad e inventario ----------
  ITEM_UNAVAILABLE: {
    description: 'El producto o paquete está desactivado (o, en un paquete, alguno de sus productos lo está).',
    fields: ['itemType', 'id?', 'name', 'componentId?', 'componentName?'],
  },
  INSUFFICIENT_STOCK: { description: 'No alcanza el stock de un producto para la cantidad pedida.', fields: ['productId', 'name', 'requested', 'available'] },
  ITEM_WITHOUT_STORE: {
    description: 'El producto o paquete no pertenece a ninguna sucursal (dato anterior al marketplace sin migrar); no se puede comprar.',
    fields: ['itemType', 'id', 'name'],
  },

  // ---------- Carrito ----------
  INVALID_CART_LINE: { description: 'Una partida debe indicar productId o packageId, uno solo.', fields: [] },
  CART_FULL: { description: 'El carrito ya tiene el máximo de partidas.', fields: ['maxLines'] },
  CART_EMPTY: { description: 'El carrito está vacío.', fields: [] },
  CART_HAS_UNAVAILABLE_ITEMS: {
    description: 'Hay partidas del carrito que ya no se pueden comprar.',
    fields: ['unavailable'],
  },
  CART_STORE_MISMATCH: {
    description: 'El carrito ya tiene artículos de otra sucursal (`cartStoreId`); para agregar este (de `itemStoreId`) hay que vaciarlo primero.',
    fields: ['cartStoreId', 'itemStoreId'],
  },
  SHOPPING_LIST_EMPTY_FOR_STORE: {
    description: 'La lista no contiene artículos de la sucursal seleccionada.',
    fields: ['listId', 'storeId'],
  },

  // ---------- Cotización y compra ----------
  QUOTE_EXPIRED: { description: 'La cotización expiró o no existe; hay que reconfirmar.', fields: ['newQuote'] },
  QUOTE_MISMATCH: { description: 'La compra ya no coincide con la cotización (productos, cantidades, sucursal o modo).', fields: ['newQuote'] },
  PRICE_CHANGED: { description: 'Los precios cambiaron desde la cotización; hay que confirmar el total nuevo.', fields: ['newQuote'] },
  INVALID_ORDER_MODE: { description: 'El modo de la orden no es PICKUP ni DELIVERY.', fields: ['mode'] },
  EMPTY_ORDER: { description: 'La orden no tiene productos.', fields: [] },
  STORE_REQUIRED: { description: 'Una orden de recogida necesita sucursal.', fields: [] },
  DELIVERY_ADDRESS_REQUIRED: { description: 'Una orden a domicilio necesita dirección de entrega.', fields: [] },
  ADDRESS_LIMIT_REACHED: { description: 'Un usuario no puede guardar más de 25 direcciones.', fields: ['limit'] },
  USER_INACTIVE: { description: 'El usuario que compra está desactivado.', fields: [] },
  STORE_INACTIVE: { description: 'La sucursal de los artículos está desactivada.', fields: ['storeId', 'name'] },
  INVALID_PICKUP_CONFIG: { description: 'La configuración de turnos de recogida no es válida.', fields: ['field'] },
  PICKUP_UNAVAILABLE: { description: 'La sucursal no tiene turnos de recogida configurados.', fields: ['storeId'] },
  SLOT_FULL: { description: 'El turno de recogida seleccionado ya no tiene cupo.', fields: ['storeId', 'startsAt'] },
  PICKUP_SLOT_FOR_DELIVERY: { description: 'Una orden a domicilio no puede incluir un turno de recogida.', fields: [] },
  STORE_MISMATCH: {
    description: 'La sucursal indicada (`expectedStoreId`) no es la de los artículos (`itemsStoreId`): la compra es de la sucursal de sus artículos.',
    fields: ['expectedStoreId', 'itemsStoreId'],
  },
  MIXED_STORES: { description: 'La compra tiene artículos de más de una sucursal (`storeIds`, ordenados).', fields: ['storeIds'] },

  // ---------- Estados de la orden ----------
  INVALID_ORDER_STATUS: { description: 'El estado indicado no existe.', fields: ['status'] },
  ORDER_ALREADY_IN_STATUS: { description: 'La orden ya está en el estado pedido.', fields: ['status'] },
  INVALID_STATUS_TRANSITION: { description: 'La transición de estado no está permitida.', fields: ['from', 'to'] },
  PICKUP_CANNOT_BE_DELIVERED: { description: 'Una orden de recogida (PICKUP) no puede salir a reparto.', fields: [] },

  // ---------- Reparto ----------
  ORDER_NOT_AVAILABLE: {
    description: 'La orden no se puede aceptar ni liberar. `reason`: TAKEN (ya tiene repartidor), NOT_READY (aún no está lista), PICKED_UP (ya salió a reparto), NOT_DELIVERY (es de recogida), CANCELLED o DELIVERED.',
    fields: ['orderId', 'reason'],
  },
  ALREADY_DELIVERING: {
    description: 'El repartidor ya tiene una entrega activa (`activeOrderId`, READY o IN_DELIVERY asignada a él); solo puede llevar una a la vez.',
    fields: ['activeOrderId'],
  },

  INVALID_ORDER_STATE: {
    description: 'La operación no aplica al estado o modalidad actuales de la orden (p. ej. reportar la ubicación de una orden que no es DELIVERY en IN_DELIVERY). No es INVALID_ORDER_STATUS (ese estado no existe) ni INVALID_STATUS_TRANSITION (un cambio de estado no permitido).',
    fields: ['status', 'mode'],
  },
  INVALID_LOCATION: {
    description: 'Las coordenadas no son válidas: no son números finitos, `lat` está fuera de [-90, 90], `lng` fuera de [-180, 180], o ambas son exactamente 0 (valor centinela de "sin posición"). `field`: lat, lng o location (el par).',
    fields: ['field'],
  },

  // ---------- Roles y sucursales de usuarios ----------
  UNKNOWN_ROLE: { description: 'El rol indicado no existe.', fields: ['role'] },
  STAFF_ACCOUNT_UNAVAILABLE: { description: 'No se puede asignar esta cuenta como personal (no existe, está inactiva o no confirmó el correo).', fields: [] },
  ROLE_GRAPH_NODE_NOT_FOUND: { description: 'El usuario o la sucursal no existen en el grafo de roles (Neo4j).', fields: ['userId', 'storeId?'] },
  USER_NOT_ASSIGNED_TO_STORE: { description: 'El usuario no está asignado a esa sucursal.', fields: ['userId', 'storeId'] },

  // ---------- Solicitud de alta de tienda ----------
  INVALID_RFC: {
    description: 'El RFC no es válido. `reason`: FORMAT (formato o fecha), GENERIC (RFC genérico XAXX010101000 o XEXX010101000), CHECK_DIGIT (homoclave con dígito verificador incorrecto) o PERSON_TYPE (12 caracteres es persona moral y 13 física).',
    fields: ['field', 'reason', 'violations'],
  },
  INVALID_CURP: { description: 'La CURP no es válida. `reason`: FORMAT (formato, fecha o entidad) o CHECK_DIGIT (dígito verificador incorrecto).', fields: ['field', 'reason', 'violations'] },
  INVALID_CLABE: {
    description: 'La CLABE no es válida. `reason`: FORMAT (no son 18 dígitos), CHECK_DIGIT (dígito verificador 3-7-1 incorrecto) o UNKNOWN_BANK (los 3 primeros dígitos no son de una institución del catálogo de Banxico).',
    fields: ['field', 'reason', 'violations'],
  },
  INVALID_TAX_REGIME: { description: 'El régimen fiscal no es válido. `reason`: UNKNOWN (no está en el catálogo c_RegimenFiscal del SAT) o PERSON_TYPE (no aplica a ese tipo de persona).', fields: ['field', 'reason', 'violations'] },
  INVALID_POSTAL_CODE: { description: 'El código postal no es válido. `reason`: FORMAT (no son 5 dígitos o no existe ese prefijo) o STATE_MISMATCH (es de otra entidad federativa).', fields: ['field', 'reason', 'violations'] },
  APPLICATION_NOT_EDITABLE: { description: 'La solicitud ya no se puede editar ni enviar en su estado actual (`status`); solo DRAFT y CHANGES_REQUESTED se editan.', fields: ['status'] },
  APPLICATION_TOKEN_INVALID: { description: 'El token de la solicitud no existe, venció o fue reemplazado por uno más nuevo; hay que verificar el correo otra vez.', fields: [] },
  VERIFICATION_CODE_INVALID: { description: 'El código de verificación no es correcto, o no hay ningún código para ese correo; `attemptsRemaining` (solo si hay un código) dice cuántos intentos le quedan.', fields: ['attemptsRemaining?'] },
  VERIFICATION_CODE_EXPIRED: { description: 'El código de verificación de ese correo venció o agotó sus intentos; hay que pedir otro.', fields: [] },
  APPLICATION_INCOMPLETE: { description: 'Faltan datos obligatorios para enviar la solicitud; `fields` lista sus rutas (p. ej. company.rfc, branches[0].phone, consents.privacyNotice) y los documentos que faltan (documents.ID_FRONT, documents.SANITARY_PERMIT[0]).', fields: ['fields'] },
  INVALID_DOCUMENT_TYPE: { description: 'El tipo de archivo del documento no se acepta; `allowed` lista los aceptados (application/pdf, image/jpeg, image/png).', fields: ['field', 'allowed', 'violations'] },
  DOCUMENT_TOO_LARGE: { description: 'El documento excede el máximo de `maxBytes` bytes (10 MB).', fields: ['field', 'maxBytes', 'violations'] },
  UPLOAD_NOT_FOUND: { description: 'La carga indicada no existe, ya se confirmó o venció (10 minutos); hay que pedir otra con requestStoreApplicationUpload.', fields: [] },
  UPLOAD_VERIFICATION_FAILED: {
    description: 'El archivo en el almacenamiento no coincide con la carga pedida. `reason`: NOT_UPLOADED (aún no llega: la carga sigue vigente y se puede confirmar otra vez hasta que venza); y, descartando el archivo y la carga (hay que pedir otra): TYPE_MISMATCH (otro tipo de recurso o de entrega), FORMAT_MISMATCH (otro formato), SIZE_MISMATCH (otro tamaño, o más de 10 MB) o CONTENT_MISMATCH (un PDF que no empieza con %PDF-).',
    fields: ['reason'],
  },
  DOCUMENT_NOT_UPLOADED: { description: 'La solicitud no tiene ese documento cargado (`kind`, `branchIndex`).', fields: ['kind', 'branchIndex'] },
  APPLICATION_NOT_FOUND: { description: 'La solicitud de alta de tienda `id` no existe (o el id no es válido).', fields: ['id'] },
  APPLICATION_INVALID_TRANSITION: {
    description: 'La revisión no puede mover la solicitud de `from` a `to` (p. ej. aprobar una que no está IN_REVIEW, o empezar a revisar una que no está SUBMITTED).',
    fields: ['from', 'to'],
  },

  // ---------- Invitaciones de tienda (PIC-149) ----------
  INVITATION_NOT_FOUND: { description: 'La invitación no existe: el token no es válido, se reemplazó por uno más nuevo (reenvío) o la invitación se revocó.', fields: [] },
  INVITATION_EXPIRED: { description: 'La invitación venció (7 días desde su último envío); el OWNER de la tienda o un ADMIN puede reenviarla.', fields: ['expiresAt'] },
  INVITATION_USED: { description: 'La invitación ya se aceptó; es de un solo uso.', fields: [] },
  INVITATION_ACCOUNT_EXISTS: { description: 'El correo de la invitación ya tiene una cuenta con contraseña: hay que iniciar sesión con ella y aceptar con acceptStoreInvitationForAccount.', fields: [] },
  INVITATION_EMAIL_MISMATCH: { description: 'La sesión es de una cuenta con otro correo que el de la invitación; hay que iniciar sesión con la cuenta de ese correo.', fields: [] },
  INVITATION_STORE_OWNER_CHANGED: { description: 'La sucursal `storeId` de una invitación de OWNER ya tiene otro dueño (un ADMIN la transfirió mientras la invitación esperaba): no se acepta y la invitación sigue pendiente. Un ADMIN debe resolverlo.', fields: ['storeId'] },
  INVITATION_ROLE_CONFLICT: {
    description: 'La cuenta ya tiene otro rol (`currentRole`) que no se puede cambiar por el de la invitación (`role`) sin afectar otras sucursales (p. ej. un ADMIN, o personal de otra tienda invitado con otro rol). Un ADMIN debe resolverlo.',
    fields: ['currentRole', 'role'],
  },

  // ---------- Cuenta de pagos de la sucursal (Stripe Connect) ----------
  PAYMENT_ACCOUNT_REQUIRED: { description: 'La sucursal aún no tiene cuenta de pagos conectada; primero hay que iniciar el onboarding (createStorePaymentOnboardingSession).', fields: [] },
  PAYMENT_ACCOUNT_OWNER_CHANGED: { description: 'La cuenta de pagos de la sucursal la abrió otro propietario (la sucursal cambió de dueño); el propietario actual no puede continuar su onboarding ni abrir su panel. Todavía no hay herramienta para reiniciarla (intervención manual).', fields: [] },

  // ---------- Pago de órdenes con tarjeta (PIC-166) ----------
  CARD_PAYMENTS_UNAVAILABLE: {
    description: 'La sucursal `storeId` no acepta tarjeta para esta compra; se puede pagar en efectivo. `reason`: ACCOUNT_NOT_READY (sin cuenta de pagos lista: sin cuenta, transferencias no activas o cerrada), OWNER_CHANGED (la cuenta la abrió un propietario anterior) o BELOW_MINIMUM (el total es menor que `minimumAmount` pesos, el mínimo de Stripe). No se apartó stock ni turno.',
    fields: ['storeId', 'reason', 'minimumAmount?'],
  },
  ORDER_NOT_AWAITING_PAYMENT: { description: 'La orden `orderId` no espera un pago con PaymentSheet: es en efectivo, usa la página de pago web, ya se pagó o se acabó el tiempo para pagar (`paymentStatus`).', fields: ['orderId', 'paymentStatus'] },
  PAYMENT_NOT_AUTHORIZED: { description: 'La orden `orderId` con tarjeta no tiene la retención autorizada (`paymentStatus`), así que no se puede confirmar.', fields: ['orderId', 'paymentStatus'] },
  PAYMENT_CAPTURE_FAILED: {
    description: 'Stripe rechazó el cobro de la tarjeta al confirmar la orden `orderId`; la orden no se confirmó. `reason`: AUTHORIZATION_EXPIRED (la retención venció o se canceló: la orden se canceló y se repuso el stock) o DECLINED (otro rechazo).',
    fields: ['orderId', 'reason'],
  },
  PAYMENT_REFUND_FAILED: { description: 'Stripe rechazó el reembolso de la orden `orderId` cobrada; la orden no se canceló. Hay que revisarlo en el Dashboard de Stripe.', fields: ['orderId'] },

  // ---------- Generados por Apollo Server ----------
  INTERNAL_SERVER_ERROR: { description: 'Error inesperado del servidor (no es una regla de negocio).', fields: [], source: 'apollo' },
  BAD_USER_INPUT: { description: 'Una variable o argumento no tiene un valor válido para su tipo (p. ej. un DateTime mal formado).', fields: [], source: 'apollo' },
  GRAPHQL_VALIDATION_FAILED: { description: 'La consulta no valida contra el esquema.', fields: [], source: 'apollo' },
  GRAPHQL_PARSE_FAILED: { description: 'La consulta no se puede interpretar como GraphQL.', fields: [], source: 'apollo' },
};

// Razones de FORBIDDEN (extensions.reason). FORBIDDEN conserva su código porque
// el plugin de auditoría clasifica los accesos denegados (ACCESS_DENIED) por él.
export const FORBIDDEN_REASONS = {
  PERMISSION_REQUIRED: 'Falta el permiso `permission` para la operación.',
  NOT_RESOURCE_OWNER: 'El recurso es de otro usuario y no se tiene users:manage.',
  ORDER_VIEW_DENIED: 'No se puede ver esa orden.',
  ORDER_STATUS_CHANGE_DENIED: 'No se puede pasar la orden al estado `status`.',
  ORDER_CANCEL_DENIED: 'No se puede cancelar esa orden.',
  STORE_NOT_ASSIGNED: 'La sucursal `storeId` no está asignada al usuario.',
  OWN_ORDERS_ONLY: 'Solo se pueden consultar las órdenes propias.',
  CANNOT_CHANGE_OWN_ROLE: 'Un usuario no puede cambiar su propio rol.',
  CANNOT_DEACTIVATE_OWN_ACCOUNT: 'Un usuario no puede desactivar su propia cuenta.',
  OWNER_CANNOT_BE_STORE_STAFF: 'Una cuenta propietaria no se puede administrar como personal de sucursal.',
  NOT_ASSIGNED_DRIVER: 'La orden a domicilio tiene otro repartidor asignado: solo él (o ADMIN) la recoge y la entrega, y solo él reporta su ubicación; liberarla pueden él, el personal de mostrador de la sucursal (orders:prepare) o ADMIN.',
  NO_DRIVER_ASSIGNED: 'La orden a domicilio no tiene repartidor asignado: primero hay que aceptarla (acceptDelivery). Al reintentar releaseDelivery significa que ya se liberó.',
  OWN_ORDER: 'Un repartidor no puede aceptar el reparto de una orden suya.',
};

export const isErrorCode = code => typeof code === 'string' && Object.hasOwn(ERROR_CODES, code);

// `code` viaja al cliente en extensions.code; `details` agrega datos para
// reaccionar al error o rearmar el mensaje en otro idioma (p. ej. la cotización
// nueva tras PRICE_CHANGED). El código es obligatorio y debe estar en el catálogo.
export class DomainError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    if (!isErrorCode(code)) throw new TypeError(`DomainError sin código de catálogo: ${String(code)}`);
    this.name = 'DomainError';
    this.extensions = { ...details, code };
  }
}

// ---------- NOT_FOUND ----------
export const ENTITY_LABELS = {
  USER: 'Usuario',
  STORE: 'Sucursal',
  ADDRESS: 'Dirección',
  CATEGORY: 'Categoría',
  PRODUCT: 'Producto',
  PACKAGE: 'Paquete',
  DISCOUNT: 'Descuento',
  ORDER: 'Orden',
  SHOPPING_LIST: 'Lista',
};

export const notFoundError = (entity, id) => new DomainError(
  `${ENTITY_LABELS[entity]} no encontrado${id ? ` (${id})` : ''}.`,
  'NOT_FOUND',
  { entity, id: id == null ? null : String(id) },
);
