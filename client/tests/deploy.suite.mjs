// Deployment-readiness tests: proxy trust and login limits, and the demo simulator in production (off by default, on when enabled,
// recovering after a restart wipes its tokens file). Each case starts its OWN server process in production mode (ports 5096/5097)
// against the local test database; the shared smoke-test stack is only used for its accounts.
//
// This suite runs LAST: enabling the simulator gives the two demo devices new tokens, which invalidates the tokens file the
// other suites' simulator uses. At the end it repairs that file (restoreSimulatorTokens), and checks that the buses move again.
// Fixture: a temporary bus RWT-GPS with a real-GPS device, deleted afterwards. Token values are never printed.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { io as ioClient } from "socket.io-client";
import { api, check, section, sleep, SERVER_DIR } from "./harness.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const serverModule = (f) => import(pathToFileURL(path.join(SERVER_DIR, f)).href);
const P1 = 5096, P2 = 5097;
// Production servers need an https, non-local CLIENT_ORIGIN (runtime-config.js). These tests send no Origin header (like a
// device or the platform), so the value only has to be valid; .example never resolves.
const PROD_ORIGIN = "https://routewatch.example";

/** Starts `node index.js` in production mode with extra settings. Resolves when it answers, or when it exits. */
async function startApi(port, env, tmp) {
  const full = { ...process.env, NODE_ENV: "production", PORT: String(port), CLIENT_ORIGIN: PROD_ORIGIN, MAIL_TRANSPORT: "",
    GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", GOOGLE_REDIRECT_URI: "", ROUTE_CACHE_FILE: path.join(tmp, "route-cache.json"), ...env };
  for (const [k, v] of Object.entries(full)) if (v === undefined) delete full[k];
  const proc = spawn(process.execPath, ["index.js"], { cwd: SERVER_DIR, env: full, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", exitCode = null;
  proc.stdout.on("data", (d) => (out += d)); proc.stderr.on("data", (d) => (out += d));
  const exited = new Promise((r) => proc.on("exit", (c) => { exitCode = c; r(c); }));
  const t0 = Date.now();
  while (Date.now() - t0 < 45000 && exitCode === null) {
    try { if ((await fetch(`http://localhost:${port}/api/auth/options`)).ok) break; } catch { /* starting */ }
    await sleep(250);
  }
  return {
    log: () => out, exitCode: () => exitCode, exited,
    stop: async () => { if (exitCode === null) { proc.kill(); await Promise.race([exited, sleep(5000)]); } await sleep(300); },
  };
}
const login = (port, username, password, xff) => fetch(`http://localhost:${port}/api/login`, {
  method: "POST", headers: { "Content-Type": "application/json", ...(xff ? { "X-Forwarded-For": xff } : {}) }, body: JSON.stringify({ username, password }) }).then((r) => r.status);
const buses = async (port) => (await (await fetch(`http://localhost:${port}/api/tracking/buses`)).json());
/** Waits until a bus reports two different positions on this server. */
async function moves(port, busId, ms = 12000) {
  const t0 = Date.now(); let first = null;
  while (Date.now() - t0 < ms) {
    const b = (await buses(port)).find((x) => x.id === busId);
    if (b?.pos) { const k = b.pos.join(","); if (first === null) first = k; else if (k !== first) return { moved: true, source: b.source }; }
    await sleep(700);
  }
  return { moved: false };
}
const postLocation = (port, token) => fetch(`http://localhost:${port}/api/tracking/location`, {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ lat: 8.52, lng: 124.72, timestamp: Date.now() }) }).then((r) => r.status);
const readTokens = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

export async function deploySuite({ accounts, query }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "routewatch-deploy-"));
  const realCache = path.join(SERVER_DIR, "data", "route-cache.json");
  if (fs.existsSync(realCache)) fs.copyFileSync(realCache, path.join(tmp, "route-cache.json"));
  const { createOwnerPool } = await serverModule("db.js");
  const owner = createOwnerPool();
  const running = [];
  const start = async (...a) => { const s = await startApi(...a); running.push(s); return s; };
  const gpsToken = "rwd_" + crypto.randomBytes(32).toString("base64url");
  const secretsIn = (text, tokens) => tokens.some((t) => t && text.includes(t));
  try {
    // ---------------- Proxy trust and login limits ----------------
    section("deploy: proxy trust (TRUST_PROXY_HOPS) and login limits");
    const bad = await startApi(P2, { TRUST_PROXY_HOPS: "true" }, tmp);
    await Promise.race([bad.exited, sleep(15000)]);
    check("TRUST_PROXY_HOPS=true is refused: the server does not start", bad.exitCode() === 1 && /TRUST_PROXY_HOPS must be a whole number/.test(bad.log()), `exit ${bad.exitCode()}`);

    for (const [label, value, why] of [["missing", "", /CLIENT_ORIGIN is not set/], ["localhost", "http://localhost:5175", /CLIENT_ORIGIN must use https/],
      ["https localhost", "https://localhost:5175", /CLIENT_ORIGIN must not be localhost or a loopback address/]]) {
      const o = await startApi(P2, { CLIENT_ORIGIN: value }, tmp); // "" (not undefined) so server/.env cannot fill it in
      await Promise.race([o.exited, sleep(15000)]);
      const shown = value && o.log().includes(value);
      check(`CLIENT_ORIGIN ${label} is refused in production: the server does not start`, o.exitCode() === 1 && why.test(o.log()) && !shown && !/\[db\] connected/.test(o.log()),
        `exit ${o.exitCode()}, value shown in log: ${shown}`);
    }

    const p1 = await start(P1, { TRUST_PROXY_HOPS: "1", CLIENT_ORIGIN: "HTTPS://RouteWatch.example/" }, tmp);
    check("CLIENT_ORIGIN is normalized at startup to the browser form", p1.log().includes("[origin] browser requests accepted from https://routewatch.example (CLIENT_ORIGIN)"));
    check("TRUST_PROXY_HOPS=1: server starts and says so", /trusting 1 proxy hop/.test(p1.log()));
    // Render appends the real client address; a client can only add entries to the LEFT of it.
    const statuses = [];
    for (let i = 0; i < 20; i++) statuses.push(await login(P1, `rwt-nobody-${i}`, "wrong-password", `10.${i}.0.1, 203.0.113.50`));
    const blocked = await login(P1, "rwt-nobody-x", "wrong-password", "10.99.0.1, 203.0.113.50");
    check("forged X-Forwarded-For entries do not get around the per-address limit", statuses.every((s) => s === 401) && blocked === 429, `${statuses.filter((s) => s === 401).length} x 401, then ${blocked}`);
    check("another visitor is not locked out by that address (no global lockout)", (await login(P1, "rwt-nobody-y", "wrong-password", "203.0.113.51")) === 401);
    const lastIp = (await query("SELECT ip FROM audit_logs WHERE action = 'login_failed' ORDER BY id DESC LIMIT 1")).rows[0]?.ip;
    check("the audit log records the client address the proxy reported", lastIp === "203.0.113.51", lastIp);

    // Per-account cap: the same account from 20 different addresses.
    const victim = accounts.passenger2;
    for (let i = 1; i <= 20; i++) await login(P1, victim.username, "wrong-password", `198.51.100.${i}`);
    check("per-account limit: after 20 failures from 20 addresses, even the right password waits",
      (await login(P1, victim.username, victim.password, "198.51.100.200")) === 429);
    check("per-account limit does not affect other accounts", (await login(P1, accounts.passenger.username, accounts.passenger.password, "198.51.100.201")) === 200);
    await p1.stop();

    const p2 = await start(P2, {}, tmp);
    check("production without TRUST_PROXY_HOPS: warns at startup", /TRUST_PROXY_HOPS is not set/.test(p2.log()));
    await login(P2, "rwt-nobody-z", "wrong-password", "203.0.113.77");
    const ip0 = (await query("SELECT ip FROM audit_logs WHERE action = 'login_failed' ORDER BY id DESC LIMIT 1")).rows[0]?.ip ?? "";
    check("no proxy trusted: a client's X-Forwarded-For is ignored", ip0 !== "203.0.113.77" && /127\.0\.0\.1|::1/.test(ip0), ip0);
    await p2.stop();

    // ---------------- Simulator in production ----------------
    section("deploy: demo simulator in production");
    await owner.query("INSERT INTO buses (bus_id, name, status) VALUES ('RWT-GPS', 'Test GPS bus', 'active')");
    await owner.query("INSERT INTO tracking_devices (device_id, bus_id, source, active, token_hash) VALUES ('rwt-gps', 'RWT-GPS', 'gps', true, $1)", [sha(gpsToken)]);
    const hashes = async () => Object.fromEntries((await query("SELECT device_id, token_hash FROM tracking_devices WHERE device_id IN ('sim-01', 'sim-02', 'rwt-gps')")).rows.map((r) => [r.device_id, r.token_hash]));
    const simFile = path.join(tmp, "sim-tokens.json");
    const before = await hashes();

    const off = await start(P1, { SIM_TOKENS_FILE: simFile }, tmp);
    await sleep(5000);
    const offBuses = await buses(P1);
    check("production default: simulator is off", /\[simulator\] off: production default/.test(off.log()));
    check("production default: no tokens file written and no device token changed", !fs.existsSync(simFile) && JSON.stringify(await hashes()) === JSON.stringify(before));
    check("production default: simulated buses do not move", offBuses.filter((b) => ["RW-01", "RW-02"].includes(b.id)).every((b) => !b.pos));
    await off.stop();

    const on = await start(P1, { SIM_TOKENS_FILE: simFile, SIMULATOR_IN_PRODUCTION: "true" }, tmp);
    const t1 = readTokens(simFile) ?? [];
    const h1 = await hashes();
    check("SIMULATOR_IN_PRODUCTION=true: simulator is on", /\[simulator\] on: production, enabled by SIMULATOR_IN_PRODUCTION=true/.test(on.log()));
    check("missing tokens file: both simulated devices get new tokens", /tokens: 0 kept, 2 new/.test(on.log()) && t1.length === 2);
    check("the new tokens match the database (only hashes stored)", t1.every((t) => h1[t.deviceId] === sha(t.token)) && h1["sim-01"] !== before["sim-01"] && h1["sim-02"] !== before["sim-02"]);
    check("the real GPS device's token is untouched", h1["rwt-gps"] === before["rwt-gps"]);
    const m1 = await moves(P1, "RW-01");
    check("simulated buses move, labelled as simulation", m1.moved && m1.source === "simulation");
    check("a real GPS device still reports (200) and its bus shows as GPS", (await postLocation(P1, gpsToken)) === 200
      && (await buses(P1)).some((b) => b.id === "RWT-GPS" && b.source === "gps" && b.pos));
    // Socket.IO broadcast from the production server
    const seen = await new Promise((resolve) => {
      const positions = new Set(); const s = ioClient(`http://localhost:${P1}`, { transports: ["websocket"], reconnection: false });
      const done = () => { s.close(); resolve(positions.size); };
      s.on("buses", (list) => { const b = list.find((x) => x.id === "RW-01"); if (b?.pos) positions.add(b.pos.join(",")); if (positions.size >= 2) done(); });
      setTimeout(done, 9000);
    });
    check("Socket.IO broadcasts the moving simulated buses", seen >= 2, `${seen} distinct positions`);
    check("no token value appears in the server log", !secretsIn(on.log(), [...t1.map((t) => t.token), gpsToken]) && !on.log().includes("rwd_"));
    await on.stop();

    // A restart that wipes the disk (as on Render's free plan).
    fs.rmSync(simFile, { force: true });
    const again = await start(P1, { SIM_TOKENS_FILE: simFile, SIMULATOR_IN_PRODUCTION: "true" }, tmp);
    const t2 = readTokens(simFile) ?? [];
    check("restart after the tokens file was wiped: new tokens issued", /tokens: 0 kept, 2 new/.test(again.log()) && t2.length === 2 && t2.every((t) => !t1.some((o) => o.token === t.token)));
    check("the previous (lost) tokens no longer work", (await postLocation(P1, t1[0]?.token ?? "x".repeat(30))) === 401);
    check("after the wipe the simulated buses move again", (await moves(P1, "RW-02")).moved);
    await again.stop();

    const keep = await start(P1, { SIM_TOKENS_FILE: simFile, SIMULATOR_IN_PRODUCTION: "true" }, tmp);
    const t3 = readTokens(simFile) ?? [];
    check("restart with the file intact: tokens are kept (nothing rotated)", !/tokens:/.test(keep.log()) && JSON.stringify(t3) === JSON.stringify(t2));
    check("...and the buses move", (await moves(P1, "RW-01")).moved);
    await keep.stop();

    fs.writeFileSync(simFile, JSON.stringify(t1)); // a stale file (for example copied from another machine or an older database)
    const stale = await start(P1, { SIM_TOKENS_FILE: simFile, SIMULATOR_IN_PRODUCTION: "true" }, tmp);
    check("stale tokens file: detected and replaced", /tokens: 0 kept, 2 new/.test(stale.log()) && (await moves(P1, "RW-01")).moved);
    check("no token value appears in any server log", ![again, keep, stale].some((s) => secretsIn(s.log(), [...t1, ...t2, ...(readTokens(simFile) ?? [])].map((t) => t.token)) || s.log().includes("rwd_")));
    await stale.stop();
  } finally {
    for (const s of running) await s.stop().catch(() => {});
    await owner.query("DELETE FROM tracking_devices WHERE device_id = 'rwt-gps'").catch(() => {});
    await owner.query("DELETE FROM buses WHERE bus_id = 'RWT-GPS'").catch(() => {});
    await owner.end();
    // Give the shared stack's simulator working tokens again (its file was invalidated above) and check that it recovers.
    const { restoreSimulatorTokens } = await serverModule("devices.js");
    const r = await restoreSimulatorTokens();
    // While its tokens were stale the shared simulator kept posting and tripped the per-IP device-login limiter
    // (20 failures a minute, tracking.js), so allow that window to expire before expecting fresh reports.
    let recovered = false;
    for (let i = 0; i < 90 && !recovered; i++) {
      await sleep(1000);
      const b = (await api("GET", "/api/tracking/buses")).data.find((x) => x.id === "RW-01");
      recovered = !!b && b.status === "current" && b.ageSeconds !== null && b.ageSeconds <= 3;
    }
    check("afterwards: the shared simulator's tokens are repaired and its buses report again", recovered, `${r.issued} token(s) re-issued`);
    check("temporary GPS bus removed", (await query("SELECT count(*)::int n FROM buses WHERE bus_id = 'RWT-GPS'")).rows[0].n === 0);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
