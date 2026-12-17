// Unit tests for the deployment settings: proxy trust, simulator switch and simulator token recovery.
// No database and no network beyond 127.0.0.1. Run: npm test (in the server folder).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";
import { trustProxySetting, simulatorMode, MAX_PROXY_HOPS } from "../runtime-config.js";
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
