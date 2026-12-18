// db-guard.js: which database a process may use. Pure rules, fake host names only (*.fake.neon.tech, *.example.invalid):
// nothing here opens a connection.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { checkDatabaseAccess, describeAccess, envFilesFrom, isRenderWebRuntime, serverEntry, targetKind, NEON_MAINTENANCE_SCRIPTS } from "../db-guard.js";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL = { DB_HOST: "localhost", DB_NAME: "routewatch", DB_USER: "routewatch_app", DB_PASSWORD: "x", MIGRATE_DB_USER: "routewatch_owner", MIGRATE_DB_PASSWORD: "y" };
const NEON_POOLED = "postgres://app:secret-pw@ep-cool-1-pooler.fake.neon.tech/neondb?sslmode=verify-full";
const NEON_DIRECT = "postgres://owner:secret-pw@ep-cool-1.fake.neon.tech/neondb?sslmode=verify-full";
const OTHER_REMOTE = "postgres://app:secret-pw@db.example.invalid/routewatch";
const RENDER = { NODE_ENV: "production", RENDER: "true", RENDER_SERVICE_TYPE: "web", RENDER_SERVICE_ID: "srv-fake123" };
const NEON_FILE = ["--env-file=.env.neon"];
const MAINT = { ROUTEWATCH_TARGET: "neon", DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_DIRECT, DB_SSL: "verify-full" };
const ok = (env, entry = "index.js", execArgv = []) => checkDatabaseAccess({ env, entry, execArgv });
const refused = (env, entry, execArgv, why) => {
  assert.throws(() => checkDatabaseAccess({ env, entry, execArgv }), (e) => {
    assert.match(e.message, why);
    for (const secret of ["secret-pw", "fake.neon.tech", "example.invalid", "ep-cool-1", "routewatch_app", "routewatch_owner"]) assert.ok(!e.message.includes(secret), `message must not contain ${secret}`);
    return true;
  });
};

test("target kinds", () => {
  assert.equal(targetKind({ host: "localhost" }), "local");
  assert.equal(targetKind({ host: "127.0.0.1" }), "local");
  assert.equal(targetKind({ host: "ep-cool-1-pooler.fake.neon.tech" }), "neon-pooled");
  assert.equal(targetKind({ host: "ep-cool-1.fake.neon.tech" }), "neon-direct");
  assert.equal(targetKind({ host: "db.example.invalid" }), "remote");
});

test("a. local PostgreSQL is accepted for every local command (DB_* or a local URL, production mode included)", () => {
  for (const entry of ["index.js", "seed-user.js", "seed-device.js", "reset-password.js", "import-json.js", "migrate.js", "db-check.js", ""]) {
    assert.equal(ok(LOCAL, entry).mode, "local");
    assert.equal(ok({ DATABASE_URL: "postgres://a:b@localhost:5432/routewatch", MIGRATE_DATABASE_URL: "postgres://o:p@127.0.0.1/routewatch" }, entry).mode, "local");
    assert.equal(ok({ ...LOCAL, NODE_ENV: "production" }, entry).mode, "local"); // the deploy smoke tests run production mode locally
    assert.equal(ok({ ...LOCAL, ROUTEWATCH_TARGET: "local" }, entry).mode, "local");
  }
  assert.equal(describeAccess(ok(LOCAL)), "local PostgreSQL");
});

test("b. Neon (pooled or direct) and other remote servers are refused by local development", () => {
  for (const entry of ["index.js", "seed-user.js", "import-json.js", "migrate.js", "db-check.js", ""]) {
    refused({ ...LOCAL, DATABASE_URL: NEON_POOLED }, entry, [], /uses local PostgreSQL only.*Neon \(pooled\)/);
    refused({ ...LOCAL, DATABASE_URL: NEON_DIRECT }, entry, [], /Neon \(direct\)/);
    refused({ ...LOCAL, DB_HOST: "ep-cool-1-pooler.fake.neon.tech" }, entry, [], /Neon \(pooled\)/);
    refused({ ...LOCAL, DATABASE_URL: OTHER_REMOTE }, entry, [], /a remote PostgreSQL server \(not Neon\)/);
    refused({ ...MAINT }, entry, [], /Neon maintenance settings must come from exactly one file|accepted only by/); // Neon settings without .env.neon
  }
  // production mode alone does not allow Neon (no Render variables)
  refused({ ...LOCAL, DATABASE_URL: NEON_POOLED, NODE_ENV: "production" }, "index.js", [], /uses local PostgreSQL only/);
});

test("c. ROUTEWATCH_TARGET=neon never unlocks the API or the other local commands, even with .env.neon", () => {
  for (const entry of ["index.js", "seed-device.js", "reset-password.js", "import-json.js", "simulator.js", "seed-user.mjs", "seed-users.js", ""])
    refused({ ...MAINT }, entry, NEON_FILE, /accepted only by `npm run db:check:neon`, `npm run db:migrate:neon` and `npm run seed-user:neon`/);
  refused({ ...MAINT, ...RENDER }, "index.js", NEON_FILE, /maintenance commands only, not for the web server/);
});

