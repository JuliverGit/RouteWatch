// GET /api/health: fixed liveness answer, no authentication, no database, nothing sensitive in the response.
// Runs the real handler and security headers on an in-process server (no database connection is ever opened).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import express from "express";
import { HEALTH_PATH, health } from "../health.js";
import { securityHeaders } from "../auth.js";

async function withServer(fn) {
  const app = express();
  app.use(securityHeaders);
  app.get(HEALTH_PATH, health);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((r) => server.close(r)); }
}

test("GET /api/health answers 200 with a fixed, minimal JSON body", async () => {
  await withServer(async (base) => {
    const r = await fetch(base + "/api/health");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/json/);
    assert.equal(await r.text(), '{"status":"ok","service":"routewatch-api"}');
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  });
});

test("no authentication needed, and a session cookie changes nothing", async () => {
  await withServer(async (base) => {
    const r = await fetch(base + "/api/health", { headers: { cookie: "rw_session=" + "a".repeat(43) } });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { status: "ok", service: "routewatch-api" });
  });
});

test("HEAD works for platform probes", async () => {
  await withServer(async (base) => {
    const r = await fetch(base + "/api/health", { method: "HEAD" });
    assert.equal(r.status, 200);
  });
});

test("the response reveals no configuration", async () => {
  await withServer(async (base) => {
    const body = await (await fetch(base + "/api/health")).text();
    const values = Object.values(process.env).filter((v) => typeof v === "string" && v.length >= 6);
    assert.ok(!values.some((v) => body.includes(v)), "no environment value appears in the body");
    assert.doesNotMatch(body, /[\\/]|node|version|uptime|database|postgres|neon/i);
  });
});

test("index.js registers it before CORS and the session lookup, so it never queries the database", () => {
  const src = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const at = (s) => { const i = src.indexOf(s); assert.ok(i >= 0, `missing: ${s}`); return i; };
  const route = at("app.get(HEALTH_PATH, health);");
  assert.ok(route < at("app.use(cors("), "before CORS");
  assert.ok(route < at("app.use(attachUser);"), "before the session lookup (which queries the database when a cookie is sent)");
  assert.ok(route > at("app.use(securityHeaders);"), "after the security headers");
  assert.equal(src.split("app.get(HEALTH_PATH").length, 2, "registered once");
});
