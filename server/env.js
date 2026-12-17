// Loads server/.env (if it exists) into process.env. Real environment variables always win over the file.
// Import this FIRST in every entry file, so the other modules see the settings when they start.
//
// server/.env is for LOCAL development only. Neon settings live in server/.env.neon and are loaded only by the explicit
// maintenance commands (`npm run db:check:neon`, `npm run db:migrate:neon`) through Node's own --env-file. A process
// started with --env-file never loads server/.env as well, so the two files cannot be mixed. See db-guard.js.
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { envFilesFrom } from "./db-guard.js";

if (!envFilesFrom(process.execArgv).length)
  dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), ".env"), quiet: true });
