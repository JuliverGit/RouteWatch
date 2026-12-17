// Unit tests for the deployment settings: proxy trust, simulator switch and simulator token recovery.
// No database and no network beyond 127.0.0.1. Run: npm test (in the server folder).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";
import { trustProxySetting, simulatorMode, MAX_PROXY_HOPS, clientOriginSetting, DEV_CLIENT_ORIGIN } from "../runtime-config.js";
import cors from "cors";
import { planSimTokens } from "../devices.js";

test("TRUST_PROXY_HOPS: unset or empty means no proxy is trusted", () => {
  for (const v of [undefined, null, "", "  "]) assert.equal(trustProxySetting(v), 0);
});

test("TRUST_PROXY_HOPS: small whole numbers are accepted", () => {
  for (let n = 0; n <= MAX_PROXY_HOPS; n++) assert.equal(trustProxySetting(String(n)), n);
  assert.equal(trustProxySetting(" 2 "), 2);
});

test("TRUST_PROXY_HOPS: values that would trust client-supplied headers are refused", () => {
  for (const v of ["true", "false", "yes", "-1", "1.5", "4", "99", "loopback", "10.0.0.0/8", "1,2", "0x1"])
    assert.throws(() => trustProxySetting(v), /TRUST_PROXY_HOPS/, `"${v}" must be refused`);
});

test("simulator: on in development, off with AUTO_SIMULATOR=off", () => {
  assert.equal(simulatorMode({}).enabled, true);
  assert.equal(simulatorMode({ NODE_ENV: "development" }).enabled, true);
  assert.equal(simulatorMode({ AUTO_SIMULATOR: "off" }).enabled, false);
});

test("simulator: off by default in production", () => {
  assert.equal(simulatorMode({ NODE_ENV: "production" }).enabled, false);
  assert.equal(simulatorMode({ NODE_ENV: "production", SIMULATOR_IN_PRODUCTION: "false" }).enabled, false);
});

test("simulator: production needs exactly SIMULATOR_IN_PRODUCTION=true", () => {
  assert.equal(simulatorMode({ NODE_ENV: "production", SIMULATOR_IN_PRODUCTION: "true" }).enabled, true);
  for (const v of ["1", "yes", "TRUE", "on", " true"]) assert.equal(simulatorMode({ NODE_ENV: "production", SIMULATOR_IN_PRODUCTION: v }).enabled, false, `"${v}"`);
});

test("simulator: AUTO_SIMULATOR=off wins even when production enables it", () => {
  assert.equal(simulatorMode({ NODE_ENV: "production", SIMULATOR_IN_PRODUCTION: "true", AUTO_SIMULATOR: "off" }).enabled, false);
});

// ---- Express req.ip with the configured trust: the address a forwarded request is attributed to ----
async function ipSeen(hops, xff) {
  const app = express();
  app.set("trust proxy", trustProxySetting(hops) || false);
  app.get("/", (req, res) => res.json({ ip: req.ip }));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  try {
    const body = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: server.address().port, path: "/", headers: xff ? { "X-Forwarded-For": xff } : {} }, (res) => {
        let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve(JSON.parse(d)));
      }).on("error", reject);
    });
    return body.ip.replace(/^::ffff:/, "");
  } finally { server.close(); }
}

test("no proxy trusted: X-Forwarded-For is ignored entirely", async () => {
  assert.equal(await ipSeen("", "203.0.113.9"), "127.0.0.1");
  assert.equal(await ipSeen("0", "203.0.113.9"), "127.0.0.1");
});

test("1 hop (Render alone): the address Render appended is used; a forged left part is ignored", async () => {
  // Render appends the connecting client's address to whatever the client sent.
  assert.equal(await ipSeen("1", "198.51.100.1, 203.0.113.9"), "203.0.113.9");
  assert.equal(await ipSeen("1", "10.0.0.1, 10.0.0.2, 203.0.113.9"), "203.0.113.9");
});

test("2 hops (Vercel then Render): the visitor address Vercel wrote is used, not Vercel's own address", async () => {
  // Vercel overwrites X-Forwarded-For with the visitor (203.0.113.9); Render appends Vercel's address (192.0.2.5).
  assert.equal(await ipSeen("2", "203.0.113.9, 192.0.2.5"), "203.0.113.9");
  // A forged entry further left (only possible when going around Vercel) is still ignored.
  assert.equal(await ipSeen("2", "10.9.9.9, 203.0.113.9, 192.0.2.5"), "203.0.113.9");
});

