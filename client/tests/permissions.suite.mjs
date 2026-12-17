// Database privileges of the application account, checked by PostgreSQL itself against the local test database.
// Everything happens inside ONE transaction that is always rolled back: extra rights are planted (as Neon's defaults or an
// earlier grant could leave them), grantApp() from migrate.js runs, the effective rights are read, then ROLLBACK.
// The access lists are compared before and after, so the suite proves it changed nothing.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { check, section, SERVER_DIR } from "./harness.mjs";

const serverModule = (f) => import(pathToFileURL(path.join(SERVER_DIR, f)).href);
const TABLE_PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

export async function permissionsSuite() {
  section("database privileges of the application account (one transaction, rolled back)");
  const { createOwnerPool } = await serverModule("db.js");
  const { dbTarget } = await serverModule("db-config.js");
  const { grantApp, APP_GRANTS } = await serverModule("migrate.js");
  const app = dbTarget("").user;
  const owner = createOwnerPool();
  const client = await owner.connect();
  const acl = async () => JSON.stringify((await client.query(
    `SELECT c.relname, c.relacl::text AS acl FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'S') ORDER BY 1`)).rows)
    + (await client.query("SELECT nspacl::text AS acl FROM pg_namespace WHERE nspname = 'public'")).rows[0].acl;
  try {
    const me = (await client.query("SELECT current_user AS u")).rows[0].u;
    check("the owner and the application are different accounts", !!app && me !== app, `owner ${me}, app ${app}`);
    const before = await acl();

    const expected = new Map(); // table -> table-level privileges
    for (const g of APP_GRANTS) for (const t of g.tables) if (!g.privileges.includes("(")) expected.set(t, new Set([...(expected.get(t) ?? []), ...g.privileges.split(", ")]));
    const q = (s) => `"${s.replaceAll('"', '""')}"`;
    const tables = (await client.query("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user ORDER BY 1")).rows.map((r) => r.t);
    const sequences = (await client.query("SELECT sequencename AS s FROM pg_sequences WHERE schemaname = 'public' AND sequenceowner = current_user ORDER BY 1")).rows.map((r) => r.s);

    await client.query("BEGIN");
    try {
      // Plant the kind of extra rights that must disappear.
      await client.query(`GRANT ALL ON audit_logs, users TO ${q(app)}`);
      if (sequences.length) await client.query(`GRANT ALL ON SEQUENCE ${sequences.map(q).join(", ")} TO ${q(app)}`);
      await client.query(`GRANT CREATE ON SCHEMA public TO ${q(app)}`);
      const planted = (await client.query("SELECT has_table_privilege($1, 'audit_logs', 'DELETE') AS d", [app])).rows[0].d;
      check("setup: extra rights planted inside the transaction (audit_logs DELETE)", planted === true);

      await grantApp(client, app);

      const priv = async (sql, params) => (await client.query(sql, params)).rows[0].ok;
      const audit = {};
      for (const p of TABLE_PRIVS) audit[p] = await priv("SELECT has_table_privilege($1, 'audit_logs', $2) AS ok", [app, p]);
      check("audit_logs: SELECT and INSERT only (no UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER)",
        audit.SELECT && audit.INSERT && !audit.UPDATE && !audit.DELETE && !audit.TRUNCATE && !audit.REFERENCES && !audit.TRIGGER, JSON.stringify(audit));

      const wrong = [];
      for (const t of tables) for (const p of TABLE_PRIVS) {
        const has = await priv("SELECT has_table_privilege($1, $2, $3) AS ok", [app, `public.${q(t)}`, p]);
        if (has !== !!expected.get(t)?.has(p)) wrong.push(`${t}:${p}=${has}`);
      }
      check(`every table (${tables.length}) has exactly the privileges listed in APP_GRANTS`, !wrong.length, wrong.join(" ") || "none differ");

      const other = (await client.query("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name <> 'read_at' LIMIT 1")).rows[0].c;
      check("notifications: UPDATE of read_at only",
        (await priv("SELECT has_column_privilege($1, 'notifications', 'read_at', 'UPDATE') AS ok", [app])) &&
        !(await priv("SELECT has_column_privilege($1, 'notifications', $2, 'UPDATE') AS ok", [app, other])), `checked read_at and ${other}`);

      const seqRights = [];
      for (const s of sequences) for (const p of ["USAGE", "SELECT", "UPDATE"])
        if (await priv("SELECT has_sequence_privilege($1, $2, $3) AS ok", [app, `public.${q(s)}`, p])) seqRights.push(`${s}:${p}`);
      check(`no sequence rights (${sequences.length} identity sequences)`, !seqRights.length, seqRights.join(" ") || "none");

      check("schema public: USAGE, no CREATE",
        (await priv("SELECT has_schema_privilege($1, 'public', 'USAGE') AS ok", [app])) && !(await priv("SELECT has_schema_privilege($1, 'public', 'CREATE') AS ok", [app])));
    } finally {
      await client.query("ROLLBACK");
    }
    check("nothing persisted: every access list is identical after the rollback", (await acl()) === before);
  } finally {
    client.release();
    await owner.end();
  }
}
