// `npm start` / `node scripts/start.js`: levanta mongoAPI, auditAPI (salvo AUDIT_ENABLED=false)
// y el gateway en el mismo contenedor, sin --watch. La lógica está en supervisor.js.
import { loadRootEnv } from './load-root-env.js';

// Render variables stay authoritative; dotenv only fills values absent from the process.
loadRootEnv();
const { startPlan } = await import('./start-plan.js');
const { supervise } = await import('./supervisor.js');

const { stop } = supervise(startPlan());
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => stop(0));