test("d. Neon maintenance: only db-check.js / migrate.js / seed-user.js, only via --env-file=.env.neon, only pooled app + direct owner on one endpoint", () => {
  assert.deepEqual(NEON_MAINTENANCE_SCRIPTS, ["db-check.js", "migrate.js", "seed-user.js"]);
  assert.ok(Object.isFrozen(NEON_MAINTENANCE_SCRIPTS));
  for (const entry of NEON_MAINTENANCE_SCRIPTS) {
    const a = ok(MAINT, entry, NEON_FILE);
    assert.equal(a.mode, "neon-maintenance");
    assert.deepEqual(a.targets.map((t) => t.kind), ["neon-pooled", "neon-direct"]);
    assert.equal(describeAccess(a), "Neon (pooled) + Neon (direct), Neon maintenance (.env.neon)");
    assert.equal(ok(MAINT, entry, ["--env-file", path.join(SERVER, ".env.neon")]).mode, "neon-maintenance");
    assert.equal(ok({ ...MAINT, MIGRATE_DATABASE_URL: "" }, entry, NEON_FILE).mode, "neon-maintenance"); // db:check needs no owner (migrate's checkOwner demands one)

    refused(MAINT, entry, [], /exactly one file, \.env\.neon/);                                        // not started by the npm script
    refused(MAINT, entry, ["--env-file=.env"], /exactly one file/);                                     // a different file
    refused(MAINT, entry, ["--env-file=.env", "--env-file=.env.neon"], /exactly one file/);            // two files mixed
    refused(MAINT, entry, ["--env-file-if-exists=.env.neon", "--env-file=.env.neon"], /exactly one file/);
    refused({ ...MAINT, DATABASE_URL: NEON_DIRECT }, entry, NEON_FILE, /application connection.*POOLED.*Neon \(direct\)/);
    refused({ ...MAINT, MIGRATE_DATABASE_URL: NEON_POOLED }, entry, NEON_FILE, /owner connection.*DIRECT.*Neon \(pooled\)/);
    refused({ ...MAINT, DATABASE_URL: "postgres://a:b@localhost/routewatch" }, entry, NEON_FILE, /POOLED.*local PostgreSQL/);   // ambiguous
    refused({ ...MAINT, MIGRATE_DATABASE_URL: "postgres://o:p@localhost/routewatch" }, entry, NEON_FILE, /DIRECT.*local/);
    refused({ ...MAINT, DATABASE_URL: OTHER_REMOTE }, entry, NEON_FILE, /not Neon/);
    refused({ ...MAINT, MIGRATE_DATABASE_URL: "postgres://o:secret-pw@ep-other-2.fake.neon.tech/neondb" }, entry, NEON_FILE, /different Neon endpoints/);
  }
  // a file in another folder with the same name is not one of the allowlisted scripts
  assert.equal(serverEntry(path.join(SERVER, "migrate.js")), "migrate.js");
  assert.equal(serverEntry(path.join(SERVER, "tests", "migrate.js")), "");
  assert.equal(serverEntry(path.join(os.tmpdir(), "db-check.js")), "");
  assert.equal(serverEntry(path.join(SERVER, "seed-user.js")), "seed-user.js");
  assert.equal(serverEntry(path.join(SERVER, "tests", "seed-user.js")), "");
  assert.equal(serverEntry(path.join(os.tmpdir(), "seed-user.js")), "");
  assert.equal(serverEntry(undefined), "");
});

test("e. Render: the web server runs on the Neon pooled application connection, recognised by Render's own variables", () => {
  const a = ok({ ...RENDER, DATABASE_URL: NEON_POOLED, DB_SSL: "verify-full" }, "index.js");
  assert.equal(a.mode, "render");
  assert.deepEqual(a.warnings, []);
  assert.equal(describeAccess(a), "Neon (pooled), Render web service");
  // MIGRATE_* on the web host: still starts (the server never uses it) but says to remove it
  const withOwner = ok({ ...RENDER, DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_DIRECT }, "index.js");
  assert.match(withOwner.warnings[0], /remove them from Render/);
  assert.deepEqual(withOwner.targets.map((t) => t.kind), ["neon-pooled"]); // the unused owner connection is not reported as a target
  refused({ ...RENDER, DATABASE_URL: NEON_DIRECT }, "index.js", [], /POOLED.*Neon \(direct\)/);
  refused({ ...RENDER, DATABASE_URL: OTHER_REMOTE }, "index.js", [], /POOLED.*not Neon/);
  refused({ ...RENDER, ...LOCAL }, "index.js", [], /POOLED.*local PostgreSQL/);
  // NODE_ENV=production alone, or any Render variable missing or different, is not Render
  for (const drop of ["NODE_ENV", "RENDER", "RENDER_SERVICE_TYPE", "RENDER_SERVICE_ID"]) {
    const env = { ...RENDER, DATABASE_URL: NEON_POOLED }; delete env[drop];
    assert.equal(isRenderWebRuntime(env), false, drop);
    refused(env, "index.js", [], /uses local PostgreSQL only/);
  }
  for (const [k, v] of [["RENDER", "1"], ["RENDER", "TRUE"], ["RENDER_SERVICE_TYPE", "worker"], ["RENDER_SERVICE_ID", "  "], ["NODE_ENV", "development"]])
    assert.equal(isRenderWebRuntime({ ...RENDER, [k]: v }), false, `${k}=${v}`);
  // only the web server gets the Render rule: a script run in a Render shell is a local command
  for (const entry of ["seed-user.js", "migrate.js", "db-check.js", "import-json.js", "reset-password.js"])
    refused({ ...RENDER, DATABASE_URL: NEON_POOLED }, entry, [], /uses local PostgreSQL only/);
});

