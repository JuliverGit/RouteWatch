// Deployment settings that change security-relevant behaviour. Pure functions (no I/O), so they can be tested on their own.
//
//   TRUST_PROXY_HOPS         How many reverse proxies in front of this server add an entry to X-Forwarded-For.
//                            Express then takes the client address from that many entries counted from the RIGHT,
//                            so values that a client writes further to the left are never used. Default 0: trust no proxy.
//   SIMULATOR_IN_PRODUCTION  "true" runs the demo GPS simulator when NODE_ENV=production. Off unless exactly "true".
//   AUTO_SIMULATOR           "off" never runs the simulator (any environment).
//   CLIENT_ORIGIN            The exact address of the web app (CORS, CSRF and Socket.IO accept browser requests only from it).
//                            Production: required, https only, not local, normalized (see clientOriginSetting).

export const MAX_PROXY_HOPS = 3;

/**
 * The Express "trust proxy" value for TRUST_PROXY_HOPS. Only a small whole number is accepted: "true", a list of addresses or a
 * subnet would make Express believe whatever a client puts in X-Forwarded-For. A wrong value stops the server instead of guessing.
 */
export function trustProxySetting(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
  const v = String(raw).trim();
  if (!/^\d+$/.test(v) || Number(v) > MAX_PROXY_HOPS)
    throw new Error(`TRUST_PROXY_HOPS must be a whole number from 0 to ${MAX_PROXY_HOPS} (the number of proxies in front of the server).`);
  return Number(v);
}

/** Whether the server starts the demo GPS simulator, and why (for the startup log). */
export function simulatorMode(env) {
  if (env.AUTO_SIMULATOR === "off") return { enabled: false, reason: "AUTO_SIMULATOR=off" };
  if (env.NODE_ENV !== "production") return { enabled: true, reason: "development" };
  const v = env.SIMULATOR_IN_PRODUCTION;
  if (v === "true") return { enabled: true, reason: "production, enabled by SIMULATOR_IN_PRODUCTION=true" };
  if (v === undefined || v === "" || v === "false") return { enabled: false, reason: "production default (set SIMULATOR_IN_PRODUCTION=true to run it)" };
  return { enabled: false, reason: 'SIMULATOR_IN_PRODUCTION must be exactly "true" or "false"; the simulator stays off' };
}

export const DEV_CLIENT_ORIGIN = "http://localhost:5173";

/** Loopback, unspecified and "localhost" names, as WHATWG URL reports them (IPv4 shorthand such as 127.1 is already expanded). */
function isLocalHostname(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(h) || h === "0.0.0.0") return true;
  if (h === "::1" || h === "::") return true;
  const mapped = /^::ffff:(?:([0-9a-f]{1,4}):[0-9a-f]{1,4}|(\d+\.\d+\.\d+\.\d+))$/.exec(h); // IPv4-mapped IPv6
  if (mapped) return mapped[2] ? isLocalHostname(mapped[2]) : (parseInt(mapped[1], 16) >> 8 === 127 || parseInt(mapped[1], 16) === 0);
  return false;
}

/**
 * The browser origin the server accepts (CORS, CSRF Origin check, Socket.IO handshake): { origin } or { error }.
 * Outside production: exactly the previous behaviour, CLIENT_ORIGIN as given or http://localhost:5173 (DEV_CLIENT_ORIGIN), no checks.
 * In production CLIENT_ORIGIN must be set to an https origin that is not local, without credentials, path (a single trailing
 * "/" is allowed), query or fragment. It is returned as URL.origin (lowercase host, no trailing slash, no default port): the
 * exact form a browser sends in its Origin header, so every exact comparison matches. Error messages never repeat the value.
 */
export function clientOriginSetting(env) {
  if (env.NODE_ENV !== "production") return { origin: env.CLIENT_ORIGIN || DEV_CLIENT_ORIGIN };
  const fail = (why) => ({ error: `CLIENT_ORIGIN ${why} In production it must be the exact https address of the web app, for example https://your-app.vercel.app (value not shown).` });
  const raw = String(env.CLIENT_ORIGIN ?? "").trim();
  if (!raw) return fail("is not set.");
  if (raw === "*" || raw.toLowerCase() === "null") return fail("cannot be a wildcard or null.");
  if (/[\s,\\@?#]/.test(raw)) return fail("must be a single address without spaces, commas, backslashes, credentials, query or fragment.");
  let u;
  try { u = new URL(raw); } catch { return fail("is not a valid absolute URL."); }
  if (u.protocol !== "https:") return fail("must use https.");
  if (u.username || u.password) return fail("must not contain credentials.");
  if (u.pathname !== "/" || u.search || u.hash) return fail("must not contain a path, query or fragment.");
  if (!u.hostname || isLocalHostname(u.hostname)) return fail("must not be localhost or a loopback address.");
  return { origin: u.origin };
}
