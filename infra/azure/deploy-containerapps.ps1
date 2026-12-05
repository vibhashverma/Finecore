<#
.SYNOPSIS
  Creates or updates FinCore's three Azure Container Apps (SIMULATED demo, ADR-016).

.DESCRIPTION
  Reads names and secrets from a local env file that is never committed (default: ~/.fincore/azure.env; keys are listed
  in docs/deploy-azure.md). Images are built by .github/workflows/azure-images.yml and pulled from ACR with each app's
  managed identity. Only the web app is public; api and analytics have internal ingress (reachable only inside the
  Container Apps environment, over HTTPS). Secrets are passed as Container Apps secrets and never printed.

.EXAMPLE
  ./infra/azure/deploy-containerapps.ps1 -Tag latest
#>
param(
  [string]$EnvFile = "$HOME\.fincore\azure.env",
  [string]$Tag = "latest",
  [string]$Environment = "fincore-cae"
)
$ErrorActionPreference = "Stop"
$az = (Get-Command az -ErrorAction SilentlyContinue).Source
if (-not $az) { $az = "C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin\az.cmd" }
$env:AZURE_CORE_ONLY_SHOW_ERRORS = "true"

$E = @{}
Get-Content $EnvFile | ForEach-Object { if ($_ -match '^([A-Z_]+)=(.*)$') { $E[$Matches[1]] = $Matches[2] } }
foreach ($k in "RG", "ACR", "PG", "PG_ADMIN", "PG_ADMIN_PASSWORD", "FINCORE_API_PASSWORD", "FINCORE_ANALYTICS_PASSWORD",
  "JWT_KEY_SEED", "MFA_ENC_SECRET", "WEBHOOK_SECRET", "ANALYTICS_TOKEN", "SEED_DEMO_PASSWORD") {
  if (-not $E[$k]) { throw "missing $k in $EnvFile" }
}
$registry = "$($E.ACR).azurecr.io"
# Apps call each other over internal HTTPS FQDNs (no plain HTTP inside the environment).
$domain = & $az containerapp env show -g $E.RG -n $Environment --query properties.defaultDomain -o tsv
$adminUrl = "postgres://$($E.PG_ADMIN):$([uri]::EscapeDataString($E.PG_ADMIN_PASSWORD))@$($E.PG).postgres.database.azure.com:5432/fincore?sslmode=require"

function Invoke-Az {
  # PowerShell 5.1 turns any native stderr line (even a warning) into an error under "Stop": judge by exit code instead.
  $ErrorActionPreference = "Continue"
  & $az @args 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $m = "$_".Trim(); if ($m) { Write-Host "  az: $m" } } else { $_ } }
  if ($LASTEXITCODE -ne 0) { throw "az $($args[0..2] -join ' ') failed" } }
function Test-App([string]$name) {
  # List instead of show: a missing app is not an error (PowerShell 5.1 turns native stderr into terminating errors).
  $ErrorActionPreference = "Continue"
  $names = @(& $az containerapp list -g $E.RG --query "[].name" -o tsv 2>$null)
  return $names -contains $name
}

function Deploy-App {
  param([string]$Name, [string]$Image, [int]$Port, [string]$Ingress, [hashtable]$Secrets, [string[]]$EnvVars,
    [string[]]$StartArgs = @(), [string]$Cpu = "0.5", [string]$Memory = "1Gi")
  $secretArgs = @($Secrets.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" })
  if (Test-App $Name) {
    Write-Host "updating $Name -> $Image"
    if ($secretArgs.Count) { Invoke-Az containerapp secret set -g $E.RG -n $Name --secrets @secretArgs -o none }
    $update = @("containerapp", "update", "-g", $E.RG, "-n", $Name, "--image", $Image, "--replace-env-vars") + $EnvVars + @("-o", "none")
    Invoke-Az @update
  }
  else {
    Write-Host "creating $Name ($Ingress ingress, port $Port)"
    $create = @("containerapp", "create", "-g", $E.RG, "-n", $Name, "--environment", $Environment, "--image", $Image,
      "--registry-server", $registry, "--registry-identity", "system", "--ingress", $Ingress, "--target-port", "$Port",
      "--cpu", $Cpu, "--memory", $Memory, "--min-replicas", "0", "--max-replicas", "1", "--tags", "project=fincore")
    if ($secretArgs.Count) { $create += @("--secrets") + $secretArgs }
    $create += @("--env-vars") + $EnvVars
    if ($StartArgs.Count) { $create += @("--args") + $StartArgs }
    $create += @("-o", "none")
    Invoke-Az @create
  }
}

# Analytics (internal): Decimal fees, risk scoring; service-token protected.
Deploy-App -Name "fincore-analytics" -Image "$registry/fincore-analytics:$Tag" -Port 8000 -Ingress internal `
  -Secrets @{ "analytics-token" = $E.ANALYTICS_TOKEN } `
  -EnvVars @("PORT=8000", "ANALYTICS_APP_ENV=staging", "ANALYTICS_LOG_LEVEL=INFO", "ANALYTICS_TOKEN=secretref:analytics-token")

# API (internal) + in-process job workers. Start-up: role bootstrap -> migrations -> SIMULATED demo seed -> serve.
Deploy-App -Name "fincore-api" -Image "$registry/fincore-api:$Tag" -Port 4000 -Ingress internal `
  -StartArgs @("node", "dist/render-start.js") `
  -Secrets @{
    "database-admin-url" = $adminUrl; "fincore-api-password" = $E.FINCORE_API_PASSWORD
    "fincore-analytics-password" = $E.FINCORE_ANALYTICS_PASSWORD; "jwt-key-seed" = $E.JWT_KEY_SEED
    "mfa-enc-secret" = $E.MFA_ENC_SECRET; "webhook-secret" = $E.WEBHOOK_SECRET
    "analytics-token" = $E.ANALYTICS_TOKEN; "seed-demo-password" = $E.SEED_DEMO_PASSWORD
  } `
  -EnvVars @("PORT=4000", "APP_ENV=staging", "LOG_LEVEL=info", "PAYMENT_PROVIDER=SIMULATOR", "SMTP_URL=log://",
    "ANALYTICS_URL=https://fincore-analytics.internal.$domain", "RUN_MIGRATIONS=true", "RUN_WORKERS=true", "SEED_DEMO=true",
    "DATABASE_ADMIN_URL=secretref:database-admin-url", "FINCORE_API_PASSWORD=secretref:fincore-api-password",
    "FINCORE_ANALYTICS_PASSWORD=secretref:fincore-analytics-password", "JWT_KEY_SEED=secretref:jwt-key-seed",
    "MFA_ENC_SECRET=secretref:mfa-enc-secret", "WEBHOOK_SECRET=secretref:webhook-secret",
    "ANALYTICS_TOKEN=secretref:analytics-token", "SEED_DEMO_PASSWORD=secretref:seed-demo-password")

# Web (public): Next.js UI; proxies /api/* to the API's internal FQDN (baked in at image build time).
Deploy-App -Name "fincore-web" -Image "$registry/fincore-web:$Tag" -Port 3000 -Ingress external `
  -Secrets @{} -EnvVars @("PORT=3000")

$fqdn = & $az containerapp show -g $E.RG -n fincore-web --query properties.configuration.ingress.fqdn -o tsv
Write-Host "web: https://$fqdn"
