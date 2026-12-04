import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { resolveBinary } from "dbmate";
import pg from "pg";
import { MIGRATIONS_DIR, ROLES_SQL } from "./paths.js";

const run = promisify(execFile);

export interface RolePasswords {
  owner: string;
  api: string;
  workers: string;
  analytics: string;
}

const quoteLiteral = (v: string) => `'${v.replaceAll("'", "''")}'`;
const quoteIdent = (v: string) => `"${v.replaceAll('"', '""')}"`;

/**
 * Renders db/bootstrap/roles.sql with values for its psql variables (:'x' as a literal, :"x" as an
 * identifier), so the exact file used by the Postgres container can also run from Node (tests, local DB).
 */
export function renderPsqlVariables(sql: string, vars: Record<string, string>): string {
  return sql.replace(/:(['"])([a-z_]+)\1/g, (match, quote: string, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new Error(`missing psql variable: ${name}`);
    return quote === "'" ? quoteLiteral(value) : quoteIdent(value);
  });
}

/** Creates FinCore roles and hands the database to fincore_owner. Requires a superuser connection. */
export async function bootstrapRoles(
  superUrl: string,
  dbname: string,
  pw: RolePasswords,
): Promise<void> {
  const sql = renderPsqlVariables(await readFile(ROLES_SQL, "utf8"), {
    dbname,
    owner_password: pw.owner,
    api_password: pw.api,
    workers_password: pw.workers,
    analytics_password: pw.analytics,
  });
  const client = new pg.Client({ connectionString: superUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Removes credentials from any postgres:// URL in a message. */
export function redactUrls(text: string): string {
  return text.replace(/(postgres(?:ql)?:\/\/[^:/\s]+:)[^@\s]+@/g, "$1***@");
}

/**
 * Applies pending migrations with dbmate as the schema owner. Returns dbmate's output.
 * The URL is passed via the environment, never argv, so the password can't appear in
 * process listings or in error messages.
 */
export async function migrate(
  ownerUrl: string,
  command: "up" | "status" | "rollback" = "up",
): Promise<string> {
  try {
    const { stdout } = await run(
      resolveBinary(),
      ["--migrations-dir", MIGRATIONS_DIR, "--no-dump-schema", "--wait", command],
      { windowsHide: true, env: { ...process.env, DATABASE_URL: ownerUrl } },
    );
    return stdout;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      redactUrls(`dbmate ${command} failed:\n${e.stdout ?? ""}${e.stderr ?? e.message ?? ""}`),
      { cause: undefined },
    );
  }
}

export function connectionUrl(
  user: string,
  password: string,
  port: number,
  db: string,
  host = "127.0.0.1",
): string {
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${db}?sslmode=disable`;
}

/** Returns `url` with its user and password replaced (same host, port, database and query). */
export function withCredentials(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  return u.toString();
}

/**
 * Normalises a managed-provider URL (e.g. Neon) for both node-postgres and dbmate: drops `channel_binding`
 * (dbmate's Go driver sends unknown parameters to the server, which rejects them) and defaults to
 * `sslmode=require` for non-local hosts. Credentials, host and database are unchanged.
 */
export function normalizeManagedUrl(url: string): string {
  const u = new URL(url);
  u.searchParams.delete("channel_binding");
  const local = ["localhost", "127.0.0.1", "::1"].includes(u.hostname);
  if (!local && !u.searchParams.has("sslmode")) u.searchParams.set("sslmode", "require");
  return u.toString();
}

export interface ManagedRolePasswords {
  api: string;
  workers?: string | undefined;
  analytics: string;
}

/**
 * Role bootstrap for MANAGED Postgres without superuser (e.g. Render, ADR-015). Run as the provider's default
 * user, which owns the database and has CREATEROLE: that user becomes the schema owner (it runs migrations),
 * and the same least-privilege runtime roles as db/bootstrap/roles.sql are created. Idempotent: on re-runs the
 * passwords are re-synced from the environment.
 */
export async function bootstrapManagedRoles(
  adminUrl: string,
  pw: ManagedRolePasswords,
): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const exists = async (role: string) =>
      (await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).rowCount === 1;
    for (const group of ["fincore_app", "fincore_analytics_ro"]) {
      if (!(await exists(group))) await client.query(`CREATE ROLE ${quoteIdent(group)} NOLOGIN`);
    }
    const logins: Array<[string, string | undefined, string]> = [
      ["fincore_api", pw.api, "fincore_app"],
      ["fincore_workers", pw.workers, "fincore_app"],
      ["fincore_analytics", pw.analytics, "fincore_analytics_ro"],
    ];
    for (const [role, password, group] of logins) {
      if (!password) continue;
      if (await exists(role)) {
        await client.query(
          `ALTER ROLE ${quoteIdent(role)} WITH LOGIN PASSWORD ${quoteLiteral(password)}`,
        );
      } else {
        await client.query(
          `CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD ${quoteLiteral(password)} IN ROLE ${quoteIdent(group)}`,
        );
      }
    }
    await client.query(`ALTER ROLE fincore_api SET statement_timeout = '10s'`);
    await client.query(`ALTER ROLE fincore_api SET idle_in_transaction_session_timeout = '30s'`);
    await client.query(`ALTER ROLE fincore_analytics SET default_transaction_read_only = on`);
    const db = (await client.query<{ db: string }>(`SELECT current_database() AS db`)).rows[0]
      ?.db as string;
    await client.query(`REVOKE ALL ON DATABASE ${quoteIdent(db)} FROM PUBLIC`);
    await client.query(
      `GRANT CONNECT ON DATABASE ${quoteIdent(db)} TO fincore_app, fincore_analytics_ro`,
    );
  } finally {
    await client.end();
  }
}
