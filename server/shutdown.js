// Orderly stop for SIGTERM (a service manager such as Render) and SIGINT (Ctrl+C). index.js lists the steps; this file runs
// them once, in order, within a time limit:
//  - A repeated signal does not start the cleanup again: it is logged and waits for the same run.
//  - A step that fails is logged (its error code, or message, only: never a stack trace or configuration values) and the
//    remaining steps still run, so the database pool is closed even if something before it failed.
//  - If the steps have not finished after SHUTDOWN_TIMEOUT_SECONDS (default 10, below Render's ~30 s before it force-kills),
//    the process exits anyway with code 1. Exit code 0 only when every step succeeded.

export const DEFAULT_SHUTDOWN_MS = 10_000;

/** Milliseconds from SHUTDOWN_TIMEOUT_SECONDS (1 to 600). Anything else falls back to the default, with a warning. */
export function shutdownTimeoutMs(raw, warn = console.warn) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_SHUTDOWN_MS;
  const s = Number(String(raw).trim());
  if (Number.isFinite(s) && s >= 1 && s <= 600) return Math.round(s * 1000);
  warn(`[server] SHUTDOWN_TIMEOUT_SECONDS must be a number of seconds from 1 to 600; using ${DEFAULT_SHUTDOWN_MS / 1000}`);
  return DEFAULT_SHUTDOWN_MS;
}

/** What may be logged about an error: its code, or a short message. No stack, no objects. */
export const describeError = (e) => String((e && (e.code || e.message)) || "unknown error").slice(0, 160);

/**
 * Returns shutdown(reason). steps: [[name, async fn], ...] run in order. exit is process.exit (replaceable in tests).
 * The timer is deliberately NOT unref'd: it must be able to end a process whose cleanup hangs.
 */
export function createShutdown({ steps, timeoutMs = DEFAULT_SHUTDOWN_MS, log = console.log, error = console.error, exit = process.exit }) {
  let running = null, exited = false;
  const finish = (code) => { if (!exited) { exited = true; exit(code); } };
  return function shutdown(reason) {
    if (running) { log(`[server] ${reason}: already shutting down`); return running; }
    log(`[server] ${reason}: shutting down (up to ${timeoutMs / 1000} s)`);
    const timer = setTimeout(() => {
      error(`[server] shutdown did not finish within ${timeoutMs / 1000} s; exiting`);
      finish(1);
    }, timeoutMs);
    running = (async () => {
      let failed = false;
      for (const [name, step] of steps) {
        try { await step(); }
        catch (e) { failed = true; error(`[server] shutdown: ${name} failed (${describeError(e)})`); }
      }
      clearTimeout(timer);
      if (!exited) log(`[server] shutdown ${failed ? "finished with errors" : "complete"}`);
      finish(failed ? 1 : 0);
    })();
    return running;
  };
}

/**
 * Closes Socket.IO and the HTTP server it is attached to, and resolves only when both are closed.
 * Socket.IO's close(fn) disconnects every socket and closes the engine (WebSocket and polling connections), then calls
 * httpServer.close(), which stops accepting connections and calls back once the requests in progress have finished.
 * The callback is wrapped here so this works whether or not close() returns a promise (and its error is not lost).
 * Idle keep-alive connections are closed so they do not hold the server open; connections that are still answering a
 * request are closed as soon as they become idle.
 */
export function closeSocketServer(io, httpServer, { pollMs = 100 } = {}) {
  return new Promise((resolve, reject) => {
    const idle = setInterval(() => httpServer.closeIdleConnections?.(), pollMs);
    const fail = (err) => { clearInterval(idle); reject(err); };
    const ret = io.close((err) => {
      clearInterval(idle);
      if (err && err.code !== "ERR_SERVER_NOT_RUNNING") reject(err); else resolve();
    });
    if (ret && typeof ret.catch === "function") ret.catch(fail); // close() is async in Socket.IO 4.8: never leave it unhandled
    httpServer.closeIdleConnections?.();
  });
}