// ---- Simulator token recovery (planning only; the database part is covered by the smoke suite "deploy") ----
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

test("tokens: a saved token is kept only when it matches the database", () => {
  const plan = planSimTokens(
    [{ deviceId: "sim-a", tokenHash: sha("tok-a") }, { deviceId: "sim-b", tokenHash: sha("tok-b-new") }],
    [{ deviceId: "sim-a", start: "cdo", token: "tok-a" }, { deviceId: "sim-b", start: "villanueva", token: "tok-b-old" }]);
  assert.deepEqual(plan.keep, [{ deviceId: "sim-a", start: "cdo", token: "tok-a" }]);
  assert.deepEqual(plan.issue, [{ deviceId: "sim-b", start: "villanueva" }]); // stale token (e.g. a file from another database): replaced
});

test("tokens: a wiped or unreadable file gives every simulated device a new token", () => {
  const devices = [{ deviceId: "sim-a", tokenHash: sha("x") }, { deviceId: "sim-b", tokenHash: sha("y") }];
  for (const saved of [[], null, undefined, "garbage", [null, 5, { token: "x" }]]) {
    const plan = planSimTokens(devices, saved);
    assert.equal(plan.keep.length, 0);
    assert.deepEqual(plan.issue.map((d) => d.deviceId), ["sim-a", "sim-b"]);
  }
});

test("tokens: entries for devices that are no longer active are dropped", () => {
  const plan = planSimTokens([{ deviceId: "sim-a", tokenHash: sha("a") }], [{ deviceId: "sim-a", token: "a" }, { deviceId: "sim-gone", token: "g" }]);
  assert.equal(plan.keep.length, 1);
  assert.equal(plan.dropped, 1);
});

test("tokens: nothing to do when there are no simulated devices", () => {
  assert.deepEqual(planSimTokens([], []), { keep: [], issue: [], dropped: 0 });
});

// ---- CLIENT_ORIGIN (runtime-config.js clientOriginSetting) ----
const prod = (v) => clientOriginSetting({ NODE_ENV: "production", ...(v === undefined ? {} : { CLIENT_ORIGIN: v }) });
const rejects = (v, why) => {
  const r = prod(v);
  assert.equal(r.origin, undefined, `${JSON.stringify(v)} must be refused`);
  assert.match(r.error, why, JSON.stringify(v));
  const ownText = r.error.replace("https://your-app.vercel.app", ""); // the message's fixed example is not the supplied value
  const isRuleWord = ["null", "*"].includes(String(v).trim()); // the message names these rules ("wildcard or null")
  if (typeof v === "string" && v.trim().length > 3 && !isRuleWord) assert.ok(!ownText.includes(v.trim()), "the supplied value is never repeated");
};

test("CLIENT_ORIGIN, production: missing or empty is refused", () => {
  for (const v of [undefined, "", "   "]) rejects(v, /is not set/);
});

test("CLIENT_ORIGIN, production: wildcard, null and malformed values are refused", () => {
  rejects("*", /wildcard or null/); rejects("null", /wildcard or null/); rejects("NULL", /wildcard or null/);
  for (const v of ["not a url", "https://a.example.com,https://b.example.com", "https://a.example.com https://b.example.com", "https:\\\\app.example.com"]) rejects(v, /single address/);
  for (const v of ["app.example.com", "//app.example.com", "https//app.example.com", "https://"]) rejects(v, /valid absolute URL|https/);
});

test("CLIENT_ORIGIN, production: https only", () => {
  rejects("http://app.example.com", /must use https/);
  for (const v of ["ftp://app.example.com", "wss://app.example.com", "file:///etc/passwd", "javascript:alert(1)"]) rejects(v, /https|valid absolute/);
  assert.deepEqual(prod("https://app.example.com"), { origin: "https://app.example.com" });
});

test("CLIENT_ORIGIN, production: localhost and loopback addresses are refused", () => {
  for (const v of ["https://localhost", "https://localhost:5173", "https://LOCALHOST.", "https://app.localhost", "https://127.0.0.1", "https://127.1.2.3:8443",
    "https://127.1", "https://2130706433", "https://0.0.0.0", "https://[::1]", "https://[0:0:0:0:0:0:0:1]", "https://[::]", "https://[::ffff:127.0.0.1]", "https://[::ffff:7f00:1]"])
    rejects(v, /localhost or a loopback/);
});

