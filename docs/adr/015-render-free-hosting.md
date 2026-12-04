# ADR-015: Demo hosting on Render's free tier

- Status: Accepted (2026-12-04). Complements ADR-013, which stays the production design.
- Date: 2026-12-04

**Context.** The user chose Render, free tier, for a public demo. Render's constraints:

- no superuser on managed Postgres;
- pre-deploy commands only on paid plans;
- no free background workers;
- free web services can send private-network traffic but can't receive it;
- only one free database per account, and it expires after 30 days;
- env vars reach Docker builds only as build args, declared per stage.

**Decision.**

- **Roles without superuser.** `bootstrapManagedRoles()` runs as Render's default user, which owns the database and has CREATEROLE. That user becomes the schema owner. It creates the same least-privilege runtime roles and keeps their passwords in sync with Render-generated secrets. The API still runs as `fincore_api`, never the owner.
- **Database on Neon (amended 2026-12-04).** The user's Render account already had its free database, so the system of record is a free external Neon Postgres 16 (Singapore). Its owner role has CREATEROLE, so the same `bootstrapManagedRoles()` path applies. The URL is entered at Blueprint time (`sync: false`); `normalizeManagedUrl()` drops `channel_binding` (unsupported by dbmate's driver) and enforces `sslmode=require`.
- **Migrations and seed at start-up.** `dist/render-start.js` runs the role bootstrap, dbmate migrations and the SIMULATED demo seed (all idempotent), then starts the server. The migrations ship in the image (`MIGRATIONS_DIR`).
- **Workers in-process** (`RUN_WORKERS=true`). The Postgres job queue (ADR-009) makes this a configuration switch, not a code fork.
- **Stable secrets.**
  - Ed25519 JWT keys are derived from a generated `JWT_KEY_SEED`, so sessions survive restarts.
  - The AES-256 MFA key is derived from `MFA_ENC_SECRET`.
- **Service-to-service calls** use public HTTPS URLs. Analytics is token-protected, and the API warms it on start.
- **Notifications:** email and SMS are a logging MOCK (`SMTP_URL=log://`).
- **Rate limiting** is in-memory, since there's no Redis.

**Consequences.**

- A $0 public demo whose least-privilege roles and ledger rules are identical to the VM design.
- **Trade-offs:**
  - cold starts;
  - an external database provider (Neon free: 0.5 GB, compute sleeps after 5 min idle);
  - no Assessment 14 VM evidence (firewall, private DB network, backups); ADR-013 remains the path for that.
- **Verification:** `render:simulate` runs the Render start-up against a non-superuser admin locally (all checks pass).
