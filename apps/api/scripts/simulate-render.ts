/**
 * Simulates Render's managed Postgres locally, then runs the real Render start-up (dist/render-start.js):
 * the admin user is NOT a superuser; it owns the database and has only CREATEROLE, like Render's default user.
 *   pnpm --filter @fincore/api build && pnpm --filter @fincore/api render:simulate
 * Checks: roles bootstrapped, migrations applied, API runs as the restricted role, demo login works, and the
 * admin really is non-superuser. Exits non-zero on any failure.
 */
import { spawn } from "node:child_process";
import { DEMO_TOTP_SECRET } from "@fincore/db";
import { connectionUrl } from "@fincore/db/bootstrap";
import { startFincoreDatabase } from "@fincore/db/testing";
import pg from "pg";
import { totp } from "../src/auth/totp.js";

const PORT = 4610;
const ok = (c: boolean, m: string) => {
  process.stdout.write(`  ${c ? "PASS" : "FAIL"}  ${m}\n`);
  if (!c) process.exitCode = 1;
};

async function main() {
  const step = (m: string) =>
    process.stdout.write(`  … ${m}
`);
  step("starting embedded PostgreSQL 16");
  const db = await startFincoreDatabase({ bare: true }); // fresh cluster, like a new Render database
  const sup = new pg.Client({ connectionString: db.superUrl });
  sup.on("error", () => undefined);
  await sup.connect();
  step("creating non-superuser admin + database (Render-like)");
  await sup.query(`CREATE ROLE render_admin LOGIN CREATEROLE PASSWORD 'render-sim-only'`);
  await sup.query(`CREATE DATABASE render_db OWNER render_admin`);
  await sup.end();
  const adminUrl = connectionUrl("render_admin", "render-sim-only", db.port, "render_db");

  const child = spawn(process.execPath, ["dist/render-start.js"], {
    env: {
      ...process.env,
      APP_ENV: "staging",
      LOG_LEVEL: "warn",
      PORT: String(PORT),
      DATABASE_ADMIN_URL: adminUrl,
      FINCORE_API_PASSWORD: "sim-api-password-123",
      FINCORE_ANALYTICS_PASSWORD: "sim-analytics-password-123",
      JWT_KEY_SEED: "sim-jwt-seed",
      MFA_ENC_SECRET: "sim-mfa-secret",
      WEBHOOK_SECRET: "sim-webhook-secret-0123456789",
      ANALYTICS_TOKEN: "sim-analytics-token-0123456789",
      ANALYTICS_URL: "http://127.0.0.1:9",
      SMTP_URL: "log://",
      RUN_MIGRATIONS: "true",
      RUN_WORKERS: "true",
      SEED_DEMO: "true",
      SEED_DEMO_PASSWORD: "Sim-Demo-Password-1",
      COOKIE_SECURE: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (d: Buffer) => (logs += d.toString()));
  child.stderr.on("data", (d: Buffer) => (logs += d.toString()));

  step("running dist/render-start.js");
  child.on("exit", (code) => step(`api process exited ${code}`));
  const base = `http://127.0.0.1:${PORT}`;
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) {
    ready = await fetch(`${base}/readyz`).then(
      (r) => r.ok,
      () => false,
    );
    if (!ready) await new Promise((r) => setTimeout(r, 1000));
  }
  try {
    process.stdout.write("Render start-up simulation (non-superuser admin with CREATEROLE)\n");
    ok(ready, "API became ready after bootstrap + migrations + seed");
    const a = new pg.Client({ connectionString: adminUrl });
    a.on("error", () => undefined);
    await a.connect();
    const su = await a.query<{ rolsuper: boolean }>(
      `SELECT rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    ok(su.rows[0]?.rolsuper === false, "admin is not a superuser (like Render)");
    const roles = await a.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname LIKE 'fincore_%' ORDER BY 1`,
    );
    ok(
      roles.rows.filter((r) => r.rolname !== "fincore_super").length === 4,
      `least-privilege roles created: ${roles.rows.map((r) => r.rolname).join(", ")}`,
    );
    const conns = await a.query<{ usename: string }>(
      `SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = 'render_db' AND application_name = 'fincore-api'`,
    );
    ok(
      conns.rows.every((r) => r.usename === "fincore_api") && conns.rows.length > 0,
      "API connects as fincore_api, not the owner",
    );
    const viol = await a.query(`SELECT * FROM ledger_invariant_violations()`);
    ok(viol.rowCount === 0, "ledger invariants hold after seed");
    await a.end();

    const l = await fetch(`${base}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "alice@fincore.test", password: "Sim-Demo-Password-1" }),
    });
    const ch = ((await l.json()) as { data: { challenge_id: string } }).data.challenge_id;
    const v = await fetch(`${base}/api/v1/auth/mfa/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-token-delivery": "body" },
      body: JSON.stringify({ challenge_id: ch, code: totp(DEMO_TOTP_SECRET) }),
    });
    const token = ((await v.json()) as { data: { access_token: string } }).data.access_token;
    const w = await fetch(`${base}/api/v1/wallets`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const wallets = (
      (await w.json()) as {
        data: Array<{ currency: string; balance: { available_minor: string } }>;
      }
    ).data;
    const inr = wallets.find((x) => x.currency === "INR");
    ok(
      w.status === 200 && inr?.balance.available_minor === "5000000",
      "demo login (password + TOTP) and seeded wallet ₹50,000.00",
    );
    ok(
      [401, 404].includes(
        (await fetch(`${base}/api/v1/auth/mfa/dev-code?challenge_id=${ch}`)).status,
      ),
      "dev-only MFA endpoint absent in staging (unknown /api/v1 routes require auth)",
    );
    ok(!/sim-api-password|render-sim-only|sim-mfa-secret/.test(logs), "no secrets in logs");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 1500));
    await db.stop();
  }
  process.stdout.write(process.exitCode ? "RESULT: FAILED\n" : "RESULT: ALL CHECKS PASSED\n");
  if (process.exitCode) process.stdout.write(`--- api logs ---\n${logs.slice(-3000)}\n`);
}

void main();
