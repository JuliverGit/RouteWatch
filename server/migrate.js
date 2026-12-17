// Applies the numbered SQL files in ./migrations to the database, once each, in order.
// Usage: npm run db:migrate (local PostgreSQL), npm run db:migrate:neon (Neon, settings from server/.env.neon; see db-guard.js)
// Safe to run again: applied migrations are recorded in schema_migrations and skipped. If an applied file was
// edited afterwards (its checksum changed) this stops instead of guessing.
//
// Accounts: set MIGRATE_DB_USER / MIGRATE_DB_PASSWORD to an account that may create tables (the owner). The server
// itself then runs as DB_USER, a least-privilege account that is granted only what it needs (see grantApp below).
// If MIGRATE_* is not set, DB_USER does both jobs (local development only: refused for NODE_ENV=production or a
// Neon/pooled application host). The owner connection must be DIRECT, never a pooled (-pooler) host, because the
// advisory lock below is held for the whole session. See db-config.js.
import "./env.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createOwnerPool, databaseAccess } from "./db.js";
import { describeAccess } from "./db-guard.js";
import { checkOwner, dbTarget, grantDecision } from "./db-config.js";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const LOCK = 727_001; // advisory lock id: two people running the migration at once cannot clash

const tableExists = async (client, name) => (await client.query("SELECT to_regclass($1) IS NOT NULL AS ok", [`public.${name}`])).rows[0].ok;

/** Exactly what the web server's account may do, table by table. Nothing else is granted: no TRUNCATE anywhere, and no
 *  sequence rights (every id column is GENERATED ALWAYS AS IDENTITY, which needs none). */
export const APP_GRANTS = [
  { privileges: "SELECT, INSERT, UPDATE", tables: ["users", "buses", "tracking_devices", "stops", "routes"] },
  { privileges: "SELECT, INSERT, UPDATE, DELETE", tables: ["sessions", "route_stops", "bus_route_assignments", "conductor_assignments"] },
  { privileges: "SELECT, INSERT, UPDATE", tables: ["service_alerts"] },     // alerts are never deleted: they end as 'resolved'
  { privileges: "SELECT, INSERT", tables: ["notifications"] },
  { privileges: "UPDATE (read_at)", tables: ["notifications"] },            // the only column the web server may change
  { privileges: "SELECT, INSERT", tables: ["audit_logs"] },                 // append-only: no UPDATE, DELETE or TRUNCATE
  { privileges: "SELECT, INSERT, UPDATE, DELETE", tables: ["pending_registrations", "password_reset_codes"], since: "pending_registrations" }, // migration 004
  { privileges: "SELECT", tables: ["schema_migrations"] },
];

/**
 * Sets the application account's rights to exactly APP_GRANTS. Call it inside a transaction (migrate() does), so the
 * server never sees a moment without its rights. It first revokes everything the app holds on the tables and sequences
 * this owner owns (that also removes extra rights from earlier grants or from ALTER DEFAULT PRIVILEGES), and CREATE on
 * the schema, then grants the list. It cannot remove rights granted by another role or inherited from a group the app
 * belongs to (such as Neon's neon_superuser): npm run db:check reports those.
 */
export async function grantApp(client, appRole) {
  const q = pg.escapeIdentifier(appRole);
  const owned = async (sql) => (await client.query(sql)).rows.map((r) => `public.${pg.escapeIdentifier(r.name)}`);
  const tables = await owned("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user");
  const sequences = await owned("SELECT sequencename AS name FROM pg_sequences WHERE schemaname = 'public' AND sequenceowner = current_user");
  if (tables.length) await client.query(`REVOKE ALL ON TABLE ${tables.join(", ")} FROM ${q}`);   // column rights go with them
  if (sequences.length) await client.query(`REVOKE ALL ON SEQUENCE ${sequences.join(", ")} FROM ${q}`);
  await client.query(`REVOKE CREATE ON SCHEMA public FROM ${q}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${q}`);
  for (const g of APP_GRANTS) {
    if (g.since && !(await tableExists(client, g.since))) continue;
    await client.query(`GRANT ${g.privileges} ON ${g.tables.join(", ")} TO ${q}`);
  }
}

/** The highest migration number shipped with this version of the server (the server refuses to start on an older schema). */
export const latestVersion = () => Math.max(0, ...fs.readdirSync(DIR).filter((f) => /^\d{3}_.+\.sql$/.test(f)).map((f) => Number(f.slice(0, 3))));

export async function migrate({ log = console.log } = {}) {
  // Decide everything before connecting: a pooled owner host, a missing owner account in a deployment, or two
  // connections that name different databases stop here, before any change is made.
  const plan = grantDecision(dbTarget(checkOwner()), dbTarget(""));
  if (plan.error) throw new Error(plan.error);
  const pool = createOwnerPool();
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version int PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Map((await client.query("SELECT version, name, checksum FROM schema_migrations")).rows.map((r) => [r.version, r]));
    const files = fs.readdirSync(DIR).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
    let applied = 0;
    for (const file of files) {
      const version = Number(file.slice(0, 3)), sql = fs.readFileSync(path.join(DIR, file), "utf8");
      const checksum = crypto.createHash("sha256").update(sql).digest("hex");
      const prev = done.get(version);
      if (prev) {
        if (prev.checksum !== checksum) throw new Error(`Migration ${file} was changed after it was applied. Add a new migration instead of editing it.`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [version, file, checksum]);
        await client.query("COMMIT");
      } catch (e) { await client.query("ROLLBACK"); throw e; }
      applied++; log(`applied ${file}`);
    }
    if (!applied) log("schema is up to date");
    if (plan.grant) {
      await client.query("BEGIN");
      try { await grantApp(client, plan.app); await client.query("COMMIT"); }
      catch (e) { await client.query("ROLLBACK").catch(() => {}); throw e; }
      log(`granted the application account "${plan.app}" exactly its limited privileges (earlier extra rights from this owner removed)`);
    }
    else log(`privileges not granted: ${plan.reason}`);
    return { applied, latest: files.length ? Number(files.at(-1).slice(0, 3)) : 0 };
  } finally {
    try { await client.query("SELECT pg_advisory_unlock($1)", [LOCK]); } catch { /* ignore */ }
    client.release(); await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try { console.log(`[db] target: ${describeAccess(databaseAccess())}`); await migrate(); }
  catch (e) { console.error(`Migration failed: ${e.message}`); process.exit(1); }
}
