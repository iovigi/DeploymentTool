# DeploymentTool

Manage IIS sites, Git deployments, application credentials and Windows server health from a web dashboard, REST API or MCP client. The Express application can run inside the IIS instance it manages. A separate Windows service executes jobs and samples server health while IIS is unavailable.

```mermaid
flowchart LR
    UI[Web dashboard] --> API[Express in IIS]
    REST[REST client] --> API
    MCP[MCP client] --> API
    API --> Mongo[(MongoDB)]
    Worker[Windows service] <--> Mongo
    Worker --> IIS[IIS and WAS]
    Worker --> Windows[Windows counters and event logs]
    Worker --> Tasks[Approved Task Scheduler tasks]
    Worker --> Health[Local IIS health endpoint]
```

## Requirements

- 64-bit Node.js 22 or later, Git, and Windows PowerShell 5.1.
- IIS 10 with IIS Management Scripts and Tools. The dashboard's included configuration uses iisnode and IIS URL Rewrite. Match the Node and iisnode bitness.
- MongoDB 6 or later on a service that stays available when IIS restarts. Enable MongoDB authentication and use TLS when traffic crosses hosts.
- An IIS application pool identity for the dashboard and a separate Windows service identity with the permissions required to change IIS, read event logs and write under the managed sites root.
- An HTTPS binding for dashboard and API clients. Limit access to the server management network.

## Set up the dashboard and worker

1. Install dependencies with `npm ci --omit=dev`. Create the IIS dashboard site at the checkout and set its pool to **No Managed Code**. Use a standard IIS application pool identity with read access to the checkout and dashboard environment file. Put the checkout, worker configuration and approval directory outside the managed sites root. Grant write access to worker code and configuration only to trusted local administrators.
2. Copy `.env.example` to `.env` for the dashboard. Configure `MONGODB_URI`, `JWT_SECRET` and `VAULT_KEY`. Use `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` separately for each key. Store a backup of the Vault key separately from MongoDB. Use the same Vault key in the dashboard and worker.
3. Set `ADMIN_PASSWORD` for `npm run init-admin`. Remove the bootstrap password from the environment file after creating the account. On an upgrade, rotate any previous default password and replace the sample JWT secret.
4. Create a dedicated worker environment file such as `C:\ProgramData\DeploymentTool\worker.env`. Set the MongoDB URI, Vault key and worker settings below. Create the managed sites root on a local drive. Give the service account write access, and give individual application pools read access to their own site directories. Put app-writable data outside the checkout directory and scope any additional ACLs to the specific pool.
5. From an elevated Windows PowerShell console, start `npm run worker` once with `$env:DOTENV_CONFIG_PATH` pointing at the worker environment file. Keep it running long enough for **Server** in the dashboard to show a fresh sample and a healthy local probe. To install it as a Windows service, put the WinSW executable and [service configuration](scripts/windows/DeploymentTool.Worker.xml) in the checkout root as `DeploymentTool.Worker.exe` and `DeploymentTool.Worker.xml`. Adjust the executable, environment file and log paths. Run `DeploymentTool.Worker.exe install`, assign the dedicated worker identity in Windows Services and start the service. Treat the IIS management worker as a privileged service. Use one worker per database and IIS server.
6. When the local health probe is working, set `ALLOW_IIS_RESTART=true` in the worker configuration if you want to expose the full restart action. The worker performs a graceful IIS restart and checks WAS, W3SVC and the dashboard's `/healthz`. Other IIS sites and the dashboard are temporarily unavailable during the restart. Job results are available after IIS returns.

### Configuration