test("f. missing, unknown or unreadable configuration fails closed, without echoing it", () => {
  for (const v of ["prod", "production", "neon ", "Neon-prod", "remote"])
    if (v.trim().toLowerCase() !== "neon") refused({ ...LOCAL, ROUTEWATCH_TARGET: v }, "index.js", [], /must be empty, "local" or "neon"/);
  refused({ DATABASE_URL: "not a url secret-pw" }, "index.js", [], /cannot identify the application connection/);
  refused({ DATABASE_URL: "mysql://a:secret-pw@localhost/db" }, "index.js", [], /cannot identify/);
  refused({ DATABASE_URL: "postgres:///routewatch" }, "index.js", [], /must name the host directly/);               // empty host: PGHOST/socket decides
  refused({ DATABASE_URL: "postgres://a:secret-pw@localhost/db?host=db.example.invalid" }, "index.js", [], /must name the host directly/);
  refused({ DATABASE_URL: "postgres://a:secret-pw@localhost/db?hostaddr=10.0.0.1" }, "index.js", [], /must name the host directly/);
  refused({ ...LOCAL, MIGRATE_DATABASE_URL: "postgres://o:secret-pw@/db?host=ep-cool-1.fake.neon.tech" }, "migrate.js", [], /owner connection/);
  // nothing configured at all: DB_HOST defaults to localhost, so only a local server could be reached
  assert.equal(ok({}, "index.js").mode, "local");
});

test("g. both DATABASE_URL and MIGRATE_DATABASE_URL (and MIGRATE_DB_HOST) are checked", () => {
  refused({ ...LOCAL, MIGRATE_DATABASE_URL: NEON_DIRECT }, "index.js", [], /owner connection.*Neon \(direct\)/);
  refused({ ...LOCAL, MIGRATE_DB_HOST: "ep-cool-1.fake.neon.tech" }, "seed-user.js", [], /owner connection.*Neon \(direct\)/);
  refused({ ...LOCAL, DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: "postgres://o:p@localhost/db" }, "migrate.js", [], /application connection.*Neon \(pooled\)/);
  assert.deepEqual(ok(LOCAL).targets.map((t) => t.kind), ["local", "local"]);
});

test("h. the smoke-test harness refuses remote application or owner targets before it connects", () => {
  const src = fs.readFileSync(path.join(SERVER, "..", "client", "tests", "harness.mjs"), "utf8");
  const guard = src.indexOf("checkDatabaseAccess("), firstDb = src.indexOf('serverModule("db.js")');
  assert.ok(guard > 0 && firstDb > guard, "the harness checks the targets before it loads db.js");
  assert.match(src, /access\.mode !== "local"/);
  // the harness runs from client/tests, so it gets the local rule: no Neon, no remote, no ROUTEWATCH_TARGET=neon
  refused({ ...LOCAL, MIGRATE_DATABASE_URL: NEON_DIRECT }, serverEntry(path.join(SERVER, "..", "client", "tests", "run.mjs")), [], /owner connection/);
  refused({ ...LOCAL, ROUTEWATCH_TARGET: "neon" }, "", [], /accepted only by/);
});

test("env.js: a process started with --env-file does not load server/.env as well", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-envfile-"));
  const file = path.join(dir, ".env.neon");
  fs.writeFileSync(file, "ROUTEWATCH_TARGET=neon\n");
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "" };
  const probe = `await import(${JSON.stringify(new URL("../env.js", import.meta.url).href)});` +
    `console.log(JSON.stringify(["DB_HOST","DB_NAME","DB_USER","DATABASE_URL","MIGRATE_DATABASE_URL","MIGRATE_DB_USER","DB_SSL"].filter((k) => k in process.env)), process.env.ROUTEWATCH_TARGET);`;
  try {
    const r = spawnSync(process.execPath, [`--env-file=${file}`, "--input-type=module", "-e", probe], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "[] neon"); // nothing from server/.env, only the file given (names only are printed, never values)
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(envFilesFrom(["--env-file=a", "--watch", "--env-file", "b", "--env-file-if-exists=c"]), ["a", "b", "c"]);
});
