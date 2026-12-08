// npm run store-applications:purge-documents [-- --dry-run]
// Retención de los documentos de alta de tienda (infrastructure/store-application-document-retention.js):
// borra de Cloudinary los de solicitudes REJECTED hace más de 90 días y los de borradores
// abandonados hace más de 30, los descartados y los huérfanos de la carpeta privada. Con --dry-run solo cuenta. Usa MONGODB_URI y CLOUDINARY_* del
// entorno; en Render se agenda como Cron Job (README). Solo imprime conteos.
import 'dotenv/config';
import mongoose from 'mongoose';
import { mongoConnection } from '../../../scripts/hosted-env.mjs';
import { StoreApplication } from './infrastructure/models/store-application.js';
import { createStoreApplicationStorage } from './infrastructure/store-application-storage.js';
import { purgeStoreApplicationDocuments } from './infrastructure/store-application-document-retention.js';

const dryRun = process.argv.includes('--dry-run');
const storage = createStoreApplicationStorage();
const mongo = mongoConnection();

if (!storage && !dryRun) {
  console.error('❌ Falta CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY o CLOUDINARY_API_SECRET: no se borró nada.');
  process.exitCode = 1;
} else {
  try {
    await mongoose.connect(mongo.uri, { ...mongo.options, serverSelectionTimeoutMS: 10_000, autoIndex: false });
    const summary = await purgeStoreApplicationDocuments({ StoreApplication, storage, dryRun });
    console.log(`${dryRun ? '🔎 Simulación' : '🧹 Retención'}: ${summary.applications} solicitudes, ${summary.assets} archivos`
      + ` (${summary.purgedApplications} purgadas; borrados ${summary.deleted}, fallidos ${summary.failed}, omitidas ${summary.skipped});`
      + ` huérfanos: ${summary.orphans} (borrados ${summary.orphansDeleted}).`);
    if (summary.failed) process.exitCode = 1;
  } catch (err) {
    console.error('❌ La retención de documentos falló:', err?.extensions?.code ?? err?.name ?? 'ERROR');
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
