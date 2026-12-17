// db.js transactions and migrate.js safety checks, with pg's connect() replaced by a recorder: no connection is
// ever opened (the hosts end in .invalid, which never resolves, in case a check were missing).
import test from "node:test";
import assert from "node:assert/strict";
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
for (const k of ["DATABASE_URL", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME", "MIGRATE_DB_USER", "MIGRATE_DB_PASSWORD", "MIGRATE_DB_HOST", "MIGRATE_DB_PORT", "MIGRATE_DATABASE_URL", "NODE_ENV"]) process.env[k] = "";

const { tx, close } = await import("../db.js");
const { migrate } = await import("../migrate.js"); // loads server/.env too, but every value used below is set explicitly

test("tx on a pooled host sets the timeouts inside the transaction", async () => {
  process.env.DATABASE_URL = "postgres://app:pw@ep-test-1-pooler.example.invalid/routewatch";
  queries.length = 0;
  await tx(async (c) => { await c.query("SELECT 1"); });
  assert.deepEqual(queries.map((q) => q.text.split(" ")[0]), ["BEGIN", "SELECT", "SELECT", "COMMIT"]);
  assert.match(queries[1].text, /set_config\('statement_timeout', \$1, true\), set_config\('idle_in_transaction_session_timeout', \$2, true\)/);
  assert.deepEqual(queries[1].params, ["10000", "15000"]);
  await close();
});

test("tx on a direct or local host is unchanged (timeouts are startup parameters there)", async () => {
  process.env.DATABASE_URL = "postgres://app:pw@db.example.invalid/routewatch";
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
  process.env.DATABASE_URL = "postgres://app:pw@db.example.invalid/routewatch";
  process.env.MIGRATE_DATABASE_URL = "postgres://owner:pw@db.example.invalid/routewatch";
  queries.length = 0;
  const logs = [];
  await migrate({ log: (m) => logs.push(m) });
  const t = queries.map((q) => q.text);
  const lastCommit = t.lastIndexOf("COMMIT"), begin = t.lastIndexOf("BEGIN");
  const first = t.findIndex((x) => x.startsWith("REVOKE ")), audit = t.indexOf('GRANT SELECT, INSERT ON audit_logs TO "app"');
  assert.ok(begin < first && first < audit && audit < lastCommit, "BEGIN, REVOKE ..., GRANT ..., COMMIT");
  assert.equal(t[first], 'REVOKE ALL ON TABLE public."audit_logs", public."users" FROM "app"');
  assert.ok(!t.some((x) => /^GRANT .*(UPDATE|DELETE|TRUNCATE).* ON audit_logs/.test(x)));
  assert.match(logs.at(-1), /granted the application account "app" exactly its limited privileges/);
});
