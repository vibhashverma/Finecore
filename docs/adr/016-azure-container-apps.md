# ADR-016: Demo hosting on Azure Container Apps

- Status: Accepted (2026-12-06). Complements ADR-015 (Render). ADR-013 stays the production design.
- Date: 2026-12-06

**Context.** The user asked for a second deployment on Microsoft Azure, run from the Azure CLI on the dev PC, using an **Azure for Students** subscription. The constraints were:

- **Regions:** a policy allows only Central India, South India Central, East Asia, Malaysia West and Korea Central.
- **Database size:** Central India doesn't offer Postgres Flexible Server B1ms to this subscription.
- **Image builds:** ACR Tasks (cloud builds) are blocked (`TasksOperationsNotAllowed`), and the dev PC has no Docker.
- **Identity changes:** Entra ID "security defaults" require an MFA sign-in before an app identity can be created.

**Decision.**

- **Compute:** Azure Container Apps (Consumption) in Central India, environment `fincore-cae`.
  - Three apps; only `fincore-web` has public ingress. `fincore-api` and `fincore-analytics` use internal ingress and are reached over internal HTTPS FQDNs (`https://<app>.internal.<env-domain>`) inside the environment. The environment is created with `--environment-mode ConsumptionOnly`: the CLI default "Express" mode supports neither managed identity nor `allowInsecure`.
  - All apps scale to zero (min 0, max 1).
- **Database:** Azure Database for PostgreSQL Flexible Server 16, B1ms, in South India Central.
  - `azure.extensions` allow-lists `CITEXT,PGCRYPTO`.
  - The `fincore` database is created by the admin user, so it owns the schema.
  - The same `bootstrapManagedRoles()` + dbmate + seed start-up as ADR-015 (`dist/render-start.js`) runs; the API connects as `fincore_api`.
  - The firewall allows Azure services only.
- **Images:** GitHub Actions (`azure-images.yml`) builds them and pushes to ACR Basic.
  - GitHub authenticates with OIDC: Entra app `fincore-github-acr-push`, federated to this repo's `main` branch (GitHub's immutable-ID subject `repo:vibhashverma@272469251/Finecore@1474816838:ref:refs/heads/main`), with only **AcrPush** on the one registry. No credentials are stored in GitHub.
  - Apps pull with their system-assigned managed identity.
- **Secrets:** generated locally into `~/.fincore/azure.env` (outside the repo) and set as Container Apps secrets by `infra/azure/deploy-containerapps.ps1`.

**Consequences.**

- Everything runs in Azure, with least-privilege database roles and ledger rules identical to the other deployments. Two services aren't internet-reachable.
- **Cost:** about $5/month for ACR Basic plus about $15/month for Postgres B1ms, from student credit. Container Apps is within the monthly free grant at demo traffic.
- **Trade-offs:**
  - Cold starts after scale-to-zero.
  - Job workers run only while the API has a replica.
  - App and database are in different regions (about 10–20 ms apart).
- **Deploying a new version:** push to `main` (images rebuild), then run the deploy script with `-Tag <sha>`. The identity can't deploy apps by design.
