# Deploying DeploymentTool with Claude Code

This runbook installs or upgrades **DeploymentTool** itself on a Windows Server with IIS. One IIS site serves the dashboard, REST API and MCP. The worker runs as a separate Windows service on the same server.

Give Claude Code the following task from the project checkout:

> Read `deploy.md` and follow the steps for a first installation or an upgrade of DeploymentTool. Use the authorized Windows PowerShell session to the target server. Confirm which server, IIS site, application pool, Windows service and Git commit you will use. Report the verification results after the deployment.

## 1. Check the target and the version

1. Work in Windows PowerShell 5.1 on the server, or through an already configured WinRM, SSH or other authorized administrative channel. If access is missing or the target is unclear, ask for the channel or the missing parameters. Run commands only on the confirmed machine.
2. Determine whether DeploymentTool is already running. Record the machine name, directory, IIS site, application pool, HTTPS address, worker service and the path to its configuration. For an existing installation, use the real names and directories. The example values below are placeholders.
3. Check the chosen commit from `main` in [GitHub Actions](https://github.com/iovigi/DeploymentTool/actions). Use the full SHA of the approved version with a successful **Windows IIS smoke test** and pin it for the whole deployment.
4. Check 64-bit Node.js 22.13 or later (24 LTS recommended), Git, IIS 10 with IIS Management Scripts and Tools, IIS URL Rewrite, and iisnode matching the Node.js architecture. Check access to an authenticated MongoDB 6+ from both the dashboard and the worker. Use TLS for MongoDB on another machine.
5. Obtain the required secrets from an approved store or from the local administrator. Keep them in the protected files or in the process environment. In Git, chat and the report, record only setting names and verification results.

## 2. First installation

### Application and configuration

Clone into a separate directory outside the root of the managed IIS sites. Within one PowerShell run, check `$LASTEXITCODE` after every native command and stop on failure.

```powershell
$installDir = 'C:\Apps\DeploymentTool'
$releaseSha = '<approved full Git SHA>'
git clone https://github.com/iovigi/DeploymentTool.git $installDir
if ($LASTEXITCODE -ne 0) { throw 'git clone failed' }
Set-Location -LiteralPath $installDir
git checkout --detach $releaseSha
if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
npm.cmd ci --omit=dev
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
```

Create `.env` from the [template](.env.example). Set `MONGODB_URI`, `JWT_SECRET`, `VAULT_KEY` and `PUBLIC_ORIGIN` with the exact HTTPS origin and no trailing slash. Generate separate random values for JWT and Vault. The Vault key is 64 hexadecimal characters and is backed up separately from MongoDB. IIS supplies `PORT` as a named pipe. Keep `AUTH_ALLOW_INSECURE_LOOPBACK=false` in production.

Create a protected `C:\ProgramData\DeploymentTool\worker.env`. Configure the same database and the same `VAULT_KEY`, a separate local `IIS_SITES_ROOT`, the real dashboard site and pool names in `IIS_PROTECTED_SITES` and `IIS_PROTECTED_POOLS`, and `IIS_HEALTH_URL` and `IIS_HEALTH_HOST`. Use a loopback address ending in `/healthz` and a binding that returns HTTP 200 directly. For HTTPS, the name and trusted certificate must match the worker's check. For a local HTTP probe, use a binding restricted to loopback. Leave `ALLOW_IIS_RESTART` and `ALLOW_HOSTS_MANAGEMENT` disabled until these features are explicitly requested. [Full list of settings](README.md#configuration)

### Local telemetry storage (required on install or upgrade)

Before starting the dashboard, create a private durable directory outside the IIS site and release
checkout. Set `TELEMETRY_DB_PATH` in the dashboard's protected `.env` to an absolute local path,
for example `C:\ProgramData\DeploymentTool\telemetry\telemetry.sqlite`. Grant Modify rights
to the **actual DeploymentTool IIS application pool identity** on that directory only, including
its SQLite WAL/SHM files. Do not grant the hosted sites or anonymous users permissions to this
directory. Preserve the directory and its source credentials across updates; do not copy it into
a public web root. Monitor free disk space. Telemetry payloads expire after 30 days; ensure any
backup policy for this database follows the same privacy/retention requirements.

### IIS and Windows service

1. Create a separate IIS site whose physical path is the checkout, with its own pool using **No Managed Code** and **ApplicationPoolIdentity**. Use the included [web.config](web.config) and an HTTPS binding with the real hostname and a trusted certificate. Check for conflicts with existing bindings. Give the pool identity read access to the application and its `.env`. Give write access to the checkout and configuration only to trusted administrators.
2. Create the first super administrator with `npm.cmd run init-admin` from the checkout. Supply `ADMIN_USERNAME` and `ADMIN_PASSWORD` through the protected local process environment. Clear the bootstrap password afterwards. Verify sign-in over HTTPS.
3. Place a trusted WinSW executable in the checkout as `DeploymentTool.Worker.exe` and a copy of the [configuration](scripts/windows/DeploymentTool.Worker.xml) as `DeploymentTool.Worker.xml`. Check the path to `node.exe`, the path to `worker.env` and the log directory. From an administrative PowerShell session, run `& .\DeploymentTool.Worker.exe install` and check the exit code.
4. In Windows Services, assign the dedicated service identity with **Log on as a service**. It needs access to the worker configuration and logs and the rights for the specific IIS operations. Give it write access to the managed root, and give each managed IIS pool only the access it needs to its own directories. Start the service with `Start-Service -Name 'DeploymentToolWorker'` when using the default WinSW ID. Run one worker per database and IIS instance.

## 3. Upgrading an existing installation

1. Record the current commit with `git rev-parse HEAD`. Check `git status --short` and keep local changes. If locally edited files affect the upgrade, first decide how to preserve them.
2. Before the maintenance window, take verifiable backups of MongoDB, the IIS configuration and the local dashboard and worker settings. Keep the Vault key separately and preserve the existing Vault and JWT keys during the upgrade. Download the version in advance with `git fetch origin main`.
3. In the maintenance window, stop submitting new jobs and wait for active deployments and worker jobs to finish. Stop only the DeploymentTool service and its IIS pool, after confirming the pool is dedicated.
4. In the checkout, switch to the approved SHA and install dependencies. Below, `$workerService`, `$dashboardPool` and `$releaseSha` must already hold the confirmed values.

```powershell
$ErrorActionPreference = 'Stop'
Import-Module WebAdministration
Stop-Service -Name $workerService
Stop-WebAppPool -Name $dashboardPool
git checkout --detach $releaseSha
if ($LASTEXITCODE -ne 0) { throw 'git checkout failed' }
npm.cmd ci --omit=dev
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
Start-WebAppPool -Name $dashboardPool
Start-Service -Name $workerService
```

When upgrading from a version before the `superadmin` role, run `npm.cmd run init-admin` with the chosen existing administrator and a new password. Then assign access for the other accounts in **Users**. For a routine upgrade with a working super administrator, skip the bootstrap. [Permissions and upgrades](README.md#users-roles-and-project-access)

## 4. Verify the result

- Check `GET https://<dashboard-host>/healthz` through the real HTTPS address with TLS validation. Expect HTTP 200 and the header `X-DeploymentTool-Health: ready`. Check the same endpoint from the server with the loopback URL and the worker's Host header.
- Check dashboard sign-in and `GET /api/auth/me` with a Bearer token from `POST /api/auth/login`. If MCP is needed, run `tools/list` through `/mcp` with an authorized account. Report the HTTP result without the token or password.
- Check that the Windows service is `Running` and that **Server** shows a fresh sample and a successful local probe. If the status is stale, allow time for the next sample and review the WinSW logs, Windows Event Viewer and the worker settings.
- Finally, report the server, the old and new SHA, the address, the worker state and the verification results. Name the specific step and error if the deployment stopped.

## 5. Rolling back

If the application, sign-in or worker fails after an upgrade, stop only the DeploymentTool worker service and pool. Return the checkout to the recorded previous SHA, run `npm.cmd ci --omit=dev`, start the same pool and service and repeat the checks. Restore IIS or local configuration only for settings that changed. Restoring MongoDB can lose records written after the backup and needs separate approval from the administrator. After an interrupted job, check the state of the affected site before running it again.

## When the task is deploying a project through a running DeploymentTool

Check the registered site, the approved Git commit and the operator's permissions. Use **Sites → Deploy**, `POST /api/deployments` with `siteId` and `gitRef`, or MCP `deploy_site`. Record the returned deployment ID and follow `GET /api/deployments/:id` or MCP `get_deployment` until it reaches a final status. Confirm `success`, the expected `resolvedCommit` and the site's response at its URL. For automatic deployment after CI, see [GitHub Actions triggers](README.md#github-actions-triggers).

### Sites with a release pipeline

If the site has a [release pipeline](README.md#release-pipelines), choose a branch and optionally a commit. In the dashboard use **Sites → Deploy**. Through REST send `{ "siteId", "branch", "commit" }`. Through MCP call `list_site_commits` first, then `deploy_site` with `branch` and `commit`. The worker builds a new release directory, switches IIS, checks health and restores the previous release on failure. In the report, include `resolvedCommit`, `releasePath` and whether `rolledBack` is set.

A local administrator sets up a new site with `npm run pipeline -- new`, `register`, `credential` and `check`. Pipeline files live in `%ProgramData%\DeploymentTool\pipelines` and are not committed to Git, because they contain server-specific paths and steps. From the server console, start a deployment with `npm run pipeline -- deploy --site <name> --branch <branch>`.

## Optional Windows warm-up service

Run one instance on the IIS host for this database. Use Node.js 22.13+ and the same checkout as the dashboard. Run `npm.cmd ci --omit=dev` before starting services. Create a protected `C:\ProgramData\DeploymentTool\warmup.env` containing the same `MONGODB_URI`, `IIS_PROTECTED_SITES`, `IIS_PROTECTED_POOLS` and any enrolled `IIS_LEGACY_SITES`. The process needs read/update on `sites` and read/insert/update on `warmupWorkers`. It needs no Vault key or IIS administrator privileges.

From elevated PowerShell in the checkout, using the trusted WinSW binary from the worker installation, run

```powershell
Copy-Item .\DeploymentTool.Worker.exe .\DeploymentTool.Warmup.exe
Copy-Item .\scripts\windows\DeploymentTool.Warmup.xml .\DeploymentTool.Warmup.xml
.\DeploymentTool.Warmup.exe install
```

Set the service identity in Windows Services to a dedicated low-privilege account with read access to code and configuration, write access to the log directory and Log on as a service. Run `Start-Service DeploymentToolWarmup`. WinSW starts it automatically at boot and restarts it after failures. Stop it before upgrading the checkout. For foreground diagnostics use `npm.cmd run warmup` with the same environment.

In **Sites → Warm-up**, project admins can enable a site and choose 30–86400 seconds between completed checks and the next request (default 300). Monitoring starts disabled. The single worker polls every five seconds when idle. Checks run sequentially, so busy hosts can run late. It uses the first named HTTPS binding, falling back to HTTP if none exists. It connects to loopback with Host and TLS SNI, verifies certificates and never follows redirects. Ensure the registered binding still belongs to this IIS site and accepts loopback. Standard ports are 443 and 80. For other local IIS ports set a comma-separated `WARMUP_PORTS` in warmup.env.

GET / accepts 2xx or 3xx. An optional path such as /health runs after warm-up and becomes the availability check, requiring 2xx. Each request has an eight-second timeout. The dashboard polls every 30 seconds and displays an alert until recovery. The worker is offline after 60 seconds without a heartbeat.

MCP example for `configure_site_warmup` (replace id with the project id from `list_sites`)

```json
{"id":"0123456789abcdef01234567","enabled":true,"intervalSeconds":300,"healthPath":"/health"}
```

Use an empty healthPath for root only. Call `get_warmup_status` with {} for enabled projects or with an id for one project. Verify heartbeat, rssBytes, result and nextAt. To test alerts on staging, configure a path returning 503, wait for the banner and restore the healthy path.