| Variable | Used by | Details |
| --- | --- | --- |
| `MONGODB_URI` | Both | Authenticated URI for the shared database. |
| `VAULT_KEY` | Both | Same 64 hex characters. Required for Vault writes and bindings. |
| `JWT_SECRET` | Dashboard | Random secret with at least 32 characters. |
| `JWT_EXPIRES_IN` | Dashboard | Bearer token lifetime. Defaults to `8h`. |
| `GITHUB_WEBHOOK_SECRET` | Dashboard | Shared secret used to verify GitHub Actions webhooks. Leave unset to disable the endpoint. |
| `PUBLIC_ORIGIN` | Dashboard | Exact HTTPS origin allowed for browser-issued MCP requests with an `Origin` header. |
| `IIS_SITES_ROOT` | Worker | Dedicated absolute local directory with no reparse points in its path. |
| `IIS_PROTECTED_SITES`, `IIS_PROTECTED_POOLS` | Worker | Comma-separated IIS names. Include the dashboard site and pool. |
| `IIS_LEGACY_SITES` | Worker | Comma-separated names explicitly enrolled for management during an upgrade. |
| `IIS_HEALTH_URL`, `IIS_HEALTH_HOST` | Worker | Loopback URL ending in `/healthz` and optional IIS Host header. E.g. `http://127.0.0.1:80/healthz` and `deploy.example.com`. Use an IIS binding that serves the health endpoint directly. For HTTPS, the worker validates the certificate. |
| `ALLOW_IIS_RESTART` | Worker | Set to `true` to enable full IIS restart jobs. Defaults to disabled. |
| `GIT_EXECUTABLE` | Both | Trusted Git executable. Prefer its absolute path on Windows. Defaults to `git`. |
| `SCRIPT_APPROVAL_DIR`, `SCRIPT_RUN_AS` | Worker | Local approved script directory and dedicated local standard user, e.g. `SERVERNAME\DeploymentScripts`. Leave unset to disable script execution. |

## Sites and deployments

Use **Sites → New Site** or the corresponding REST or MCP call. The worker creates a dedicated IIS pool and a site with one or more bindings. Use a unique hostname and a locally installed certificate from `LocalMachine\My` for each HTTPS binding. HTTPS uses SNI. The physical path defaults to a generated immediate child of the managed root. For an existing path, keep site files and Git metadata writable only by the worker and administrators.

Choose **No Managed Code** for static sites and applications using installed ASP.NET Core, Node.js or PHP handlers. Choose the appropriate CLR for ASP.NET Framework. The server inventory shows IIS modules, handler mappings runtimes in existing pools and recognizable Windows database and SMTP services. Install or configure the relevant hosting bundle, runtime and handler on Windows first. Provide the application's own IIS configuration in its deployment or prepopulate the site directory. The worker does not install runtimes.

Set a credential-free HTTPS repository URL, then queue a deployment for a branch, tag or commit. Git runs under the service identity, so provision private Git credentials for that account and for the dashboard identity if it needs to list refs. The worker checks out the specific commit in the registered directory, executes any locally approved pre/post tasks, and recycles the site's pool. Build and publish steps can be handled by an approved post-deploy task. Jobs run serially. Removing a site removes its dedicated pool and IIS site configuration and preserves physical files.

For an upgrade, existing site records remain visible. To manage one, enroll its name in `IIS_LEGACY_SITES`, ensure its physical path is an immediate child of the worker root, and verify its IIS pool is dedicated to that site, uses `ApplicationPoolIdentity`, and matches the stored name and path. Bring legacy HTTPS binding definitions up to date with the installed thumbprints. If paths or pools need migration, update IIS and the existing records together during a maintenance window. Previous deployment history remains available, and only jobs queued by the new UI, REST API, or MCP run under the worker.

## GitHub Actions triggers

