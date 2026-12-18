// Which database this process may connect to. Pure rules (no connection, no file access); db.js applies them before it
// creates any connection pool, so every command is covered. Messages and labels never contain a host name, user name,
// password or connection string.
//
//   local      every ordinary command (server, npm run seed-user / seed-device, reset, import, simulator, tests):
//              local PostgreSQL only.
//              Both the application connection (DATABASE_URL / DB_*) and the owner connection (MIGRATE_*) are checked.
//   render     the web server (index.js) on Render: only the Neon POOLED application connection. Render is recognised by
//              the variables Render itself sets (RENDER=true, RENDER_SERVICE_TYPE=web, RENDER_SERVICE_ID) together with
//              NODE_ENV=production; NODE_ENV=production alone is not enough.
//   neon maintenance   only `npm run db:check:neon`, `db:migrate:neon` and `seed-user:neon`: the script must be
//              server/db-check.js, server/migrate.js or server/seed-user.js, started with `node --env-file=.env.neon`,
//              and .env.neon must set ROUTEWATCH_TARGET=neon.
//              The application connection must be Neon POOLED and the owner connection Neon DIRECT, on the same endpoint.
// Anything that cannot be identified safely is refused.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dbTarget, ownerPrefix, isLocalHost, isPooledHost, neonEndpoint } from "./db-config.js";

export const NEON_ENV_FILE = ".env.neon";
export const NEON_MAINTENANCE_SCRIPTS = Object.freeze(["db-check.js", "migrate.js", "seed-user.js"]);
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));

export const TARGET_LABEL = Object.freeze({
  local: "local PostgreSQL", "neon-pooled": "Neon (pooled)", "neon-direct": "Neon (direct)", remote: "a remote PostgreSQL server (not Neon)",
});

/** local | neon-pooled | neon-direct | remote */
export const targetKind = (t) => (isLocalHost(t.host) ? "local" : neonEndpoint(t.host) ? (isPooledHost(t.host) ? "neon-pooled" : "neon-direct") : "remote");

/** Render's own runtime variables (https://render.com/docs/environment-variables) plus NODE_ENV=production. */
export const isRenderWebRuntime = (env) =>
  env.NODE_ENV === "production" && env.RENDER === "true" && env.RENDER_SERVICE_TYPE === "web" && !!String(env.RENDER_SERVICE_ID ?? "").trim();

/** The env files Node was started with (--env-file / --env-file-if-exists), as given. */
export function envFilesFrom(execArgv = []) {
  const files = [];
  for (let i = 0; i < execArgv.length; i++) {
    const m = /^--env-file(?:-if-exists)?(?:=(.*))?$/.exec(execArgv[i]);
    if (m) files.push(m[1] ?? execArgv[++i] ?? "");
  }
  return files;
}

/** The running script's file name when it is a file in server/ (for example "migrate.js"), otherwise "". */
export function serverEntry(argv1, serverDir = SERVER_DIR) {
  if (!argv1) return "";
  const abs = path.resolve(argv1);
  return path.relative(path.resolve(serverDir), path.dirname(abs)) === "" ? path.basename(abs) : "";
}

const refuse = (msg) => { throw new Error(msg); };
const NAMES = { "": "the application connection (DATABASE_URL / DB_*)", MIGRATE_: "the owner connection (MIGRATE_DATABASE_URL / MIGRATE_DB_*)" };

/** Where one connection goes, or an error when that cannot be told safely. */
function identify(prefix, env) {
  const url = env[`${prefix}DATABASE_URL`] || (prefix ? "" : env.DATABASE_URL);
  let t;
  try { t = dbTarget(prefix, env); } catch (e) { refuse(`cannot identify ${NAMES[prefix]}: ${e.message}`); }
  if (url) { // pg can also take the host from ?host= / ?hostaddr=, and an empty host means "use PGHOST or a socket": refuse both
    const u = new URL(url);
    if (!u.hostname || u.searchParams.has("host") || u.searchParams.has("hostaddr"))
      refuse(`cannot identify ${NAMES[prefix]}: its connection string must name the host directly (no empty host, no ?host= or ?hostaddr=)`);
  }
  return { prefix, name: NAMES[prefix], kind: targetKind(t), endpoint: neonEndpoint(t.host) };
}

