// seed-user.js on Neon (`npm run seed-user:neon`): the extra safeguards. Fake hosts only (*.fake.neon.tech); the child
// processes get a preloaded stub that replaces pg's connect(), so no connection is ever opened, and they are started with
// --env-file, so server/.env is never loaded. Nothing here can create an account.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { wantsNeon, neonPreflight, schemaProblem, confirmed } from "../seed-user.js";
import { latestVersion } from "../migrate.js";

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NEON_POOLED = "postgres://app:secret-pw@ep-cool-1-pooler.fake.neon.tech/neondb?sslmode=verify-full";
const NEON_DIRECT = "postgres://owner:secret-pw@ep-cool-1.fake.neon.tech/neondb?sslmode=verify-full";
const NEON_FILE_LINES = ["ROUTEWATCH_TARGET=neon", `DATABASE_URL=${NEON_POOLED}`, `MIGRATE_DATABASE_URL=${NEON_DIRECT}`, "DB_SSL=verify-full"];
const MAINT = { mode: "neon-maintenance", targets: [], warnings: [] };
const TTY = { stdinTTY: true, stdoutTTY: true };
const NEVER_PRINTED = ["secret-pw", "fake.neon.tech", "ep-cool-1", "typed-password-123"];

test("wantsNeon: an --env-file or ROUTEWATCH_TARGET=neon turns on the Neon rules; plain local use does not", () => {
  assert.equal(wantsNeon({}, []), false);
  assert.equal(wantsNeon({ ROUTEWATCH_TARGET: "local" }, []), false);
  assert.equal(wantsNeon({ ROUTEWATCH_TARGET: " Neon " }, []), true);
  assert.equal(wantsNeon({}, ["--env-file=.env.neon"]), true);
  assert.equal(wantsNeon({}, ["--env-file", "other"]), true); // any env file: the guard then decides (and refuses a wrong one)
});

test("neonPreflight: only Neon maintenance mode, no NEW_USER_PASSWORD, interactive terminal only", () => {
  assert.equal(neonPreflight({ access: MAINT, env: {}, ...TTY }), null);
  for (const mode of ["local", "render"])
    assert.match(neonPreflight({ access: { ...MAINT, mode }, env: {}, ...TTY }), /only as `npm run seed-user:neon`/);
  for (const v of ["typed-password-123", ""]) {
    const msg = neonPreflight({ access: MAINT, env: { NEW_USER_PASSWORD: v }, ...TTY });
    assert.match(msg, /NEW_USER_PASSWORD .* refused on Neon/);
    assert.ok(!msg.includes("typed-password-123"));
  }
  assert.match(neonPreflight({ access: MAINT, env: {}, stdinTTY: false, stdoutTTY: true }), /interactive terminal/);
  assert.match(neonPreflight({ access: MAINT, env: {}, stdinTTY: true, stdoutTTY: false }), /interactive terminal/);
});

test("schemaProblem: refuses any schema other than the latest migration", () => {
  assert.equal(latestVersion(), 4);
  assert.equal(schemaProblem(latestVersion(), latestVersion()), null);
  for (const v of [0, 3, 5]) assert.match(schemaProblem(v, 4), new RegExp(`schema version ${v}, but this server needs 4\\. Nothing was changed`));
});

test("confirmed: the username typed again must match (case and spaces as createUser normalises them)", () => {
  assert.equal(confirmed("admin1", "admin1"), true);
  assert.equal(confirmed("  Admin1 ", "admin1"), true);
  for (const typed of ["", "admin", "admin12", "dispatcher1", undefined, null, "y", "yes"]) assert.equal(confirmed(typed, "admin1"), false, String(typed));
});

