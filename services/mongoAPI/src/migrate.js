// npm run migrate — aplica las migraciones de datos sin arrancar la API.
// Usa el MONGODB_URI del .env de mongoAPI (o del entorno). Son las mismas
// que corren al arrancar mongoAPI e idempotentes: repetirla no cambia nada.
import 'dotenv/config';
import mongoose from 'mongoose';
import { mongoConnection } from '../../../scripts/hosted-env.mjs';
import { runMigrations } from './infrastructure/migrations.js';

const mongo = mongoConnection();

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
