// npm run migrate — aplica las migraciones de datos sin arrancar la API.
// Usa la misma conexión que mongoAPI (entorno, .env de la raíz o de mongoAPI; ver config.js). Son las
// mismas migraciones que corren al arrancar mongoAPI e idempotentes: repetirla no cambia nada.
import './load-env.js'; // primero: las variables deben estar antes de importar el resto
import mongoose from 'mongoose';
import { mongoConfig } from './config.js';
import { runMigrations } from './infrastructure/migrations.js';

const mongo = mongoConfig();

try {
  await mongoose.connect(mongo.uri, { ...mongo.options, serverSelectionTimeoutMS: 10_000, autoIndex: false }); // los índices los alinea el arranque (syncIndexes)
  console.log(`✅ MongoDB (${mongoose.connection.name}) conectado.`);
  await runMigrations();
} catch (err) {
  console.error('❌ La migración falló:', err.message);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
