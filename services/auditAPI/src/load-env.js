// Se importa primero en index.js: el .env de la raíz, el propio y, como respaldo, el de mongoAPI
// (JWT_SECRET y Redis deben ser los mismos en los dos servicios). Ver scripts/env-files.js.
import dotenv from 'dotenv';
import { loadEnvFiles } from '../../../scripts/env-files.js';

loadEnvFiles({ name: 'auditAPI', packageFiles: ['services/auditAPI/.env', 'services/mongoAPI/.env'], config: dotenv.config });
