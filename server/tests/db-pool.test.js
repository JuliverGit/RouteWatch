// db.js transactions and migrate.js safety checks, with pg's connect() replaced by a recorder: no connection is
// ever opened (the hosts end in .invalid or are fake *.fake.neon.tech names, in case a check were missing).
// db.js refuses every database except local PostgreSQL unless the process is a Neon maintenance command (db-guard.js), so
// the tests that need a Neon-shaped target act as "npm run db:migrate:neon": script server/migrate.js, --env-file=.env.neon.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const queries = [];
let connects = 0;
pg.Pool.prototype.connect = async function () {
  connects++;
  return { query: async (text, params) => {
    queries.push({ text, params });
    if (/to_regclass/.test(text)) return { rows: [{ ok: true }] };
    if (/FROM pg_tables/.test(text)) return { rows: [{ name: "audit_logs" }, { name: "users" }] };
    return { rows: [] };
  }, release() {} };
};
process.env.DB_SSL = "off";
for (const k of ["DATABASE_URL", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME", "MIGRATE_DB_USER", "MIGRATE_DB_PASSWORD", "MIGRATE_DB_HOST", "MIGRATE_DB_PORT", "MIGRATE_DATABASE_URL", "NODE_ENV",
  "ROUTEWATCH_TARGET", "RENDER", "RENDER_SERVICE_TYPE", "RENDER_SERVICE_ID"]) process.env[k] = ""; // "" (not deleted): server/.env cannot fill them

const { tx, close, query, createOwnerPool } = await import("../db.js");
const { migrate } = await import("../migrate.js"); // loads server/.env too, but every value used below is set explicitly

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realScript = process.argv[1], NEON_FILE_ARG = "--env-file=.env.neon";
/** Acts as `npm run db:migrate:neon` (or another script with the same settings) for the guard in db.js. */
function asNeonCommand(script = "migrate.js") {
  process.env.ROUTEWATCH_TARGET = "neon";
  process.argv[1] = path.join(SERVER, script);
  if (!process.execArgv.includes(NEON_FILE_ARG)) process.execArgv.push(NEON_FILE_ARG);
}
function asLocalCommand() {
  process.env.ROUTEWATCH_TARGET = "";
  process.argv[1] = realScript;
  const i = process.execArgv.indexOf(NEON_FILE_ARG); if (i >= 0) process.execArgv.splice(i, 1);
}
const NEON_POOLED = "postgres://app:pw@ep-test-1-pooler.fake.neon.tech/routewatch";
const NEON_DIRECT = "postgres://owner:pw@ep-test-1.fake.neon.tech/routewatch";

test("tx on a pooled host sets the timeouts inside the transaction", async () => {
  asNeonCommand("db-check.js");
  process.env.DATABASE_URL = NEON_POOLED;
  process.env.MIGRATE_DATABASE_URL = NEON_DIRECT;
  queries.length = 0;
  await tx(async (c) => { await c.query("SELECT 1"); });
  assert.deepEqual(queries.map((q) => q.text.split(" ")[0]), ["BEGIN", "SELECT", "SELECT", "COMMIT"]);
  assert.match(queries[1].text, /set_config\('statement_timeout', \$1, true\), set_config\('idle_in_transaction_session_timeout', \$2, true\)/);
  assert.deepEqual(queries[1].params, ["10000", "15000"]);
  await close();
  asLocalCommand();
  process.env.MIGRATE_DATABASE_URL = "";
});

test("tx on a direct or local host is unchanged (timeouts are startup parameters there)", async () => {
  process.env.DATABASE_URL = "postgres://app:pw@localhost/routewatch";
  queries.length = 0;
  await tx(async (c) => { await c.query("SELECT 1"); });
  assert.deepEqual(queries.map((q) => q.text), ["BEGIN", "SELECT 1", "COMMIT"]);
  await close();
});

test("migrate refuses a pooled owner connection before connecting", async () => {
  process.env.DATABASE_URL = "postgres://app:pw@ep-test-1-pooler.example.invalid/routewatch";
  process.env.MIGRATE_DATABASE_URL = "postgres://owner:pw@ep-test-1-pooler.example.invalid/routewatch";
  const before = connects;
  await assert.rejects(migrate({ log() {} }), /pooled host/);
  assert.equal(connects, before);
});

test("migrate refuses to fall back to the application account in production, before connecting", async () => {
  process.env.DATABASE_URL = "postgres://app:pw@db.example.invalid/routewatch";
  process.env.MIGRATE_DATABASE_URL = "";
  process.env.NODE_ENV = "production";
  const before = connects;
  await assert.rejects(migrate({ log() {} }), /no owner account/);
  assert.equal(connects, before);
  process.env.NODE_ENV = "";
});

test("migrate refuses two connections that name different databases, before connecting", async () => {
  process.env.DATABASE_URL = "postgres://app:pw@db.example.invalid/routewatch";
  process.env.MIGRATE_DATABASE_URL = "postgres://owner:pw@db.example.invalid/other";
  const before = connects;
  await assert.rejects(migrate({ log() {} }), /different databases/);
  assert.equal(connects, before);
});

