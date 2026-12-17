// GET /api/health: liveness check for the hosting platform (for example Render's health check path).
// It answers 200 whenever this process can serve HTTP requests, and nothing more:
//  - It never touches the database. A probe every few seconds would keep Neon's compute from ever suspending (free-plan
//    compute hours), and a database outage should not make the platform restart a healthy web process. The server already
//    refuses to start without a reachable, migrated database (index.js), and `npm run db:check` checks the database on demand.
//  - It is registered before CORS and the session lookup (index.js), so a request carrying a cookie cannot trigger a query.
//  - The response is fixed: no version, environment, paths, timings or configuration.
export const HEALTH_PATH = "/api/health";

export function health(_req, res) {
  res.json({ status: "ok", service: "routewatch-api" });
}