/**
 * Decides whether this process may open database connections. Returns { mode, targets: [{ name, kind }], warnings } or
 * throws an Error whose message is safe to print. `entry` is serverEntry(process.argv[1]); `execArgv` is process.execArgv.
 */
export function checkDatabaseAccess({ env = process.env, entry = "", execArgv = [] } = {}) {
  const sel = String(env.ROUTEWATCH_TARGET ?? "").trim().toLowerCase();
  if (!["", "local", "neon"].includes(sel)) refuse('ROUTEWATCH_TARGET must be empty, "local" or "neon".');
  const targets = [identify("", env)];
  if (ownerPrefix(env)) targets.push(identify("MIGRATE_", env));
  const out = (mode, warnings = []) => ({ mode, targets: targets.map(({ name, kind }) => ({ name, kind })), warnings });
  const [app, owner] = targets;

  if (entry === "index.js" && isRenderWebRuntime(env)) {
    if (sel === "neon") refuse("ROUTEWATCH_TARGET=neon is for maintenance commands only, not for the web server.");
    if (app.kind !== "neon-pooled") refuse(`on Render the web server must use the Neon POOLED application connection, but ${app.name} is ${TARGET_LABEL[app.kind]}.`);
    // The web server never opens the owner connection (createOwnerPool is used only by migrate/import), so only the
    // application target is reported; owner settings on the web host are flagged for removal.
    return { mode: "render", targets: [{ name: app.name, kind: app.kind }],
      warnings: owner ? ["owner connection settings (MIGRATE_*) are set on the web host: the server never uses them, remove them from Render."] : [] };
  }

  if (sel === "neon") {
    if (!NEON_MAINTENANCE_SCRIPTS.includes(entry))
      refuse("ROUTEWATCH_TARGET=neon is accepted only by `npm run db:check:neon`, `npm run db:migrate:neon` and `npm run seed-user:neon`. This command uses local PostgreSQL only.");
    const files = envFilesFrom(execArgv);
    if (files.length !== 1 || path.basename(files[0]) !== NEON_ENV_FILE)
      refuse(`Neon maintenance settings must come from exactly one file, ${NEON_ENV_FILE} (node --env-file=${NEON_ENV_FILE}). Use the npm scripts.`);
    if (app.kind !== "neon-pooled") refuse(`Neon maintenance needs ${app.name} to be the Neon POOLED string, but it is ${TARGET_LABEL[app.kind]}.`);
    if (owner && owner.kind !== "neon-direct") refuse(`Neon maintenance needs ${owner.name} to be the Neon DIRECT string, but it is ${TARGET_LABEL[owner.kind]}.`);
    if (owner && owner.endpoint !== app.endpoint) refuse("the owner and application connections point at different Neon endpoints.");
    return out("neon-maintenance");
  }

  for (const t of targets) if (t.kind !== "local")
    refuse(`this command uses local PostgreSQL only, but ${t.name} points to ${TARGET_LABEL[t.kind]}. Neon settings belong in server/${NEON_ENV_FILE} (see .env.example).`);
  return out("local");
}

/** One log line, e.g. "local PostgreSQL" or "Neon (pooled), Render web service". No host names. */
export function describeAccess(a) {
  const where = a.targets.map((t) => TARGET_LABEL[t.kind]).filter((v, i, all) => all.indexOf(v) === i).join(" + ");
  return `${where}${a.mode === "render" ? ", Render web service" : a.mode === "neon-maintenance" ? `, Neon maintenance (${NEON_ENV_FILE})` : ""}`;
}
