// Se importa primero en index.js: el .env de la raíz y luego gateway/.env (ver scripts/env-files.js).
import dotenv from 'dotenv';
import { loadEnvFiles } from '../scripts/env-files.js';

loadEnvFiles({ name: 'gateway', packageFiles: ['gateway/.env'], config: dotenv.config });