test("migrate sets the application's rights inside one transaction, revoking before granting", async () => {
  asNeonCommand("migrate.js");
  process.env.DATABASE_URL = NEON_POOLED;
  process.env.MIGRATE_DATABASE_URL = NEON_DIRECT;
  queries.length = 0;
  const logs = [];
  try { await migrate({ log: (m) => logs.push(m) }); } finally { asLocalCommand(); }
  const t = queries.map((q) => q.text);
  const lastCommit = t.lastIndexOf("COMMIT"), begin = t.lastIndexOf("BEGIN");
  const first = t.findIndex((x) => x.startsWith("REVOKE ")), audit = t.indexOf('GRANT SELECT, INSERT ON audit_logs TO "app"');
  assert.ok(begin < first && first < audit && audit < lastCommit, "BEGIN, REVOKE ..., GRANT ..., COMMIT");
  assert.equal(t[first], 'REVOKE ALL ON TABLE public."audit_logs", public."users" FROM "app"');
  assert.ok(!t.some((x) => /^GRANT .*(UPDATE|DELETE|TRUNCATE).* ON audit_logs/.test(x)));
  assert.match(logs.at(-1), /granted the application account "app" exactly its limited privileges/);
});

test("guard: a local command pointed at Neon or another remote server is refused before any connection", async () => {
  asLocalCommand();
  const before = connects;
  for (const [app, owner] of [[NEON_POOLED, ""], ["postgres://app:pw@db.example.invalid/routewatch", ""], ["postgres://app:pw@localhost/routewatch", NEON_DIRECT]]) {
    process.env.DATABASE_URL = app; process.env.MIGRATE_DATABASE_URL = owner;
    await assert.rejects(async () => query("SELECT 1"), /uses local PostgreSQL only/);
    assert.throws(() => createOwnerPool(), /uses local PostgreSQL only|no owner account|pooled host/);
  }
  assert.equal(connects, before);
  process.env.MIGRATE_DATABASE_URL = "";
});

test("guard: ROUTEWATCH_TARGET=neon and .env.neon do not unlock Neon for the server or the device, reset and import scripts", async () => {
  process.env.DATABASE_URL = NEON_POOLED; process.env.MIGRATE_DATABASE_URL = NEON_DIRECT;
  const before = connects;
  for (const script of ["index.js", "seed-device.js", "reset-password.js", "import-json.js", "simulator.js"]) {
    asNeonCommand(script);
    try { await assert.rejects(async () => query("SELECT 1"), /accepted only by .npm run db:check:neon., .npm run db:migrate:neon. and .npm run seed-user:neon./, script); }
    finally { asLocalCommand(); }
  }
  assert.equal(connects, before);
  process.env.DATABASE_URL = ""; process.env.MIGRATE_DATABASE_URL = "";
});

test("guard: seed-user:neon gets the Neon pooled application pool, and still only with .env.neon and ROUTEWATCH_TARGET=neon", async () => {
  process.env.DATABASE_URL = NEON_POOLED; process.env.MIGRATE_DATABASE_URL = NEON_DIRECT;
  asNeonCommand("seed-user.js");
  try {
    const before = connects;
    await tx(async (c) => { await c.query("SELECT 1"); }); // the recorder, not a connection
    assert.equal(connects, before + 1);
    await close();
    process.execArgv.splice(process.execArgv.indexOf(NEON_FILE_ARG), 1); // no .env.neon
    await assert.rejects(async () => query("SELECT 1"), /exactly one file/);
    process.execArgv.push(NEON_FILE_ARG); process.env.ROUTEWATCH_TARGET = ""; // no ROUTEWATCH_TARGET: local rule
    await assert.rejects(async () => query("SELECT 1"), /uses local PostgreSQL only/);
    assert.equal(connects, before + 1);
  } finally { await close(); asLocalCommand(); process.env.DATABASE_URL = ""; process.env.MIGRATE_DATABASE_URL = ""; }
});

test("guard: on Render the web server gets the pooled application pool, never the owner pool", async () => {
  Object.assign(process.env, { NODE_ENV: "production", RENDER: "true", RENDER_SERVICE_TYPE: "web", RENDER_SERVICE_ID: "srv-fake123", DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_DIRECT });
  process.argv[1] = path.join(SERVER, "index.js");
  try {
    queries.length = 0;
    await tx(async (c) => { await c.query("SELECT 1"); });                      // allowed (connect is the recorder)
    assert.match(queries[1].text, /set_config\('statement_timeout'/);          // pooled: timeouts per transaction
    assert.throws(() => createOwnerPool(), /never opens the owner connection/);
  } finally {
    await close(); asLocalCommand();
    for (const k of ["NODE_ENV", "RENDER", "RENDER_SERVICE_TYPE", "RENDER_SERVICE_ID", "DATABASE_URL", "MIGRATE_DATABASE_URL"]) process.env[k] = "";
  }
});
