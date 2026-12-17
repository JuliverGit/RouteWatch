// grantApp(): the application account's rights are reset and granted exactly, with a recording fake client
// (no database connection is ever opened).
import test from "node:test";
import assert from "node:assert/strict";
import { grantApp, APP_GRANTS } from "../migrate.js";

function fakeClient({ tables = ["audit_logs", "users", "schema_migrations"], sequences = ["audit_logs_id_seq"], has004 = true } = {}) {
  const sql = [];
  return {
    sql,
    async query(text, params) {
      sql.push(text);
      if (/FROM pg_tables/.test(text)) return { rows: tables.map((name) => ({ name })) };
      if (/FROM pg_sequences/.test(text)) return { rows: sequences.map((name) => ({ name })) };
      if (/to_regclass/.test(text)) return { rows: [{ ok: params[0] === "public.pending_registrations" ? has004 : true }] };
      return { rows: [] };
    },
  };
}
const grantsOn = (sql, table) => sql.filter((s) => s.startsWith("GRANT ") && new RegExp(` ON (.*, )?${table}(,| TO)`).test(s));

test("audit_logs gets SELECT and INSERT only", async () => {
  const c = fakeClient();
  await grantApp(c, "routewatch_app");
  assert.deepEqual(grantsOn(c.sql, "audit_logs"), ['GRANT SELECT, INSERT ON audit_logs TO "routewatch_app"']);
  assert.deepEqual(APP_GRANTS.filter((g) => g.tables.includes("audit_logs")).map((g) => g.privileges), ["SELECT, INSERT"]);
});

test("existing rights are revoked first, on every table and sequence this owner owns, before anything is granted", async () => {
  const c = fakeClient();
  await grantApp(c, "routewatch_app");
  const firstGrant = c.sql.findIndex((s) => s.startsWith("GRANT "));
  const revokes = c.sql.filter((s) => s.startsWith("REVOKE "));
  assert.deepEqual(revokes, [
    'REVOKE ALL ON TABLE public."audit_logs", public."users", public."schema_migrations" FROM "routewatch_app"',
    'REVOKE ALL ON SEQUENCE public."audit_logs_id_seq" FROM "routewatch_app"',
    'REVOKE CREATE ON SCHEMA public FROM "routewatch_app"',
  ]);
  assert.ok(c.sql.findLastIndex((s) => s.startsWith("REVOKE ")) < firstGrant);
});

test("no TRUNCATE, no ALL, no sequence rights and no schema CREATE are ever granted", async () => {
  const c = fakeClient();
  await grantApp(c, "routewatch_app");
  for (const s of c.sql.filter((x) => x.startsWith("GRANT "))) {
    assert.doesNotMatch(s, /TRUNCATE|REFERENCES|TRIGGER|\bALL\b|SEQUENCE|CREATE/, s);
  }
  assert.deepEqual(c.sql.filter((s) => /^GRANT .* ON SCHEMA/.test(s)), ['GRANT USAGE ON SCHEMA public TO "routewatch_app"']);
});

test("the grant list is unchanged for the other tables", () => {
  const table = Object.fromEntries(APP_GRANTS.flatMap((g) => g.tables.map((t) => [t + (g.privileges.includes("(") ? " (columns)" : ""), g.privileges])));
  assert.deepEqual(table, {
    users: "SELECT, INSERT, UPDATE", buses: "SELECT, INSERT, UPDATE", tracking_devices: "SELECT, INSERT, UPDATE", stops: "SELECT, INSERT, UPDATE", routes: "SELECT, INSERT, UPDATE",
    sessions: "SELECT, INSERT, UPDATE, DELETE", route_stops: "SELECT, INSERT, UPDATE, DELETE", bus_route_assignments: "SELECT, INSERT, UPDATE, DELETE", conductor_assignments: "SELECT, INSERT, UPDATE, DELETE",
    service_alerts: "SELECT, INSERT, UPDATE", notifications: "SELECT, INSERT", "notifications (columns)": "UPDATE (read_at)", audit_logs: "SELECT, INSERT",
    pending_registrations: "SELECT, INSERT, UPDATE, DELETE", password_reset_codes: "SELECT, INSERT, UPDATE, DELETE", schema_migrations: "SELECT",
  });
});

test("migration 004 tables are skipped when they do not exist yet", async () => {
  const c = fakeClient({ has004: false });
  await grantApp(c, "routewatch_app");
  assert.equal(grantsOn(c.sql, "pending_registrations").length, 0);
  assert.equal(grantsOn(c.sql, "audit_logs").length, 1);
});

test("nothing to revoke on an empty schema; role names are quoted", async () => {
  const c = fakeClient({ tables: [], sequences: [] });
  await grantApp(c, 'odd"name');
  assert.ok(!c.sql.some((s) => /REVOKE ALL ON (TABLE|SEQUENCE)/.test(s)));
  assert.ok(c.sql.every((s) => !s.includes("TO odd") && (!/ TO /.test(s) || s.endsWith('TO "odd""name"'))));
});
