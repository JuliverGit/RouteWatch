// Creates an account. Usage:  npm run seed-user -- <username> <admin|dispatcher|conductor|passenger>
// The password is typed at a hidden prompt, so it is never in the code or in shell history.
// (For automated tests only, NEW_USER_PASSWORD can supply it instead.)
//
// Neon:  npm run seed-user:neon -- <username> <role>   (node --env-file=.env.neon seed-user.js; see README-DATABASE.md §15)
// db-guard.js accepts Neon only with ROUTEWATCH_TARGET=neon from .env.neon and the pooled/direct pair. On Neon this script
// also: refuses NEW_USER_PASSWORD and a non-interactive terminal, checks the schema version, shows the target (never a
// host name) and asks for the username again before it creates anything. createUser() only INSERTs: an existing account
// is never changed ("That username already exists").
import "./env.js";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createUser, ROLES, USERNAME_RE } from "./users.js";
import { close, databaseAccess, ping } from "./db.js";
import { describeAccess, envFilesFrom } from "./db-guard.js";
import { latestVersion } from "./migrate.js";

function ask(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    let muted = false;
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (s) => (muted && hidden ? (s.includes("\n") || s.includes("\r") ? write("\n") : undefined) : write(s));
    rl.question(question, (answer) => { rl.close(); resolve(answer); });
    muted = true;
  });
}

/** Did the caller ask for Neon (an --env-file or ROUTEWATCH_TARGET=neon)? Then the Neon rules below apply. */
export const wantsNeon = (env, execArgv) => envFilesFrom(execArgv).length > 0 || String(env.ROUTEWATCH_TARGET ?? "").trim().toLowerCase() === "neon";

/** The Neon checks that need no connection. Returns an error message, or null. `access` is databaseAccess() (which throws itself when the target is not allowed). */
export function neonPreflight({ access, env, stdinTTY, stdoutTTY }) {
  if (access.mode !== "neon-maintenance") return "this command reaches Neon only as `npm run seed-user:neon` (server/.env.neon). Nothing was changed.";
  if (env.NEW_USER_PASSWORD !== undefined) return "NEW_USER_PASSWORD is for local automated tests only and is refused on Neon: remove it and type the password at the prompt. Nothing was changed.";
  if (!stdinTTY || !stdoutTTY) return "on Neon the password must be typed in an interactive terminal (PowerShell or the VS Code terminal); input cannot be piped. Nothing was changed.";
  return null;
}

/** The schema check before anything is written. Returns an error message, or null. */
export const schemaProblem = (schema, latest) =>
  schema === latest ? null : `the database is at schema version ${schema}, but this server needs ${latest}. Nothing was changed.`;

/** The username typed again must match (same normalisation as createUser). */
export const confirmed = (typed, username) => String(typed ?? "").trim().toLowerCase() === String(username).trim().toLowerCase();

async function main() {
  const [username, role] = process.argv.slice(2);
  if (!username || !ROLES.includes(role)) {
    console.error(`Usage: npm run seed-user${wantsNeon(process.env, process.execArgv) ? ":neon" : ""} -- <username> <${ROLES.join("|")}>`);
    process.exit(1);
  }
  if (!USERNAME_RE.test(username.trim().toLowerCase())) { // same rule as createUser, checked before any connection or prompt
    console.error("Error: Username must be 3-32 characters: letters, numbers, . _ -");
    process.exit(1);
  }
  try {
    let password;
    if (wantsNeon(process.env, process.execArgv)) {
      const access = databaseAccess(); // throws (before connecting) unless db-guard.js allows this command on Neon
      const problem = neonPreflight({ access, env: process.env, stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY });
      if (problem) throw new Error(problem);
      console.log(`Target: ${describeAccess(access)}`);
      const schemaError = schemaProblem((await ping()).schema, latestVersion()); // read-only
      if (schemaError) throw new Error(schemaError);
      const name = username.trim().toLowerCase();
      console.log(`About to create the ${role} account "${name}" on Neon. Existing accounts are never changed.`);
      if (!confirmed(await ask(`Type the username again to confirm: `, false), name)) throw new Error("Confirmation did not match. Nothing was changed.");
    } else password = process.env.NEW_USER_PASSWORD;
    if (!password) {
      password = await ask("Password: ", true);
      if (password !== (await ask("Confirm password: ", true))) throw new Error("Passwords do not match");
    }
    const user = await createUser(username, password, role);
    console.log(`Created ${user.role} account "${user.username}".`);
  } catch (e) {
    console.error(`Error: ${e.message}`);
    process.exitCode = 1;
  } finally { await close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) await main();
