// Database connection settings: URL parsing, direct versus pooled hosts, owner-account checks and the
// permission-grant decision. Pure functions only: nothing here opens a connection (the passwords are fake).
import test from "node:test";
import assert from "node:assert/strict";
import { describeUrl, isPooledHost, neonEndpoint, dbTarget, ownerPrefix, checkOwner, grantDecision, startupParams } from "../db-config.js";
import { dbConfig } from "../db.js";

const PW = "Sup3r-Secret_pw";
const NEON_DIRECT = `postgresql://routewatch_owner:${PW}@ep-cool-rain-123456.us-east-2.aws.neon.tech/routewatch?sslmode=require&channel_binding=require`;
const NEON_POOLED = `postgresql://routewatch_app:${PW}@ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech/routewatch?sslmode=require`;
const LOCAL = { DB_HOST: "localhost", DB_PORT: "5432", DB_NAME: "routewatch", DB_USER: "routewatch_app", DB_PASSWORD: PW, MIGRATE_DB_USER: "routewatch_owner", MIGRATE_DB_PASSWORD: PW };
const noSecret = (v) => assert.ok(!JSON.stringify(v).includes(PW), "the password must never appear");

test("describeUrl: user, host, port and database without the password", () => {
  const d = describeUrl(NEON_POOLED);
  assert.deepEqual(d, { host: "ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech", port: 5432, user: "routewatch_app", database: "routewatch" });
  noSecret(d);
  assert.equal(describeUrl(`postgres://us%40er:${PW}@db.example.invalid:6543/my%20db`).user, "us@er");
  assert.equal(describeUrl(`postgres://us%40er:${PW}@db.example.invalid:6543/my%20db`).port, 6543);
  assert.equal(describeUrl(`postgres://us%40er:${PW}@db.example.invalid:6543/my%20db`).database, "my db");
  assert.equal(describeUrl(`postgres://db.example.invalid/x?user=fromquery`).user, "fromquery");
  assert.equal(describeUrl(`postgres://db.example.invalid/x`).user, undefined);
});

test("describeUrl: bad strings are refused without echoing them", () => {
  for (const bad of [`not a url ${PW}`, `mysql://u:${PW}@h/db`, `http://u:${PW}@h/db`]) {
    assert.throws(() => describeUrl(bad), (e) => { assert.ok(!e.message.includes(PW)); return true; });
  }
});

test("pooled and Neon host detection", () => {
  assert.equal(isPooledHost("ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech"), true);
  assert.equal(isPooledHost("ep-cool-rain-123456.us-east-2.aws.neon.tech"), false);
  assert.equal(isPooledHost("localhost"), false);
  assert.equal(isPooledHost("db.my-pooler.example.com"), false); // only the first label counts
  assert.equal(neonEndpoint("ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech"), "ep-cool-rain-123456");
  assert.equal(neonEndpoint("EP-Cool-Rain-123456.us-east-2.aws.neon.tech"), "ep-cool-rain-123456");
  assert.equal(neonEndpoint("db.example.com"), null);
});

test("dbTarget: URL form, individual variables, and the owner's own host", () => {
  const app = dbTarget("", { DATABASE_URL: NEON_POOLED });
  assert.equal(app.viaUrl, true); assert.equal(app.pooled, true); assert.equal(app.neon, true); assert.equal(app.user, "routewatch_app");
  noSecret(app);
  const own = dbTarget("MIGRATE_", { DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_DIRECT });
  assert.equal(own.pooled, false); assert.equal(own.user, "routewatch_owner");
  assert.equal(dbTarget("MIGRATE_", { DATABASE_URL: NEON_POOLED }).viaUrl, false, "the owner never borrows DATABASE_URL");
  const local = dbTarget("MIGRATE_", LOCAL);
  assert.deepEqual([local.host, local.port, local.user, local.database, local.pooled], ["localhost", 5432, "routewatch_owner", "routewatch", false]);
  const split = { ...LOCAL, DB_HOST: "ep-a-1-pooler.r.aws.neon.tech", MIGRATE_DB_HOST: "ep-a-1.r.aws.neon.tech", MIGRATE_DB_PORT: "5433" };
  assert.equal(dbTarget("", split).pooled, true);
  assert.deepEqual([dbTarget("MIGRATE_", split).host, dbTarget("MIGRATE_", split).port], ["ep-a-1.r.aws.neon.tech", 5433]);
  assert.equal(dbTarget("", { ...LOCAL, DB_PORT: "-1" }).port, 5432);
});

test("dbConfig: local development is unchanged", () => {
  const c = dbConfig("", LOCAL);
  assert.equal(c.ssl, false);
  assert.equal(c.host, "localhost"); assert.equal(c.user, "routewatch_app");
  assert.equal(c.statement_timeout, 10_000); assert.equal(c.idle_in_transaction_session_timeout, 15_000); assert.equal(c.application_name, "routewatch");
  assert.equal(dbConfig("MIGRATE_", LOCAL).user, "routewatch_owner");
  assert.throws(() => dbConfig("", { ...LOCAL, DB_PASSWORD: "" }), /set DB_PASSWORD/);
  assert.throws(() => dbConfig("", { ...LOCAL, DB_SSL: "maybe" }), /DB_SSL must be/);
});

