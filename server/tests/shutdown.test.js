// Graceful shutdown (shutdown.js): order, idempotence, safe error logging, the time limit, and a real in-process
// HTTP + Socket.IO server proving that a request in progress finishes before the database step runs.
// No database is used: the "database" step is a recorder.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Server } from "socket.io";
import { createShutdown, shutdownTimeoutMs, closeSocketServer, describeError, DEFAULT_SHUTDOWN_MS } from "../shutdown.js";

const recorder = () => {
  const logs = [], errors = [], exits = [];
  return { logs, errors, exits, log: (m) => logs.push(m), error: (m) => errors.push(m), exit: (c) => exits.push(c) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("steps run once, in order, then exit 0", async () => {
  const r = recorder(), order = [];
  const shutdown = createShutdown({ ...r, timeoutMs: 1000, steps: ["a", "b", "c"].map((n) => [n, async () => { await sleep(5); order.push(n); }]) });
  await shutdown("SIGTERM");
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(r.exits, [0]);
  assert.match(r.logs[0], /SIGTERM: shutting down/);
  assert.match(r.logs.at(-1), /shutdown complete/);
});

test("repeated SIGTERM / SIGINT do not repeat the cleanup", async () => {
  const r = recorder(); let runs = 0;
  const shutdown = createShutdown({ ...r, timeoutMs: 1000, steps: [["count", async () => { runs++; await sleep(20); }]] });
  const p1 = shutdown("SIGTERM"), p2 = shutdown("SIGINT"), p3 = shutdown("SIGTERM");
  assert.equal(p1, p2); assert.equal(p2, p3);
  await p1;
  shutdown("SIGINT"); // also after it finished
  assert.equal(runs, 1);
  assert.deepEqual(r.exits, [0]);
  assert.equal(r.logs.filter((m) => /already shutting down/.test(m)).length, 3);
});

test("a failing step is logged safely, later steps still run, exit 1", async () => {
  const r = recorder(), order = [];
  const boom = Object.assign(new Error("password=hunter2 at host secret.example"), { code: "ECONNRESET" });
  const shutdown = createShutdown({ ...r, timeoutMs: 1000, steps: [
    ["closing Socket.IO and HTTP", async () => { order.push("http"); throw boom; }],
    ["closing the database pool", async () => { order.push("db"); }],
  ] });
  await shutdown("SIGTERM");
  assert.deepEqual(order, ["http", "db"], "the database is still closed");
  assert.deepEqual(r.exits, [1]);
  assert.deepEqual(r.errors, ["[server] shutdown: closing Socket.IO and HTTP failed (ECONNRESET)"]);
  assert.ok(!r.errors.join(" ").includes("hunter2") && !/\n\s+at /.test(r.errors.join("\n")), "no message text with secrets, no stack");
  assert.equal(describeError({ message: "x".repeat(500) }).length, 160);
  assert.equal(describeError(undefined), "unknown error");
});

test("time limit: a step that never finishes ends the process with exit 1, once", async () => {
  const r = recorder(); let dbClosed = false;
  const shutdown = createShutdown({ ...r, timeoutMs: 60, steps: [
    ["hanging", () => new Promise(() => {})],
    ["closing the database pool", async () => { dbClosed = true; }],
  ] });
  shutdown("SIGTERM");
  await sleep(150);
  assert.deepEqual(r.exits, [1]);
  assert.match(r.errors[0], /did not finish within 0\.06 s/);
  assert.equal(dbClosed, false);
});

test("time limit is not hit when cleanup finishes in time (timer cleared)", async () => {
  const r = recorder();
  const shutdown = createShutdown({ ...r, timeoutMs: 80, steps: [["quick", async () => {}]] });
  await shutdown("SIGINT");
  await sleep(150);
  assert.deepEqual(r.exits, [0]);
  assert.equal(r.errors.length, 0);
});

test("SHUTDOWN_TIMEOUT_SECONDS: default 10 s, valid values used, invalid ones fall back with a warning", () => {
  const warns = [], w = (m) => warns.push(m);
  assert.equal(shutdownTimeoutMs(undefined, w), DEFAULT_SHUTDOWN_MS);
  assert.equal(shutdownTimeoutMs("", w), 10_000);
  assert.equal(shutdownTimeoutMs("25", w), 25_000);
  assert.equal(shutdownTimeoutMs(" 1.5 ", w), 1_500);
  for (const bad of ["0", "-3", "abc", "601", "Infinity"]) assert.equal(shutdownTimeoutMs(bad, w), 10_000);
  assert.equal(warns.length, 5);
});

test("real HTTP + Socket.IO: the request in progress finishes before the database step; new connections refused; sockets disconnected; idle keep-alive does not delay", async (t) => {
  const events = [], t0 = Date.now(), at = (e) => events.push([e, Date.now() - t0]);
  let slowStarted;
  const started = new Promise((r) => (slowStarted = r));
  const server = http.createServer((req, res) => {
    if (req.url === "/slow") { at("slow request started"); slowStarted(); setTimeout(() => { res.end("done"); at("slow response sent"); }, 400); }
    else res.end("ok");
  });
  const io = new Server(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // A Socket.IO client (Engine.IO v4 over WebSocket), connected to the main namespace.
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/socket.io/?EIO=4&transport=websocket`);
  await new Promise((resolve, reject) => {
    ws.onerror = reject;
    ws.onmessage = (m) => { if (String(m.data).startsWith("0")) ws.send("40"); else if (String(m.data).startsWith("40")) resolve(); };
  });
  assert.equal(io.engine.clientsCount, 1);
  const wsClosed = new Promise((r) => { ws.onclose = () => { at("socket client disconnected"); r(); }; });

  // An idle keep-alive connection (fetch keeps connections open), then the slow request on another one.
  assert.equal(await (await fetch(base + "/fast")).text(), "ok");
  const slow = fetch(base + "/slow").then(async (res) => { const body = await res.text(); at("slow request completed"); return { status: res.status, body }; });
  await started;

  const r = recorder();
  const shutdown = createShutdown({ ...r, timeoutMs: 5000, steps: [
    ["closing Socket.IO and HTTP", async () => { await closeSocketServer(io, server); at("http closed"); }],
    ["closing the database pool", async () => at("database step")],
  ] });
  const done = shutdown("SIGTERM");

  await sleep(80); // Socket.IO has closed its adapters and called httpServer.close() by now
  const refused = await new Promise((resolve) => {
    const req = http.get(base + "/fast", { agent: false }, () => resolve(false));
    req.on("error", (e) => resolve(e.code));
  });
  await wsClosed;
  const result = await slow;
  await done;

  const when = Object.fromEntries(events);
  assert.deepEqual(result, { status: 200, body: "done" }, "the request in progress was answered");
  assert.equal(refused, "ECONNREFUSED", "a new connection is refused during shutdown");
  assert.ok(when["socket client disconnected"] < when["slow response sent"], "Socket.IO clients are disconnected right away");
  assert.ok(when["database step"] >= when["slow response sent"], `database step after the response (${JSON.stringify(events)})`);
  assert.ok(when["database step"] >= when["http closed"]);
  assert.ok(when["http closed"] - when["slow response sent"] < 300, `idle keep-alive connections did not hold the server open (${when["http closed"] - when["slow response sent"]} ms)`);
  assert.deepEqual(r.exits, [0]);
  assert.equal(server.listening, false);
  t.diagnostic(`timeline (ms): ${events.map(([e, ms]) => `${ms} ${e}`).join(" | ")}`);
});
