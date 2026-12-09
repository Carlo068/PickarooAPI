// Transacciones de MongoDB cuando el despliegue las admite (réplica o mongos, como Atlas).
// Un MongoDB suelto (el de docker-compose) no las tiene: `work` corre sin sesión (null) y
// quien lo llama debe ser idempotente y reanudable (ver store-application-provisioning.js).
// La detección se hace una vez, con `hello`, y se recuerda.

/** Runs `work(session)` inside a transaction when supported, else `work(null)`. */
export function createTransactionRunner(connection) {
  let supported = null;

  async function supportsTransactions() {
    if (supported !== null) return supported;
    try {
      const hello = await connection.db.admin().command({ hello: 1 });
      supported = Boolean(hello.setName) || hello.msg === 'isdbgrid';
    } catch {
      return false; // sin respuesta no se recuerda: se vuelve a preguntar en la siguiente
    }
    return supported;
  }

  async function withTransaction(work) {
    if (!(await supportsTransactions())) return work(null);
    const session = await connection.startSession();
    try {
      let result;
      // withTransaction reintenta `work` ante errores transitorios: debe poder repetirse.
      await session.withTransaction(async () => { result = await work(session); });
      return result;
    } finally {
      await session.endSession();
    }
  }

  return { withTransaction, supportsTransactions };
}
