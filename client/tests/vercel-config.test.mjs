// Unit tests for the Vercel rewrite configuration (scripts/vercel-backend.mjs). Run: npm run test:unit (in the client folder).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseBackendUrl, inspectConfig, withBackend, main, RULES, UNSET_HOST, CONFIG_FILE } from "../scripts/vercel-backend.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "vercel-backend.mjs");
const committed = () => JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));

test("the committed vercel.json has the three rewrites and no real backend yet", () => {
  const cfg = committed();
  assert.deepEqual(cfg.rewrites.map((r) => r.source), RULES.map(([s]) => s));
  assert.deepEqual(inspectConfig(cfg), { origin: `https://${UNSET_HOST}`, unset: true });
  assert.equal(cfg.outputDirectory, "dist");
});

test("the exact /socket.io/ rule comes before the wildcard rule", () => {
  const sources = committed().rewrites.map((r) => r.source);
  assert.ok(sources.indexOf("/socket.io/") < sources.indexOf("/socket.io/:path*"));
});

test("backend URL: only a bare https origin is accepted", () => {
  assert.equal(parseBackendUrl("https://routewatch-api.onrender.com"), "https://routewatch-api.onrender.com");
  assert.equal(parseBackendUrl(" https://RouteWatch-API.onrender.com/ "), "https://routewatch-api.onrender.com");
  for (const bad of ["http://routewatch-api.onrender.com", "https://routewatch-api.onrender.com/api", "https://x.onrender.com?a=1",
    "https://user:pw@x.onrender.com", "https://localhost", "https://routewatch-backend.invalid", "https://intranet", "not a url", "", undefined])
    assert.throws(() => parseBackendUrl(bad), undefined, String(bad));
});

test("setting the backend rewrites every rule and keeps the rest of the file", () => {
  const out = withBackend(committed(), "https://routewatch-api.onrender.com");
  assert.deepEqual(out.rewrites, [
    { source: "/api/:path*", destination: "https://routewatch-api.onrender.com/api/:path*" },
    { source: "/socket.io/", destination: "https://routewatch-api.onrender.com/socket.io/" },
    { source: "/socket.io/:path*", destination: "https://routewatch-api.onrender.com/socket.io/:path*" },
  ]);
  assert.equal(out.buildCommand, committed().buildCommand);
  assert.deepEqual(inspectConfig(out), { origin: "https://routewatch-api.onrender.com", unset: false });
});

test("a hand-edited file with mixed or missing backends is refused", () => {
  const cfg = withBackend(committed(), "https://a.onrender.com");
  const mixed = { ...cfg, rewrites: cfg.rewrites.map((r, i) => (i === 2 ? { ...r, destination: "https://b.onrender.com/socket.io/:path*" } : r)) };
  assert.throws(() => inspectConfig(mixed), /same backend/);
  assert.throws(() => inspectConfig({ rewrites: cfg.rewrites.slice(0, 2) }), /exactly 3/);
  const httpOnly = { ...cfg, rewrites: cfg.rewrites.map((r) => ({ ...r, destination: r.destination.replace("https://", "http://") })) };
  assert.throws(() => inspectConfig(httpOnly), /https/);
});

// The command itself (main), on a temporary copy: the committed file is never changed by the tests.
function withCopy(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-vercel-"));
  const file = path.join(dir, "vercel.json");
  fs.copyFileSync(CONFIG_FILE, file);
  const log = console.log, err = console.error, vercel = process.env.VERCEL;
  console.log = console.error = () => {};
  try { return fn(file); }
  finally { console.log = log; console.error = err; if (vercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = vercel; fs.rmSync(dir, { recursive: true, force: true }); }
}
const readCfg = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("check: an unset backend is fine locally but stops a Vercel build", () => withCopy((file) => {
  delete process.env.VERCEL;
  assert.equal(main(["check"], file), 0);
  process.env.VERCEL = "1";
  assert.equal(main(["check"], file), 1);
}));

test("set: writes the backend into all rules, after which the Vercel build check passes", () => withCopy((file) => {
  assert.equal(main(["set", "https://routewatch-api.onrender.com"], file), 0);
  assert.deepEqual(inspectConfig(readCfg(file)), { origin: "https://routewatch-api.onrender.com", unset: false });
  process.env.VERCEL = "1";
  assert.equal(main(["check"], file), 0);
}));

test("set: a bad URL is refused and the file is left unchanged", () => withCopy((file) => {
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => main(["set", "http://insecure.example.com"], file), /https/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
}));

test("the real command line: check passes locally and fails as a Vercel build", () => {
  const local = spawnSync(process.execPath, [SCRIPT, "check"], { env: { ...process.env, VERCEL: "" }, encoding: "utf8" });
  assert.equal(local.status, 0, local.stderr);
  const onVercel = spawnSync(process.execPath, [SCRIPT, "check"], { env: { ...process.env, VERCEL: "1" }, encoding: "utf8" });
  assert.equal(onVercel.status, 1);
  assert.match(onVercel.stderr, /backend:set/);
});