1. Set the site's Git URL to `https://github.com/OWNER/REPO.git`. Configure private Git credentials for the worker as for manual deployments.
2. Set a random `GITHUB_WEBHOOK_SECRET` in the dashboard environment and restart the dashboard. Use a different value from the JWT secret and Vault key.
3. In the GitHub repository, open **Settings → Webhooks → Add webhook**. Use `https://<dashboard-host>/api/github/webhook` as the payload URL, select `application/json`, paste the same secret and enable the **Workflow runs** event. GitHub must be able to reach that HTTPS endpoint. Restrict external ingress to the webhook path if the dashboard is private.
4. In the site’s **GitHub Actions** panel, add a trigger with the numeric workflow ID, the exact branch and either **Push** or **Manual workflow run**. Find the workflow ID with `gh api repos/OWNER/REPO/actions/workflows --jq '.workflows[] | [.id, .path] | @tsv'`. Choose a workflow that runs all required build and test jobs.
5. Select **Deploy after success** to enable automatic deployment. Leave it clear to track matching runs and their conclusions. Save the triggers, then start a new matching run or redeliver its GitHub webhook. The panel links each run to GitHub and to its deployment logs when applicable.

GitHub delivers requested, in-progress and completed events. Only successful runs from the site's own repository on the configured branch and event can queue an automatic deployment. The worker checks the rule again and verifies the tested SHA is still the remote branch tip before checking it out. A stale run remains visible and its deployment records the reason it stopped. Redelivery of the same run attempt creates at most one deployment per site. A GitHub rerun is a new attempt. This follows the existing Git deployment flow. If the application needs build artifacts, publish from the checked-out commit using a site build step.

Example trigger payload for `PUT /api/sites/:id/github`:

```json
{ "triggers": [{ "workflowId": 12345678, "branch": "main", "event": "push", "enabled": true, "autoDeploy": true }] }
```

## Vault

An admin adds or rotates a database connection string, SMTP credential, or other service secret in **Vault**. The API seals values with AES-256-GCM before putting jobs in MongoDB. List responses expose names and types. In **Sites → Secrets**, attach an entry to a site-specific variable such as `DATABASE_URL`, `SMTP_PASSWORD` or `CONNECTIONSTRINGS__DEFAULT`. Applications read the value from the pool's process environment. Rotation reapplies existing bindings. If a rotation partially fails, the job names affected sites. Reapply it after resolving the reported problem.

IIS needs the actual value at runtime, so protect `applicationHost.config`, IIS configuration history and their backups with the same care as other server secrets. Scope each database or service credential to the site and its required permissions.

## Approved PowerShell

Admins can submit PowerShell text through **Scripts**, `POST /api/scripts/run` or MCP `run_powershell`. The job returns the SHA-256 used to authorize the exact text, with UTF-8 BOM and CRLF normalized. A local Windows admin reviews the script and registers it from a trusted file:

```powershell
.\scripts\windows\approve-script.ps1 -ScriptPath C:\Review\SiteMaintenance.ps1 `
  -ApprovalDirectory C:\ProgramData\DeploymentTool\ApprovedScripts `
  -RunAs 'SERVERNAME\DeploymentScripts'
```

Create the account as a local standard user with **Log on as a batch job** and access only to files or services needed by the script. Grant it read access to the approval directory. The approval helper asks for the account password locally to register the S4U task. The worker needs no account password and Task Scheduler does not retain it for S4U. Keep that directory and scheduled task definitions writable by local administrators only. Have the service owner review referenced programs, files and arguments as well as the PowerShell itself. The worker runs the verified task at limited privilege via Task Scheduler with a 45-second limit and no caller-provided arguments. A submission without a matching approved file and task fails. Use the returned job result for Task Scheduler status. For script-specific diagnostics, the approved script can write to a local log with a scoped ACL. Legacy batch scripts remain available as saved text. Convert them to approved PowerShell tasks for execution.

## Server monitoring

**Server** shows sample freshness, IIS site and service state, management HTTP health, available disk and RAM, CPU utilization, and top processes by CPU, RAM and data I/O. Admins can also see recent critical, error and warning events from the Windows System and Application logs. The worker samples every 30 seconds. **Worker jobs** shows persisted results even after the dashboard or its application pool restarts. If the worker is interrupted mid-job, it marks the interrupted job failed on startup so you can inspect the actual IIS state before retrying.

## REST API

