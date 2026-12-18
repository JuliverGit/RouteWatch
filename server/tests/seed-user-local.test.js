// The local `npm run seed-user` path (no --env-file, no ROUTEWATCH_TARGET=neon) with NEW_USER_PASSWORD, as before the
// Neon command was added. pg's Pool is replaced by a recorder: no connection is opened and no account is created.
// The settings below are set before seed-user.js loads, so server/.env cannot fill them in (real variables always win).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import pg from "pg";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASSWORD = "local-test-pw-123";
const queries = [];
pg.Pool.prototype.query = async function (text, params) { queries.push({ text, params }); return { rows: [], rowCount: 1 }; };
pg.Pool.prototype.connect = async function () { throw new Error("stub: no connection"); };
for (const k of ["DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD", "DB_NAME", "MIGRATE_DB_USER", "MIGRATE_DB_PASSWORD", "MIGRATE_DB_HOST", "MIGRATE_DB_PORT",
  "MIGRATE_DATABASE_URL", "ROUTEWATCH_TARGET", "NODE_ENV", "RENDER", "RENDER_SERVICE_TYPE", "RENDER_SERVICE_ID"]) process.env[k] = "";
Object.assign(process.env, { DATABASE_URL: "postgres://app:pw@localhost/routewatch_stub", DB_SSL: "off", NEW_USER_PASSWORD: PASSWORD });

/** Runs seed-user.js's main() in this process as `node seed-user.js ...args`; returns its output. process.exit becomes a throw. */
let run = 0;
async function seedUser(...args) {
  const out = [], saved = { argv: process.argv, log: console.log, error: console.error, exit: process.exit };
  process.argv = [process.execPath, path.join(SERVER, "seed-user.js"), ...args];
  console.log = (...a) => out.push(a.join(" ")); console.error = (...a) => out.push(a.join(" "));
  process.exit = (code) => { throw Object.assign(new Error("exit"), { exitCode: code }); };
  let exitCode = 0;
  try { await import(`../seed-user.js?run=${++run}`); exitCode = process.exitCode ?? 0; }
  catch (e) { if (e.message !== "exit") throw e; exitCode = e.exitCode; }
  finally { Object.assign(process, { argv: saved.argv, exit: saved.exit }); console.log = saved.log; console.error = saved.error; process.exitCode = undefined; }
  const text = out.join("\n");
  assert.ok(!text.includes(PASSWORD), "the password is never printed");
  return { exitCode, text };
}

test("local seed-user with NEW_USER_PASSWORD: one INSERT of the normalised name, a bcrypt hash (cost 12) and the role", async () => {
  queries.length = 0;
  const r = await seedUser("RWT-Local1", "dispatcher");
  assert.equal(r.exitCode, 0);
  assert.equal(r.text, 'Created dispatcher account "rwt-local1".');
  assert.equal(queries.length, 1);
  assert.match(queries[0].text, /^INSERT INTO users \(username, password_hash, role\) VALUES \(\$1, \$2, \$3\)$/);
  const [name, hash, role] = queries[0].params;
  assert.equal(name, "rwt-local1"); assert.equal(role, "dispatcher");
  assert.match(hash, /^\$2[aby]\$12\$/);
  assert.ok(bcrypt.compareSync(PASSWORD, hash));
  assert.ok(!JSON.stringify(queries).includes(PASSWORD), "the plaintext never reaches the database");
});

test("local seed-user: usage and invalid usernames are refused before any query, with the same messages", async () => {
  queries.length = 0;
  for (const args of [[], ["rwt-local2"], ["rwt-local2", "superuser"]]) {
    const r = await seedUser(...args);
    assert.equal(r.exitCode, 1);
    assert.equal(r.text, "Usage: npm run seed-user -- <username> <admin|dispatcher|conductor|passenger>");
  }
  for (const bad of ["ab", "bad name", "x".repeat(33)]) {
    const r = await seedUser(bad, "admin");
    assert.equal(r.exitCode, 1);
    assert.equal(r.text, "Error: Username must be 3-32 characters: letters, numbers, . _ -");
  }
  assert.equal(queries.length, 0);
});

test("local seed-user: the password policy of createUser still applies (nothing is written)", async () => {
  queries.length = 0;
  process.env.NEW_USER_PASSWORD = "short";
  try {
    const r = await seedUser("rwt-local3", "admin");
    assert.equal(r.exitCode, 1);
    assert.equal(r.text, "Error: Password must be at least 8 characters");
    assert.equal(queries.length, 0);
  } finally { process.env.NEW_USER_PASSWORD = PASSWORD; }
});