test("dbConfig: a pooled connection sends no unsupported startup parameters; a direct one keeps them", () => {
  const pooled = dbConfig("", { DATABASE_URL: NEON_POOLED, DB_SSL: "verify-full" });
  assert.equal("statement_timeout" in pooled, false);
  assert.equal("idle_in_transaction_session_timeout" in pooled, false);
  assert.equal(pooled.application_name, "routewatch"); // PgBouncer tracks this one
  assert.deepEqual(pooled.ssl, { rejectUnauthorized: true }, "certificate verification is kept");
  const direct = dbConfig("MIGRATE_", { MIGRATE_DATABASE_URL: NEON_DIRECT, DB_SSL: "verify-full", DB_STATEMENT_TIMEOUT_MS: "20000" });
  assert.equal(direct.statement_timeout, 20_000); assert.equal(direct.idle_in_transaction_session_timeout, 15_000);
  assert.deepEqual(startupParams({ pooled: true, statementTimeoutMs: 1, idleInTxMs: 2 }), { application_name: "routewatch" });
  // the default TLS mode for a remote host is unchanged (require); an sslmode in the URL still takes precedence in node-postgres
  assert.deepEqual(dbConfig("", { DATABASE_URL: NEON_POOLED }).ssl, { rejectUnauthorized: false });
});

test("checkOwner: separate owner account, direct host only, no silent fallback in a deployment", () => {
  assert.equal(ownerPrefix(LOCAL), "MIGRATE_");
  assert.equal(checkOwner(LOCAL), "MIGRATE_");
  const single = { ...LOCAL, MIGRATE_DB_USER: "", MIGRATE_DB_PASSWORD: "" };
  assert.equal(checkOwner(single), "", "a single local account still works for development");
  assert.throws(() => checkOwner({ ...single, NODE_ENV: "production" }), /no owner account/);
  assert.throws(() => checkOwner({ DATABASE_URL: NEON_POOLED }), /no owner account/);
  assert.throws(() => checkOwner({ DATABASE_URL: NEON_DIRECT }), /no owner account/, "a Neon app connection also needs an owner");
  assert.throws(() => checkOwner({ ...single, DB_HOST: "pg-pooler.example.invalid" }), /no owner account/);
  assert.equal(checkOwner({ DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_DIRECT, NODE_ENV: "production" }), "MIGRATE_");
  assert.throws(() => checkOwner({ DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_POOLED.replace("routewatch_app", "routewatch_owner") }), /pooled host/);
  assert.throws(() => checkOwner({ ...LOCAL, MIGRATE_DB_HOST: "ep-a-1-pooler.r.aws.neon.tech" }), /pooled host/);
  for (const env of [{ DATABASE_URL: NEON_POOLED }, { DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_POOLED }])
    assert.throws(() => checkOwner(env), (e) => { assert.ok(!e.message.includes(PW)); return true; });
});

test("grantDecision: URL-based and individual-variable configurations", () => {
  const viaUrls = { DATABASE_URL: NEON_POOLED, MIGRATE_DATABASE_URL: NEON_DIRECT };
  assert.deepEqual(grantDecision(dbTarget("MIGRATE_", viaUrls), dbTarget("", viaUrls)), { grant: true, app: "routewatch_app" });
  assert.deepEqual(grantDecision(dbTarget("MIGRATE_", LOCAL), dbTarget("", LOCAL)), { grant: true, app: "routewatch_app" });
  const mixed = { ...LOCAL, DB_HOST: "ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech", MIGRATE_DB_USER: "", MIGRATE_DATABASE_URL: NEON_DIRECT };
  assert.deepEqual(grantDecision(dbTarget("MIGRATE_", mixed), dbTarget("", mixed)), { grant: true, app: "routewatch_app" });
});

test("grantDecision: skipped with a reason, or refused before migrating", () => {
  const single = { ...LOCAL, MIGRATE_DB_USER: "" };
  assert.match(grantDecision(dbTarget("", single), dbTarget("", single)).reason, /same account/);
  assert.match(grantDecision(dbTarget("MIGRATE_", { MIGRATE_DATABASE_URL: NEON_DIRECT }), dbTarget("", { DATABASE_URL: "postgres://ep-cool-rain-123456-pooler.us-east-2.aws.neon.tech/routewatch" })).reason, /application account's user name/);
  assert.match(grantDecision({ host: "localhost", database: "routewatch" }, dbTarget("", LOCAL)).reason, /owner account's user name/);
  assert.match(grantDecision(dbTarget("MIGRATE_", { MIGRATE_DATABASE_URL: NEON_DIRECT }), dbTarget("", { DATABASE_URL: NEON_POOLED.replace("/routewatch?", "/other?") })).error, /different databases/);
  assert.match(grantDecision(dbTarget("MIGRATE_", { MIGRATE_DATABASE_URL: NEON_DIRECT }), dbTarget("", { DATABASE_URL: NEON_POOLED.replace("ep-cool-rain-123456-pooler", "ep-other-999-pooler") })).error, /different Neon endpoints/);
});