test("CLIENT_ORIGIN, production: paths, credentials, query strings and fragments are refused", () => {
  for (const v of ["https://app.example.com/app", "https://app.example.com//", "https://app.example.com/index.html"]) rejects(v, /path, query or fragment/);
  for (const v of ["https://user:secret-pw@app.example.com", "https://user@app.example.com", "https://app.example.com/?x=1", "https://app.example.com?", "https://app.example.com/#top", "https://app.example.com#"])
    rejects(v, /single address|credentials|path, query or fragment/);
  assert.ok(!prod("https://user:secret-pw@app.example.com").error.includes("secret-pw"));
});

test("CLIENT_ORIGIN, production: accepted origins are normalized to what browsers send", () => {
  for (const [v, want] of [
    ["https://app.example.com", "https://app.example.com"],
    ["https://app.example.com/", "https://app.example.com"],          // a single trailing slash is accepted
    ["  https://App.Example.COM/  ", "https://app.example.com"],      // case and surrounding spaces
    ["HTTPS://app.example.com:443", "https://app.example.com"],       // default port dropped
    ["https://app.example.com:8443/", "https://app.example.com:8443"], // other ports kept
    ["https://routewatch-abc123.vercel.app", "https://routewatch-abc123.vercel.app"],
  ]) assert.deepEqual(prod(v), { origin: want }, v);
});

test("CLIENT_ORIGIN, development: exactly the previous behaviour (no checks, no normalization)", () => {
  assert.equal(DEV_CLIENT_ORIGIN, "http://localhost:5173");
  for (const env of [{}, { NODE_ENV: "development" }, { NODE_ENV: "test" }]) {
    assert.deepEqual(clientOriginSetting(env), { origin: "http://localhost:5173" });
    assert.deepEqual(clientOriginSetting({ ...env, CLIENT_ORIGIN: "" }), { origin: "http://localhost:5173" });
    for (const v of ["http://localhost:5175", "http://127.0.0.1:5173", "https://App.Example.com/", "anything at all"])
      assert.deepEqual(clientOriginSetting({ ...env, CLIENT_ORIGIN: v }), { origin: v }, "returned as given");
  }
});

test("CLIENT_ORIGIN: CORS and the CSRF Origin check accept the browser's Origin for a normalized production value", async () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, CLIENT_ORIGIN: process.env.CLIENT_ORIGIN };
  process.env.NODE_ENV = "production"; process.env.CLIENT_ORIGIN = "https://App.Example.com/"; // un-normalized on purpose
  let auth;
  try { auth = await import(`../auth.js?origin-test=${Date.now()}`); } // a fresh copy reads the settings above
  finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  assert.equal(auth.ALLOWED_ORIGIN, "https://app.example.com");
  assert.equal(auth.CLIENT_ORIGIN_ERROR, null);

  const app = express();
  app.use(cors({ origin: auth.ALLOWED_ORIGIN, credentials: true })); // as in index.js
  app.use(express.json());
  app.use(auth.csrfGuard);
  app.post("/api/x", (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${server.address().port}/api/x`;
  const post = (origin) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) }, body: "{}" });
  try {
    const ok = await post("https://app.example.com"); // exactly what a browser sends
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), "https://app.example.com");
    assert.equal(ok.headers.get("access-control-allow-credentials"), "true");
    for (const bad of ["https://evil.example.com", "http://app.example.com", "https://app.example.com:8443", "null"])
      assert.equal((await post(bad)).status, 403, `${bad} is blocked`);
    const pre = await fetch(url, { method: "OPTIONS", headers: { Origin: "https://app.example.com", "Access-Control-Request-Method": "POST" } });
    assert.equal(pre.headers.get("access-control-allow-origin"), "https://app.example.com", "preflight answers the browser origin");
  } finally { await new Promise((r) => server.close(r)); }
});

test("CLIENT_ORIGIN: an invalid production value is exported as an error, never as an allowed origin", async () => {
  const saved = { NODE_ENV: process.env.NODE_ENV, CLIENT_ORIGIN: process.env.CLIENT_ORIGIN };
  process.env.NODE_ENV = "production"; process.env.CLIENT_ORIGIN = "http://localhost:5173";
  let auth;
  try { auth = await import(`../auth.js?origin-bad=${Date.now()}`); }
  finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  assert.equal(auth.ALLOWED_ORIGIN, null);
  assert.match(auth.CLIENT_ORIGIN_ERROR, /must use https|localhost/);
});
