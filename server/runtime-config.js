// Deployment settings that change security-relevant behaviour. Pure functions (no I/O), so they can be tested on their own.
//
//   TRUST_PROXY_HOPS         How many reverse proxies in front of this server add an entry to X-Forwarded-For.
//                            Express then takes the client address from that many entries counted from the RIGHT,
//                            so values that a client writes further to the left are never used. Default 0: trust no proxy.
//   SIMULATOR_IN_PRODUCTION  "true" runs the demo GPS simulator when NODE_ENV=production. Off unless exactly "true".
//   AUTO_SIMULATOR           "off" never runs the simulator (any environment).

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
