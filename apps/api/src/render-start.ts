/**
 * Start-up for single-instance managed hosting (Render free tier, ADR-015). Before the API starts it:
 *  1. derives stable keys from platform-generated secrets (JWT Ed25519 keypair, AES-256 MFA key), so sessions and
 *     encrypted MFA secrets survive restarts and sleeps;
 *  2. bootstraps least-privilege roles on a managed Postgres without superuser, then applies migrations;
 *  3. points the API at the restricted fincore_api role (never the owner);
 *  4. optionally seeds the SIMULATED demo users (idempotent);
 * then imports server.ts (which also runs the job workers when RUN_WORKERS=true).
 *
 * Secrets are read from the environment and never logged.
 */
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import {
  bootstrapManagedRoles,
  migrate,
  normalizeManagedUrl,
  withCredentials,
} from "@fincore/db/bootstrap";
import { seed } from "@fincore/db/seed";

const env = process.env;
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ level: "info", service: "api", msg, ...extra })}\n`);

function required(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing required environment variable ${name}`);
  return v;
}

/** Ed25519 keypair from a 32-byte seed (PKCS#8 DER prefix for a raw Ed25519 private key). */
function ed25519FromSeed(secret: string) {
  const seedBytes = createHash("sha256").update(`fincore-jwt:${secret}`).digest();
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seedBytes]);
  const priv = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  return {
    privatePem: priv.export({ format: "pem", type: "pkcs8" }).toString(),
    publicPem: createPublicKey(priv).export({ format: "pem", type: "spki" }).toString(),
  };
}

async function main() {
  if (env.JWT_KEY_SEED && !env.JWT_PRIVATE_KEY_PEM) {
    const k = ed25519FromSeed(env.JWT_KEY_SEED);
    env.JWT_PRIVATE_KEY_PEM = k.privatePem;
    env.JWT_PUBLIC_KEY_PEM = k.publicPem;
  }
  if (env.MFA_ENC_SECRET && !env.MFA_ENC_KEY) {
    env.MFA_ENC_KEY = createHash("sha256")
      .update(`fincore-mfa:${env.MFA_ENC_SECRET}`)
      .digest("base64");
  }
  env.API_PORT ??= env.PORT ?? "4000";
  // Webhooks from the SIMULATED provider are delivered over loopback (no cold-start round trip through the edge).
  env.WEBHOOK_TARGET_URL ??= `http://127.0.0.1:${env.API_PORT}/api/v1/webhooks/payments`;

  const adminUrl = normalizeManagedUrl(required("DATABASE_ADMIN_URL")); // e.g. Neon (sslmode=require)
  const apiPassword = required("FINCORE_API_PASSWORD");
  if (env.RUN_MIGRATIONS === "true") {
    const t0 = Date.now();
    await bootstrapManagedRoles(adminUrl, {
      api: apiPassword,
      analytics: required("FINCORE_ANALYTICS_PASSWORD"),
    });
    const out = await migrate(adminUrl);
    log("roles bootstrapped and migrations applied", {
      applied: (out.match(/Applied:/g) ?? []).length,
      ms: Date.now() - t0,
    });
  }
  env.DATABASE_URL = withCredentials(adminUrl, "fincore_api", apiPassword);

  if (env.SEED_DEMO === "true") {
    const r = await seed(env.DATABASE_URL, required("SEED_DEMO_PASSWORD"), required("MFA_ENC_KEY"));
    log("SIMULATED demo seed checked", { ...r });
  }

  await import("./server.js");
}

main().catch((err: unknown) => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(
    /(postgres(?:ql)?:\/\/[^:/\s]+:)[^@\s]+@/g,
    "$1***@",
  );
  process.stderr.write(
    `${JSON.stringify({ level: "fatal", service: "api", msg: `startup failed: ${msg}` })}\n`,
  );
  process.exit(1);
});
