# Deploying FinCore on Azure (Container Apps)

A SIMULATED demo on an Azure for Students subscription, created from the Azure CLI. Decision record: [ADR-016](adr/016-azure-container-apps.md).

**Live:** https://fincore-web.calmfield-636c2892.centralindia.azurecontainerapps.io

## What runs where

| Resource                             | Region              | Notes                                                                       |
| ------------------------------------ | ------------------- | --------------------------------------------------------------------------- |
| Resource group `fincore-rg`          | Central India       | Everything below is in it                                                   |
| Container Apps env `fincore-cae`     | Central India       | Consumption plan; apps scale to zero                                        |
| `fincore-web` (public)               | Central India       | Next.js UI; proxies `/api/*` to the API's internal HTTPS FQDN               |
| `fincore-api` (internal only)        | Central India       | Express API + in-process job workers; start-up runs roles, migrations, seed |
| `fincore-analytics` (internal only)  | Central India       | FastAPI analytics, service-token protected                                  |
| Container registry `fincorevv708d1`  | Central India       | Basic SKU; images pushed by GitHub Actions (OIDC)                           |
| Postgres Flexible `fincore-db-708d1` | South India Central | PostgreSQL 16, B1ms; firewall allows Azure services only; TLS required      |

## Secrets

All secrets live in `~/.fincore/azure.env` on the deploying PC, **never in git**:

- `PG_ADMIN_PASSWORD`, `FINCORE_API_PASSWORD`, `FINCORE_ANALYTICS_PASSWORD`
- `JWT_KEY_SEED`, `MFA_ENC_SECRET`, `WEBHOOK_SECRET`, `ANALYTICS_TOKEN`
- `SEED_DEMO_PASSWORD`

Plus non-secret names: `RG`, `ACR`, `PG`, `PG_ADMIN`. They are passed to Container Apps as secrets (`secretref:`).

## Releasing a new version

1. Push to `main`. [`azure-images.yml`](../.github/workflows/azure-images.yml) builds `fincore-{api,web,analytics}` and tags them with the commit SHA and `latest`.
2. Run `./infra/azure/deploy-containerapps.ps1 -Tag <commit-sha>` from the repo root (after `az login`). It creates or updates all three apps.

## Recreating from scratch (summary of what was run)

1. `az group create -n fincore-rg -l centralindia`, then ACR Basic and `az containerapp env create --environment-mode ConsumptionOnly --logs-destination none` (the CLI default is the restricted "Express" mode, which has no managed identity).
2. Create the Postgres Flexible Server (B1ms, v16, `--public-access 0.0.0.0`) in `indiasouthcentral`, and set `azure.extensions=CITEXT,PGCRYPTO`.
3. As the admin user, run `CREATE DATABASE fincore` so the admin owns it (needed for migrations on PostgreSQL 15+).
4. Set up the Entra app `fincore-github-acr-push`:
   - a federated credential for `repo:vibhashverma@272469251/Finecore@1474816838:ref:refs/heads/main` (GitHub now sends immutable IDs; the plain `repo:owner/name` form no longer matches);
   - **AcrPush** on the registry.

   This step needs an MFA sign-in (security defaults).

5. Push to `main` so the images build, then run the deploy script.

## Behaviour to expect

- **Cold start.** After idle time, apps scale to zero; the first request takes about 20–40 seconds.
- **Workers.** Job workers run only while the API has a running replica.
- **Mocks.** Email and SMS are MOCK (logged only). Rate limiting is in-memory (one replica).
- **Cost.** About $20/month of student credit: ACR Basic about $5 and Postgres B1ms about $15. Container Apps is within the free grant at demo traffic.
  - To stop all charges: `az group delete -n fincore-rg`.
  - Also remove the Entra app `fincore-github-acr-push`.

## Verified after deploying (2026-12-06)

The start-up database steps were first run from the dev PC against the new server: all 13 migrations applied. Then these checks ran end to end through the public web URL (web → internal API → Azure Postgres / internal analytics):

| Check                                           | Result                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------- |
| API start-up (role bootstrap, migrations, seed) | ✅ Ready, 0 restarts                                             |
| `/healthz`, `/login`                            | ✅ 200                                                           |
| Wrong password                                  | ✅ 401                                                           |
| Password + TOTP login                           | ✅ Session with CUSTOMER role                                    |
| Seeded wallets and balances                     | ✅ USD 1,000.00 and INR 50,000.00                                |
| Step-up reauth + add beneficiary                | ✅ 200 / 201                                                     |
| Rs 1.00 transfer (fee from internal analytics)  | ✅ POSTED, fee Rs 1.00; balance 50,000.00 → 49,998.00            |
| Amount sent as a JSON number                    | ✅ Rejected (400): money is only accepted as a minor-unit string |