Use `Authorization: Bearer <token>` from `POST /api/auth/login`. `GET /healthz` is a public readiness endpoint for the dashboard and MongoDB. Queued requests return HTTP 202 and a record ID. Admins can read worker jobs through the management API. Operators can view sites and server health and queue Git deployments to registered sites.

| Method | Path | Purpose |
| --- | --- | --- |
| GET / POST | `/api/sites` | List registered sites / queue site creation (admin). |
| GET / PUT / DELETE | `/api/sites/:id` | Read site / queue update or removal (admin). |
| GET | `/api/sites/:id/refs` | List Git branches and tags. |
| GET / PUT | `/api/sites/:id/github` | Read triggers and recent GitHub Actions runs / replace site triggers (admin). |
| POST | `/api/github/webhook` | Receive signed GitHub workflow run events. Uses GitHub HMAC instead of JWT. |
| PUT | `/api/sites/:id/secrets` | Admin. Set `{ "environment": "DATABASE_URL", "secret": "orders-db" }`. Use `"secret": null` to detach. |
| GET / POST | `/api/deployments` | Deployment history / queue `{ "siteId": "...", "gitRef": "main" }`. |
| GET | `/api/deployments/:id`, `/api/deployments/:id/stream` | Result or SSE logs with a bearer header. |
| GET / POST | `/api/management/vault` | Admin. List metadata / queue `{ "name": "orders-db", "kind": "database", "value": "..." }`. |
| GET | `/api/management/server` | Read a server snapshot. |
| POST | `/api/management/iis/restart` | Admin. Queue restart with `{ "confirm": true }`. |
| GET | `/api/management/operations`, `/api/management/operations/:id` | Admin. Job history or individual status. |
| GET / POST | `/api/scripts` | Admin. List and save script templates. |
| GET / PUT / DELETE | `/api/scripts/:id` | Admin. Read, update or delete a template. |
| POST | `/api/scripts/run` | Admin. Queue `{ "type": "powershell", "content": "..." }`. |
| GET / POST | `/api/users` | Admin. List or create users. |
| PUT / DELETE | `/api/users/:id` | Admin. Update or delete a user. |
| GET / PUT | `/api/auth/me`, `/api/auth/change-password` | Read current user / change own password. |

Example site creation body:

```json
{
  "name": "Orders",
  "runtime": "unmanaged",
  "bindings": [{ "protocol": "http", "port": 80, "hostname": "orders.example.com" }],
  "gitRepo": "https://github.com/example/orders.git",
  "gitBranch": "main"
}
```

## MCP

Connect a Streamable HTTP MCP client to `https://<dashboard-host>/mcp` using the same bearer header as the REST API. The transport uses stateless HTTP POST. Obtain and renew the JWT through the login endpoint. Tool discovery is role-aware.

- **Read and deploy** — `list_sites`, `server_status`, `deploy_site`, `get_deployment`, `get_github_actions`.
- **Admin** — `create_site`, `update_site`, `delete_site`, `list_vault`, `bind_vault_secret`, `restart_iis`, `run_powershell`, `list_operations`, `get_operation`, `set_github_triggers`.

Put new secret values into Vault through the UI or REST API. Give the MCP client the entry name to attach. For site setup with an MCP client, call `create_site`, read its result with `get_operation` to get the site ID, then call `bind_vault_secret` and `deploy_site` as needed.

## Development and verification

Run the dashboard with `npm start`. The Windows worker starts with `npm run worker`. Run `npm test` for input and encryption regressions. Set `DT_TEST_MONGO_URI` to a test MongoDB instance with permission to create and drop a temporary database to include the REST, MCP and queue integration test. Verify the IIS and Task Scheduler operations on a Windows Server with the matching IIS modules before enabling production restart and script execution.

The Windows smoke test provisions a disposable IIS site, checks HTTP and HTTPS, applies a fixture secret, restarts IIS on the test runner and executes an approved task under a local standard account. Run it through GitHub Actions or with `powershell -File test/windows-smoke.ps1` on an isolated Windows Server.
