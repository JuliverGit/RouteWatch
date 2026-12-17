// Pure rules for the database connection settings (no connection is ever made here, and no password is ever
// returned or put into an error message). Used by db.js and migrate.js; tested in tests/db-config.test.js.
//
// Two connections can be configured:
//   application (the web server)   DATABASE_URL, or DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD
//   owner (migrations and import)  MIGRATE_DATABASE_URL, or MIGRATE_DB_USER/MIGRATE_DB_PASSWORD
//                                  (+ optional MIGRATE_DB_HOST/MIGRATE_DB_PORT, otherwise DB_HOST/DB_PORT)
// On Neon the application normally uses the POOLED host (its first label ends in "-pooler") and the owner the
// DIRECT host. A pooled (PgBouncer, transaction mode) connection cannot keep session state and refuses most
// startup parameters, so the owner connection must never be pooled.

/** Host, port, user and database of a postgres:// connection string, WITHOUT the password. */
export function describeUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error("the database connection string is not a valid URL"); } // never echo the string: it holds the password
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new Error("the database connection string must start with postgres:// or postgresql://");
  const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  return {
    host: u.hostname.replace(/^\[|\]$/g, "") || "localhost",
    port: Number(u.port) || 5432,
    user: dec(u.username) || u.searchParams.get("user") || undefined,
    database: dec(u.pathname.replace(/^\//, "")) || undefined,
  };
}

export const isLocalHost = (host) => ["localhost", "127.0.0.1", "::1"].includes(String(host).toLowerCase());
/** A Neon pooled host: ep-name-123456-pooler.region.aws.neon.tech (the "-pooler" suffix on the first label). */
export const isPooledHost = (host) => /^[^.]+-pooler\./i.test(String(host));
/** Neon compute endpoint of a host (the same for its direct and pooled names), or null for a non-Neon host. */
export const neonEndpoint = (host) => (/\.neon\.tech$/i.test(String(host)) ? String(host).toLowerCase().split(".")[0].replace(/-pooler$/, "") : null);

/** Where a connection goes (no password): { viaUrl, host, port, user, database, pooled, neon }. */
export function dbTarget(prefix = "", env = process.env) {
  const url = env[`${prefix}DATABASE_URL`] || (prefix ? "" : env.DATABASE_URL);
  const port = Number(env[`${prefix}DB_PORT`] || env.DB_PORT);
  const t = url ? describeUrl(url) : {
    host: env[`${prefix}DB_HOST`] || env.DB_HOST || "localhost",
    port: Number.isInteger(port) && port > 0 ? port : 5432,
    user: env[`${prefix}DB_USER`] || (prefix ? env.DB_USER : undefined) || undefined,
    database: env.DB_NAME || undefined,
  };
  return { viaUrl: !!url, ...t, pooled: isPooledHost(t.host), neon: !!neonEndpoint(t.host) };
}

/** "MIGRATE_" when a separate owner account is configured, otherwise "" (the application account does both jobs). */
export const ownerPrefix = (env = process.env) => (env.MIGRATE_DB_USER || env.MIGRATE_DATABASE_URL ? "MIGRATE_" : "");

/**
 * The prefix for the owner connection, after checking it is safe to use. Throws when:
 *  - no owner account is configured and this is a deployment (NODE_ENV=production, or the application connection
 *    is a Neon or pooled host): no silent fallback to the least-privilege application account;
 *  - the owner connection is pooled: migrations hold a session-level advisory lock, which a transaction-mode
 *    pooler cannot keep.
 */
export function checkOwner(env = process.env) {
  const prefix = ownerPrefix(env);
  if (!prefix) {
    const app = dbTarget("", env);
    if (env.NODE_ENV === "production" || app.pooled || app.neon)
      throw new Error("no owner account is configured for migrations: set MIGRATE_DATABASE_URL (the DIRECT connection string of the owner role). The application account is not used for schema changes in a deployment.");
  }
  if (dbTarget(prefix, env).pooled)
    throw new Error(`${prefix ? "the migration connection (MIGRATE_*)" : "the database connection"} uses a pooled host (-pooler). Migrations and imports need the DIRECT connection string.`);
  return prefix;
}

/**
 * Whether migrate.js should grant the application account its limited privileges.
 * Returns { grant: true, app } | { grant: false, reason } | { error } (error = refuse to migrate at all).
 */
export function grantDecision(owner, app) {
  if (owner.database && app.database && owner.database !== app.database)
    return { error: `the migration connection and the application connection name different databases ("${owner.database}" and "${app.database}")` };
  const eo = neonEndpoint(owner.host), ea = neonEndpoint(app.host);
  if (eo && ea && eo !== ea) return { error: "the migration connection and the application connection point at different Neon endpoints" };
  if (!app.user) return { grant: false, reason: "the application account's user name is not set (put it in DATABASE_URL or DB_USER)" };
  if (!owner.user) return { grant: false, reason: "the owner account's user name is not set (put it in MIGRATE_DATABASE_URL or MIGRATE_DB_USER)" };
  if (owner.user === app.user) return { grant: false, reason: "the server and the migrations use the same account (acceptable for local development only)" };
  return { grant: true, app: app.user };
}

/**
 * Settings PostgreSQL receives when a connection opens. A pooled connection gets only application_name: the
 * timeouts are refused as startup parameters there, so db.js applies them inside each transaction instead.
 */
export function startupParams({ pooled, statementTimeoutMs, idleInTxMs }) {
  return pooled
    ? { application_name: "routewatch" }
    : { application_name: "routewatch", statement_timeout: statementTimeoutMs, idle_in_transaction_session_timeout: idleInTxMs };
}
