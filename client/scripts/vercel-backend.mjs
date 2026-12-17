// The backend address in vercel.json. Vercel forwards /api and /socket.io to the Express server (Render), so the browser only ever
// talks to its own site: the session cookie stays first-party and the frontend code keeps its relative URLs.
// vercel.json cannot read environment variables, so the address is written into the file:
//
//   npm run backend:set -- https://<your-service>.onrender.com     sets it in all three rewrite rules
//   npm run build                                                   checks it first (prebuild); on Vercel an unset address stops the build
//
// Until it is set, the rules point at "routewatch-backend.invalid": a reserved name that can never resolve (RFC 2606), so an
// unconfigured deployment fails safely instead of sending visitors' requests to someone else's server.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const UNSET_HOST = "routewatch-backend.invalid";
export const RULES = [ // source -> path on the backend; exactly these rules, in this order
  ["/api/:path*", "/api/:path*"],
  ["/socket.io/", "/socket.io/"],          // Socket.IO asks for "/socket.io/?EIO=4..." (with the slash), so it gets its own exact rule
  ["/socket.io/:path*", "/socket.io/:path*"],
];
export const CONFIG_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "vercel.json");

/** A backend origin: https, a real host name, nothing after it. Returns "https://host" or throws with a reason. */
export function parseBackendUrl(input) {
  let u;
  try { u = new URL(String(input ?? "").trim()); } catch { throw new Error("Not a valid URL. Example: https://routewatch-api.onrender.com"); }
  if (u.protocol !== "https:") throw new Error("The backend URL must start with https://");
  if (u.username || u.password) throw new Error("The backend URL must not contain a user name or password.");
  if ((u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) throw new Error("Give only the address, without a path: https://<name>.onrender.com");
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".invalid") || host === "localhost" || host.endsWith(".localhost")) throw new Error(`"${host}" cannot be the deployed backend.`);
  return `https://${u.host.toLowerCase()}`;
}

/** Checks the rewrite rules. Returns { origin, unset } or throws when the file is not in the expected shape. */
export function inspectConfig(cfg) {
  const rw = cfg?.rewrites;
  if (!Array.isArray(rw) || rw.length !== RULES.length) throw new Error(`vercel.json must have exactly ${RULES.length} rewrites (/api and /socket.io).`);
  let origin = null;
  RULES.forEach(([source, suffix], i) => {
    const r = rw[i];
    if (r?.source !== source) throw new Error(`vercel.json rewrite ${i + 1} must have source "${source}".`);
    if (typeof r.destination !== "string" || !r.destination.endsWith(suffix)) throw new Error(`vercel.json rewrite for "${source}" must end with "${suffix}".`);
    const o = r.destination.slice(0, -suffix.length);
    if (origin !== null && o !== origin) throw new Error("All vercel.json rewrites must point at the same backend.");
    origin = o;
  });
  if (origin === `https://${UNSET_HOST}`) return { origin, unset: true };
  return { origin: parseBackendUrl(origin), unset: false };
}

/** The same configuration with every rule pointing at `origin`. */
export function withBackend(cfg, origin) {
  return { ...cfg, rewrites: RULES.map(([source, suffix]) => ({ source, destination: origin + suffix })) };
}

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** The command line: "set <url>" or "check". Returns the exit code. `file` is only changed by tests. */
export function main([cmd, arg], file = CONFIG_FILE) {
  if (cmd === "set") {
    const origin = parseBackendUrl(arg);
    const cfg = read(file);
    inspectConfig(cfg); // refuse to rewrite a file that is not in the expected shape
    fs.writeFileSync(file, JSON.stringify(withBackend(cfg, origin), null, 2) + "\n");
    console.log(`vercel.json: /api and /socket.io now go to ${origin}. Commit vercel.json and redeploy the frontend.`);
    return 0;
  }
  if (cmd === "check") {
    const { origin, unset } = inspectConfig(read(file));
    if (!unset) { console.log(`vercel.json: backend ${origin}`); return 0; }
    if (process.env.VERCEL === "1") {
      console.error("vercel.json: the backend address is not set, so this deployment could not reach the API.\nRun: npm run backend:set -- https://<your-service>.onrender.com, commit vercel.json, then redeploy.");
      return 1;
    }
    console.log("vercel.json: backend address not set yet (fine for a local build; required before deploying to Vercel).");
    return 0;
  }
  console.error("Usage: node scripts/vercel-backend.mjs set <https://backend> | check");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) { console.error(`vercel.json: ${e.message}`); process.exitCode = 1; }
}
