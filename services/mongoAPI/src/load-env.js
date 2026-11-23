// Se importa primero en index.js y migrate.js: el .env de la raíz y luego services/mongoAPI/.env
// (ver scripts/env-files.js).
import dotenv from 'dotenv';
import { loadEnvFiles } from '../../../scripts/env-files.js';

loadEnvFiles({ name: 'mongoAPI', packageFiles: ['services/mongoAPI/.env'], config: dotenv.config });