/** Runs `node --import=<stub> [--env-file=<file>] seed-user.js ...args` with stdin piped (not a terminal). */
function runSeedUser({ fileName = ".env.neon", lines = NEON_FILE_LINES, args = ["admin1", "admin"], extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-seed-neon-"));
  try {
    const stub = path.join(dir, "pg-stub.mjs");
    fs.writeFileSync(stub, `import { createRequire } from "node:module";\nconst pg = createRequire(${JSON.stringify(path.join(SERVER, "package.json"))})("pg");\npg.Pool.prototype.connect = async function () { process.stderr.write("STUB-CONNECT\\n"); throw new Error("stub: no connection"); };\n`);
    const envFile = path.join(dir, fileName);
    fs.writeFileSync(envFile, lines.join("\n") + "\n");
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "", ...extraEnv };
    const r = spawnSync(process.execPath, [`--import=${pathToFileURL(stub).href}`, `--env-file=${envFile}`, "seed-user.js", ...args],
      { cwd: SERVER, env, encoding: "utf8", input: "admin1\ntyped-password-123\ntyped-password-123\n", timeout: 30_000 });
    const out = `${r.stdout}${r.stderr}`;
    for (const s of NEVER_PRINTED) assert.ok(!out.includes(s), `output must not contain ${s}`);
    assert.ok(!out.includes("STUB-CONNECT"), "a refused run must not try to connect");
    assert.ok(!/Created .* account/.test(out));
    return { status: r.status, out };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("seed-user:neon refuses piped (non-terminal) input before connecting", () => {
  const r = runSeedUser();
  assert.equal(r.status, 1);
  assert.match(r.out, /interactive terminal/);
});

test("seed-user:neon refuses NEW_USER_PASSWORD (from .env.neon or the shell) before connecting", () => {
  assert.match(runSeedUser({ lines: [...NEON_FILE_LINES, "NEW_USER_PASSWORD=typed-password-123"] }).out, /NEW_USER_PASSWORD .* refused on Neon/);
  const r = runSeedUser({ extraEnv: { NEW_USER_PASSWORD: "typed-password-123" } });
  assert.equal(r.status, 1);
  assert.match(r.out, /NEW_USER_PASSWORD .* refused on Neon/);
});

test("seed-user with Neon settings is refused by db-guard.js unless it is exactly seed-user:neon", () => {
  // a different file name
  assert.match(runSeedUser({ fileName: ".env.other" }).out, /exactly one file, \.env\.neon/);
  // no ROUTEWATCH_TARGET=neon: the local rule, which refuses Neon
  assert.match(runSeedUser({ lines: NEON_FILE_LINES.slice(1) }).out, /uses local PostgreSQL only/);
  // a direct (not pooled) application string, or an owner string on another endpoint
  assert.match(runSeedUser({ lines: ["ROUTEWATCH_TARGET=neon", `DATABASE_URL=${NEON_DIRECT}`, `MIGRATE_DATABASE_URL=${NEON_DIRECT}`] }).out, /POOLED/);
  assert.match(runSeedUser({ lines: ["ROUTEWATCH_TARGET=neon", `DATABASE_URL=${NEON_POOLED}`, "MIGRATE_DATABASE_URL=postgres://o:secret-pw@ep-other-2.fake.neon.tech/neondb"] }).out, /different Neon endpoints/);
  // a local database under the Neon file: refused (Neon maintenance needs the pooled Neon string)
  assert.match(runSeedUser({ lines: ["ROUTEWATCH_TARGET=neon", "DATABASE_URL=postgres://a:secret-pw@localhost/routewatch"] }).out, /POOLED.*local PostgreSQL/);
});

test("seed-user:neon without arguments prints the Neon usage line and does nothing", () => {
  const r = runSeedUser({ args: [] });
  assert.equal(r.status, 1);
  assert.match(r.out, /Usage: npm run seed-user:neon -- <username> <admin\|dispatcher\|conductor\|passenger>/);
  assert.match(runSeedUser({ args: ["admin1", "superuser"] }).out, /Usage: npm run seed-user:neon/);
});

test("seed-user:neon rejects an invalid username first: before the guard output, the schema check and every prompt", () => {
  for (const bad of ["ab", "bad name", "bad/name", "x".repeat(33), "user@example.invalid", " "]) {
    const r = runSeedUser({ args: [bad, "admin"] });
    assert.equal(r.status, 1, bad);
    assert.match(r.out, /Error: Username must be 3-32 characters: letters, numbers, \. _ -/, bad);
    for (const later of ["Target:", "interactive terminal", "Type the username again", "Password:", "schema version"]) assert.ok(!r.out.includes(later), `${bad}: ${later}`);
  }
  // a valid name (any case) passes this step and stops at the next one (piped input is not a terminal)
  assert.match(runSeedUser({ args: ["Admin1", "admin"] }).out, /interactive terminal/);
});
