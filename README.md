# DeploymentTool

Manage IIS sites, Git deployments, application credentials, Cloudflare DNS, hMailServer, the Windows hosts file and server health from a web dashboard, REST API or MCP client. The Express application can run inside the IIS instance it manages. A separate Windows service executes jobs and samples server health while IIS is unavailable.

```mermaid
flowchart LR
    UI[Web dashboard] --> API[Express in IIS]
    REST[REST client] --> API
    MCP[MCP client] --> API
    API --> Mongo[(MongoDB)]
    API --> Cloudflare[Cloudflare DNS API]
    Worker[Windows service] <--> Mongo
    Worker --> IIS[IIS and WAS]
    Worker --> Mail[hMailServer]
    Worker --> Hosts[Windows hosts file]
    Worker --> Windows[Windows counters and event logs]
    Worker --> Tasks[Approved Task Scheduler tasks]
    Worker --> Health[Local IIS health endpoint]
```

## Requirements

- 64-bit Node.js 22.13 or later, Git, and Windows PowerShell 5.1.
- IIS 10 with IIS Management Scripts and Tools. The dashboard's included configuration uses iisnode and IIS URL Rewrite. Match the Node and iisnode bitness.
- MongoDB 6 or later on a service that stays available when IIS restarts. Enable MongoDB authentication and use TLS when traffic crosses hosts.
- An IIS application pool identity for the dashboard and a separate Windows service identity with the permissions required to change IIS, read event logs and write under the managed sites root.
- An HTTPS binding for dashboard and API clients. Limit access to the server management network.

## Set up the dashboard and worker

For a first installation, an upgrade, or a rollback on Windows Server, follow the [deployment runbook for Claude Code](deploy.md).

1. Install dependencies with `npm ci --omit=dev`. Create the IIS dashboard site at the checkout and set its pool to **No Managed Code**. Use a standard IIS application pool identity with read access to the checkout and dashboard environment file. Put the checkout, worker configuration and approval directory outside the managed sites root. Grant write access to worker code and configuration only to trusted local administrators.
2. Copy `.env.example` to `.env` for the dashboard. Configure `MONGODB_URI`, `JWT_SECRET` and `VAULT_KEY`. Use `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` separately for each key. Store a backup of the Vault key separately from MongoDB. Use the same Vault key in the dashboard and worker.
3. Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` for `npm run init-admin` to create the first super administrator. Remove the bootstrap password from the environment file after creating the account. On an upgrade, rotate any previous default password and replace the sample JWT secret.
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
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | Dashboard and worker | GitHub OAuth App for [Connect GitHub](#connect-github) under Vault. The dashboard needs `PUBLIC_ORIGIN`; the worker uses them to renew expiring tokens. |
| `PUBLIC_ORIGIN` | Dashboard | Canonical HTTPS origin without a trailing slash. Used by browser sign-in and cross-site request protection. When blank, dashboard requests use the HTTPS request host. Browser-origin MCP requests require an explicit value. |
| `AUTH_ALLOW_INSECURE_LOOPBACK` | Dashboard | Local non-production development only. Set to `true` and visit `http://127.0.0.1:3000`. Numeric-port listeners bind to loopback in this mode. |
| `AUTH_TRUST_PROXY` | Dashboard | Optional IP address or comma-separated CIDRs for a trusted TCP reverse proxy that overwrites forwarded client addresses. Leave unset for direct connections and standard iisnode named-pipe hosting. |
| `IIS_SITES_ROOT` | Worker | Dedicated absolute local directory with no reparse points in its path. |
| `IIS_PROTECTED_SITES`, `IIS_PROTECTED_POOLS` | Worker | Comma-separated IIS names. Include the dashboard site and pool. |
| `IIS_IMPORT_ROOTS` | Worker | Optional semicolon-separated additional local site roots, e.g. `D:\inetpub;E:\WebSites`. Only used for managed imports. |
| `IIS_IMPORT_ANY_PATH` | Worker | Optional. `true` lets managed imports keep any local folder IIS already serves the site from, except Windows, Program Files and ProgramData folders. Default `false`. New sites still use `IIS_SITES_ROOT`. |
| `IIS_LEGACY_SITES` | Worker | Comma-separated names explicitly enrolled for management during an upgrade. |
| `IIS_HEALTH_URL`, `IIS_HEALTH_HOST` | Worker | Loopback URL ending in `/healthz` and optional IIS Host header. E.g. `http://127.0.0.1:80/healthz` and `deploy.example.com`. Use an IIS binding that serves the health endpoint directly. For HTTPS, the worker validates the certificate. |
| `ALLOW_IIS_RESTART` | Worker | Set to `true` to enable full IIS restart jobs. Defaults to disabled. |
| `GIT_EXECUTABLE` | Both | Trusted Git executable. Prefer its absolute path on Windows. Defaults to `git`. |
| `SCRIPT_APPROVAL_DIR`, `SCRIPT_RUN_AS` | Worker | Local approved script directory and dedicated local standard user, e.g. `SERVERNAME\DeploymentScripts`. Leave unset to disable script execution. |
| `PUBLIC_SERVER_IP` | Dashboard | Optional public IPv4 or IPv6 address used to prefill DNS drafts. |
| `HMAILSERVER_ADMIN_PASSWORD` | Worker | Local hMailServer administrator password. Keep it in the protected worker environment file. |
| `HMAILSERVER_COM_BITS` | Worker | Windows PowerShell bitness for hMailServer COM. Defaults to `64`. Set to `32` for a 32-bit installation. |
| `DKIM_KEY_DIR` | Worker | Folder for DKIM private keys generated for hMailServer domains. Defaults to `%ProgramData%\DeploymentTool\dkim`. The worker restricts it to SYSTEM, Administrators and the hMailServer service account (detected from the service, or `DKIM_KEY_READER`). |
| `ALLOW_HOSTS_MANAGEMENT` | Worker | Set to `true` to enable Windows hosts file reads and edits through the worker. |
| `PIPELINES_DIR` | Worker | Local directory of [release pipeline](#release-pipelines) files. Defaults to `%ProgramData%\DeploymentTool\pipelines`. Writable only by SYSTEM and Administrators. |
| `PIPELINE_WORK_DIR` | Worker | Git mirrors and temporary archives for release pipelines. Defaults to `%ProgramData%\DeploymentTool\work`. |

## Dashboard and authentication

The responsive dashboard shows IIS readiness and worker freshness, recent deployments, CPU and available RAM. The navigation groups delivery, infrastructure and administration. Keyboard users can open dialogs and dismiss them with Escape.

Browser sign-in creates an eight-hour server-side session, stored as a digest in MongoDB. The browser receives an `HttpOnly`, `Secure`, `SameSite=Strict` cookie on the dashboard host. Browser sign-out revokes that session. A same-origin header and origin check protect browser writes. Styles and scripts are served from the application, and the Content Security Policy restricts scripts and styles to its own origin and prevents framing.

Set `PUBLIC_ORIGIN` to the exact external HTTPS origin if IIS or a gateway changes the request host. Serve dashboard and API credentials over HTTPS at IIS or at the trusted gateway. The worker may still probe `/healthz` through a loopback binding. For a local Node.js process, opt in to development HTTP with `AUTH_ALLOW_INSECURE_LOOPBACK=true`.

The login endpoints share MongoDB rate limits across dashboard processes. Each 15-minute window permits 5 attempts per username and client address, 20 per username across addresses, and 60 per client address. With iisnode named pipes, requests without a client address share the address bucket. Rate-limited responses include `Retry-After`. New and reset passwords require at least 14 characters and accept at most 72 UTF-8 bytes. Use **Change password** below the account menu to update your password.

REST and MCP clients get a Bearer token from `POST /api/auth/login`. Password changes, role changes, project grant changes and account activation changes invalidate existing browser sessions and API tokens for that user. On upgrade, sign in again in the browser and obtain fresh API tokens, as older tokens predate versioning. If an older account used a password over the byte limit, reset it through **Users** or the local `npm run init-admin` bootstrap for an administrator.

## Users, roles and project access

A registered IIS site is the project boundary. In **Users → Edit**, a super administrator assigns a role and chooses individual projects or **All current and future projects**. Ordinary accounts start without access to any projects and receive only the permissions allowed by their role.

| Role | Permissions |
| --- | --- |
| Super admin (`superadmin`) | Every project, user and system-wide tool. Manages user roles and project grants. |
| Project admin (`admin`) | View and deploy assigned projects, and manage GitHub Actions triggers for them. |
| Operator (`operator`) | View and deploy assigned projects. |
| Viewer (`viewer`) | View assigned projects, deployment history and logs. |

The all-projects grant extends project scope and preserves the user's role. User administration, IIS provisioning and imports, server metrics, worker jobs, Vault, DNS, mail, hosts and approved PowerShell remain super administrator functions. Project scope applies to the dashboard, direct REST requests, deployment log streams and MCP tools.

**Upgrade from the earlier `admin` and `operator` roles.** After updating the installation, run `npm run init-admin` locally with the chosen existing administrator's `ADMIN_USERNAME` and a new `ADMIN_PASSWORD`. This promotes that account to `superadmin`, activates it and revokes older sessions. Then assign project permissions to existing users. Earlier administrator and operator accounts have no project grants by default. Super administrator provisioning uses the local bootstrap command. Ordinary accounts can be managed through **Users** or the user REST API.

For user creation or updates, the super administrator can set `role`, `projectIds` with registered site IDs, and `allProjects`. Updating project grants invalidates that user's existing browser sessions and Bearer tokens. The user signs in again to continue.

## Sites and deployments

Use **Sites → New Site** or the corresponding REST or MCP call. The worker creates a dedicated IIS pool and a site with one or more bindings. Use a unique hostname and a locally installed certificate from `LocalMachine\My` for each HTTPS binding. HTTPS uses SNI. The physical path defaults to a generated immediate child of the managed root. For an existing path, keep site files and Git metadata writable only by the worker and administrators.

Choose **No Managed Code** for static sites and applications using installed ASP.NET Core, Node.js or PHP handlers. Choose the appropriate CLR for ASP.NET Framework. The server inventory shows IIS modules, handler mappings runtimes in existing pools and recognizable Windows database and SMTP services. Install or configure the relevant hosting bundle, runtime and handler on Windows first. Provide the application's own IIS configuration in its deployment or prepopulate the site directory. The worker does not install runtimes.

Set a credential-free HTTPS repository URL, then queue a deployment for a branch, tag or commit. Git runs under the service identity, so provision private Git credentials for that account and for the dashboard identity if it needs to list refs. The worker checks out the specific commit in the registered directory, executes any locally approved pre/post tasks, and recycles the site's pool. Build and publish steps can be handled by an approved post-deploy task. Jobs run serially. Removing a site removes its dedicated pool and IIS site configuration and preserves physical files.

For an upgrade, existing site records remain visible. To manage one, enroll its name in `IIS_LEGACY_SITES`, ensure its physical path is an immediate child of the worker root, and verify its IIS pool is dedicated to that site, uses `ApplicationPoolIdentity`, and matches the stored name and path. Bring legacy HTTPS binding definitions up to date with the installed thumbprints. If paths or pools need migration, update IIS and the existing records together during a maintenance window. Previous deployment history remains available, and only jobs queued by the new UI, REST API, or MCP run under the worker.

## Release pipelines

A release pipeline delivers a site from Git to IIS with a full build, the way you would deploy it by hand as an administrator, and keeps the previous release ready for rollback. Choose the site, a branch and optionally a commit in **Sites → Deploy**, through REST or through MCP. The worker then:

1. Fetches the branch into a bare mirror under `PIPELINE_WORK_DIR` and checks that the selected commit is on that branch (the branch tip when no commit is given).
2. Exports the commit with `git archive` into a new `<baseDir>\releases\<yyyyMMdd-HHmmss>-<sha>` directory. Git metadata never reaches the site. Files listed in `forbiddenFiles` (for example `.env`) stop the deployment. Then copies the persistent `files` (for example `.env.local` from `baseDir\shared`) into the release, so the build sees them.
3. Optionally copies reusable folders such as `node_modules` from the serving release when the listed inputs (`package-lock.json`) are byte-identical, and skips the matching install step.
4. Runs the build `steps` in the release with the worker's identity. With `environment.fromAppPool` the steps receive the site pool's environment variables, so builds and migrations use the same configuration as the running site. The worker's own settings are never passed to steps. Step output streams to the deployment log with secret-looking values masked.
5. Checks `requiredFiles`, links `shared` folders (persistent data such as uploads, kept outside releases) with directory junctions, grants the pool identity read access to the release and modify access to `writable` folders.
6. When the pipeline lists `services` (NSSM-hosted Windows services such as an API or queue workers), stops them, runs the `migrate` steps (for example database migrations), points each service's program and working folder at the new release and starts them again. Without services, `migrate` steps simply run here.
7. Switches the site's root physical path to the release (or its `serve` subfolder) and recycles the pool. Only this site's root path changes. Bindings, other virtual directories and filtering stay as configured.
8. Waits for the `health` URL, requested through the local IIS `address` with the real host name, any configured `headers` and certificate validation, then runs the `verify` steps. If either fails, the services go back to the program and folder they ran before, the previous path is restored and checked again, and the deployment is marked failed and rolled back. A failure after the services stopped but before the switch restores the services the same way.
9. Records the new path on the site and removes old releases beyond `keepReleases`. The serving and previous releases are always kept. Shared junctions are unlinked before a release is deleted, so persistent data is never removed. The same cleanup also runs before each build, together with removal of releases left by failed or interrupted deployments, and a rolled-back release is deleted once the previous one is healthy again.

Deployments run in their own worker lane, one at a time, so branch listings and other jobs keep working during a long build. A failed build before the switch removes its unfinished release and leaves the site untouched.

### Security model

Pipeline steps run with the worker service identity, which typically administers IIS. A pipeline file is therefore the local administrator's enrollment of a site, comparable to approving a script. Pipelines exist only as JSON files in `PIPELINES_DIR`, writable by SYSTEM and Administrators. Dashboard, REST and MCP users cannot create or edit them: they see the repository, allowed branches and step names, and can deploy an allowed branch and commit within their project scope and role (operator or higher). The build itself runs code from the repository, such as npm scripts, so restrict `branches` to the branches whose authors you trust with the server. A pipeline also works for sites registered in inventory-only mode. It never edits their IIS configuration other than the root path and pool recycle. Protected sites and pools are refused.

### Set up a pipeline

From an elevated PowerShell in the DeploymentTool checkout on the worker machine:

```powershell
npm run pipeline -- templates                       # nextjs-iisnode, node-iisnode, static-site, dotnet-publish
npm run pipeline -- new --template nextjs-iisnode --site "shop.example.com" `
  --repo https://github.com/example/shop.git --host shop.example.com --base C:\Sites\shop --credential github-example
# For a private repository, use Vault → Connect GitHub in the dashboard (see below), or pipe a token:
Get-Content C:\Secure\token.txt | npm run pipeline -- credential --name github-example
npm run pipeline -- register --site "shop.example.com"   # if the IIS site is not registered yet
npm run pipeline -- check                                 # validates files, IIS site, registration and credential
npm run pipeline -- deploy --site "shop.example.com" --branch main   # or use the dashboard / MCP
```

The IIS site and its dedicated pool must exist. Create one under **Sites → New Site** or in IIS. Review the generated file before the first deployment. The worker re-reads it for every deployment and publishes a summary to the dashboard every 30 seconds. To retire a pipeline, delete its file. Existing releases stay on disk.

### Connect GitHub

A super admin can sign in to GitHub from the dashboard instead of copying a token. The resulting OAuth token is sealed into a Vault entry that pipelines reference with `"credential"`.

1. On GitHub, open **Settings → Developer settings → OAuth Apps → New OAuth App** (or the same page in an organization's settings). Set the homepage to `PUBLIC_ORIGIN` and the callback URL to `<PUBLIC_ORIGIN>/?github=oauth`. If the app has user token expiration enabled, GitHub issues 8-hour tokens with a refresh token; the worker renews them automatically.
2. Put `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET` in the dashboard `.env` and in `worker.env`, then recycle the dashboard pool and restart the worker service.
3. Open **Vault**. The **GitHub accounts** panel lists Git credentials that pipelines reference but the Vault lacks. Enter that name (or leave it empty for `github-<login>`), click **Connect GitHub** and approve access. For organization repositories, grant the organization on the GitHub consent screen, or have an owner approve the app.

The app requests the `repo` scope, which GitHub requires for reading private repositories. The sign-in uses PKCE and a single-use state bound to the signed-in user, and it can only start and finish in a browser session; Bearer and MCP tokens are refused. A GitHub sign-in never overwrites a database or SMTP secret, or a secret bound into a site's environment. **Disconnect** refuses while a pipeline still uses the entry; otherwise it revokes the grant at GitHub and deletes the entry.

The CLI reads `DOTENV_CONFIG_PATH` or `%ProgramData%\DeploymentTool\worker.env` for the database and Vault key.

### Pipeline file reference

```json
{
  "site": "shop.example.com",                       // IIS site name
  "repository": "https://github.com/example/shop.git",
  "credential": "github-example",                  // optional Vault entry: token or user:token
  "defaultBranch": "main",
  "branches": ["main", "release/*"],               // "*" allows any branch; * matches within one path segment
  "baseDir": "C:\\Sites\\shop",                    // releases go to baseDir\releases
  "serve": "",                                     // subfolder of the release IIS serves, e.g. "dist" or "publish"
  "link": "",                                      // optional junction baseDir\<link> pointed at the release on activation
  "keepReleases": 3,
  "cleanup": [".next/cache/webpack"],              // build-only output deleted from each release after the build
  "shared": [{ "path": "public/uploads", "target": "data/uploads" }],   // junction release\path -> baseDir\target
  "files": [{ "path": ".env.local", "source": "shared/.env.local" }],   // copied into each release before the build
                                                   // "private": true -> readable only by Administrators, SYSTEM and the service accounts
  "writable": [".next/cache"],
  "forbiddenFiles": [".env", ".env.local"],
  "requiredFiles": ["server.js", "web.config"],
  "reuse": [{ "path": "node_modules", "whenUnchanged": ["package-lock.json"] }],
  "environment": { "fromAppPool": true, "variables": { "NODE_OPTIONS": "--max-old-space-size=2048" } },
  "steps": [
    { "name": "Install", "run": "npm.cmd", "args": ["ci"], "skipIfReused": "node_modules", "timeoutMinutes": 30 },
    { "name": "Back up database", "powershell": "shop-backup.ps1", "args": ["{release}"] },
    { "name": "Build", "run": "npm.cmd", "args": ["run", "build"], "timeoutMinutes": 45 }
  ],
  "services": [{ "name": "shop-api", "application": ".venv/Scripts/python.exe", "directory": "" }],   // NSSM services
  "migrate": [{ "name": "Migrate", "run": "{release}\.venv\Scripts\python.exe", "args": ["-m", "alembic", "upgrade", "head"] }],
  "health": { "url": "https://shop.example.com/api/health", "address": "127.0.0.1", "status": 200, "contains": "\"ok\":true",
              "headers": { "X-Forwarded-Proto": "https" }, "timeoutSeconds": 180 },
  "verify": [{ "name": "Smoke test", "run": "node.exe", "args": ["scripts/smoke.mjs", "127.0.0.1"] }],
  "rollbackOnFailure": true
}
```

(Comments are for illustration. Pipeline files are plain JSON.)

- **Onboarding a running site.** `shared` and `files` entries have `"seed": true` by default. On the first deployment of a site that IIS still serves from a checkout, a missing `files` source is copied once from the live site, and an empty `shared` target is filled once from the live site's folder just before the switch. Later deployments use only what is stored under `baseDir`; edit `baseDir\shared\…` to change a setting. Set `"seed": false` to require the data to be placed by hand. If the repository itself contains files in a `shared` folder (for example one committed image in `public/uploads`), they are added to shared storage when missing; existing shared files are never overwritten.
- `run` is an executable name resolved through `Path`, or an absolute path. Arguments are passed without a shell. `.cmd` and `.bat` programs run through `cmd.exe` and refuse arguments containing quotes or `%`. `powershell` runs a `.ps1` file from `PIPELINES_DIR`. Steps run in the release root unless `cwd` names a subfolder.
- Placeholders in `args`, `env` values and `environment.variables`: `{release}`, `{baseDir}`, `{commit}`, `{sha7}`, `{branch}`, `{site}`, `{timestamp}`, `{previousRelease}`, `{pipelinesDir}`. Steps also receive `DT_RELEASE`, `DT_COMMIT`, `DT_BRANCH`, `DT_SITE`, `DT_BASE_DIR` and `DT_PREVIOUS_RELEASE`.
- Each step has a timeout (default 30, maximum 180 minutes). On timeout the worker ends the step's process tree.
- **Services.** Each entry names an existing Windows service hosted by [NSSM](https://nssm.cc). `application` and `directory` are paths inside the release; a deployment changes only the service's NSSM `Application` and `AppDirectory` values, so its arguments, environment, log files, start mode and account stay as configured. Services running as LocalSystem are refused: give each one its own account first, for example a virtual account (`sc.exe config <name> obj= "NT SERVICE\<name>"`), and grant it what the program needs outside the release (data and log folders, the Python or Node installation). The service accounts get read access to every release and to its `private` files. `stopTimeoutSeconds` (default 120) and `startTimeoutSeconds` (default 60) bound each stop and start; a service that stops again within 5 seconds of starting fails the deployment.
- **Release link.** Some registrations name a fixed path rather than a release folder, such as an IIS FastCGI application (a server-wide setting whose change recycles every site) or a service started through a stable path. Set `link` to a folder name such as `current`: the activation points the directory junction `baseDir\<link>` at the new release root together with the IIS switch, and a rollback points it back (or removes it if it did not exist). The release it pointed to before is kept by cleanup. An existing `baseDir\<link>` must already be a junction, and a deployment stops if it changed outside DeploymentTool.
- **Migrate steps** run while the services are stopped and the old release still serves the site. A rollback does not undo them, so every migration must keep working with the previous release (add columns and tables first, remove them in a later release).
- `health.headers` adds request headers such as `X-Forwarded-Proto: https` for sites that redirect plain HTTP unless a proxy marks the request as HTTPS. `Host` and connection headers cannot be overridden.
- To move an existing in-place site to releases, create its pipeline with a `baseDir` next to the current folder. The first deployment builds a release, switches IIS to it and keeps the old folder as the rollback target. It is never deleted by cleanup.

## Import an existing IIS site

1. Open **Sites → Import IIS sites**. Enter the Windows worker machine's name, its fully qualified name or an IP assigned to one of its network interfaces. Use `localhost` to select that worker's IIS. The worker checks the machine name and local interface addresses before scanning IIS. Each DeploymentTool installation manages the IIS instance on its worker. For a different Windows server, run a worker from a separate DeploymentTool installation on that server.
2. Scan and review the site names, state, physical paths and management eligibility. Select up to 50 sites per import. The worker recognizes local drive paths and resolves Windows variables in paths such as `%SystemDrive%\inetpub\wwwroot` on Windows. Already registered sites are left in place. If an IIS site changes between preview and import, scan it again.
3. Leave **Allow management for eligible sites** clear to register sites for inventory only. Select it to enable editing, Vault bindings and deploys on eligible sites. Every imported site keeps its existing IIS configuration, application pool and files. **Import details** shows its original bindings and IIS identity. **Remove registration** removes its DeploymentTool record and keeps the site and pool in IIS.
4. Eligible sites require a dedicated pool using `ApplicationPoolIdentity`, a supported HTTP/HTTPS binding configuration and a plain directory directly under `IIS_SITES_ROOT` or a configured `IIS_IMPORT_ROOTS` directory. With `IIS_IMPORT_ANY_PATH=true`, the folder IIS already uses qualifies wherever it is, outside the Windows, Program Files and ProgramData folders. Include only roots whose site files and Git metadata are writable by the worker and trusted administrators. Protected sites, shared pools, additional applications, specific-IP bindings, and paths outside the configured roots remain view only.

For REST, queue `POST /api/sites/import/preview` with `{ "server": "web01", "offset": 0 }` and fetch the job result from `GET /api/management/operations/:id`. Pass the selected `id` and `revision` values from the preview's `sites` array to `POST /api/sites/import` as `{ "server": "web01", "manageEligible": true, "sites": [...] }`. Super admins can also use MCP `preview_iis_import` and `import_iis_sites`.

## GitHub Actions triggers

**Automatic deployment is off by default.** Each rule watches one workflow. For several required checks, choose a workflow that runs all of them. Separate rules fire independently.

1. For a release pipeline, wait for the worker to publish its definition. The dashboard uses its repository and allowed branches, including for IIS inventory imports enrolled in a pipeline. For classic checkouts, set the site's Git URL to `https://github.com/OWNER/REPO.git`. Configure private Git credentials for the worker as for manual deployments.
2. Set a random `GITHUB_WEBHOOK_SECRET` in the dashboard environment and restart the dashboard. Use a different value from the JWT secret and Vault key.
3. In the GitHub repository, open **Settings → Webhooks → Add webhook**. Use `https://<dashboard-host>/api/github/webhook` as the payload URL, select `application/json`, paste the same secret and enable the **Workflow runs** event. GitHub must be able to reach that HTTPS endpoint. Restrict external ingress to the webhook path if the dashboard is private.
4. In the site’s **GitHub Actions** panel, add a trigger with the numeric workflow ID, the exact branch and either **Push** or **Manual workflow run**. Find the workflow ID with `gh api repos/OWNER/REPO/actions/workflows --jq '.workflows[] | [.id, .path] | @tsv'`. Choose a workflow that runs all required build and test jobs.
5. Select **Deploy after success** to enable automatic deployment. Leave it clear to track matching runs and their conclusions. Save the triggers, then start a new matching run or redeliver its GitHub webhook. The panel links each run to GitHub and to its deployment logs when applicable.

GitHub delivers requested, in-progress and completed events. Only successful runs from the site's own repository on the configured branch and event can queue an automatic deployment. The worker checks the rule again and verifies the tested SHA is still the remote branch tip before checking it out. A stale run remains visible and its deployment records the reason it stopped. Redelivery of the same run attempt creates at most one deployment per site. A GitHub rerun is a new attempt. This follows the existing Git deployment flow. If the application needs build artifacts, publish from the checked-out commit using a site build step.

For release pipelines, the worker checks the current rule, pipeline file name, repository, branch policy and fetched branch tip before building. It deploys the exact tested commit. If you add, remove or rename a pipeline, review and save the rules again. Update the worker before enabling triggers.

### Configure through MCP

A project admin with access to the site can call `get_github_actions` with `{"id":"SITE_ID"}` to check the repository, pipeline, allowed branches, webhook secret status, rules and recent runs. Use `set_github_triggers` to **replace the entire list**. Preserve any other rules you want to keep. This example opts in to deployment after a successful push workflow on `main`.

```json
{ "id": "SITE_ID", "triggers": [{ "workflowId": 12345678, "autoDeploy": true }] }
```

Omit `autoDeploy` or set it to `false` for monitoring only. Branch and event default to `main` and `push`. Set `enabled: false` to pause a rule, or send an empty list to remove all rules. Call `get_github_actions` again to see the run and its deployment ID.

Equivalent REST body for `POST /api/sites/:id/github` (also accepts `PUT`):

```json
{ "triggers": [{ "workflowId": 12345678, "branch": "main", "event": "push", "enabled": true, "autoDeploy": true }] }
```

## Cloudflare DNS and IIS hostnames

1. Set `PUBLIC_ORIGIN` to the dashboard's exact HTTPS origin. As a super administrator, open **DNS → Connect Cloudflare**, sign in on Cloudflare, and approve the requested Zone Read and DNS permissions for the appropriate account. DeploymentTool uses OAuth through the [official Cloudflare API MCP server](https://github.com/cloudflare/mcp). It encrypts the access and refresh tokens with `VAULT_KEY` and refreshes the connection as needed. If Cloudflare revokes or expires access, choose **Reconnect with Cloudflare**. **Use API token** is available for a manually issued token scoped to the intended zones. **Disconnect** removes the saved connection from DeploymentTool.
2. Select a zone. Add, edit and delete records with the normal name, type, content, TTL, priority and proxy fields. Use **Advanced fields** for record-specific `data` such as SRV, CAA or HTTPS/SVCB fields, plus optional `settings`, `tags` and `comment`. Available record types and constraints come from Cloudflare.
3. Use **IIS / SMTP setup → IIS website** to preview an A or AAAA record with the server's public address. Save the draft to Cloudflare and choose **Add IIS binding** to queue the hostname on an existing managed site. The two actions have separate results. Adding a hostname preserves existing IIS bindings. For HTTPS, provide the thumbprint of a matching certificate in `LocalMachine\My`. For a proxied HTTPS site, use Cloudflare **Full (strict)**.
4. Behind NAT, direct TCP 80 and 443 to the Windows IIS machine. The public DNS address can differ from the interface address used by IIS. The worker adds an IIS hostname binding on all available local addresses, with SNI for HTTPS.

## Tenant hostnames (custom domains and platform subdomains)

A multi-tenant site (for example EZ-Waiter, where each restaurant has `name.ez-waiter.eu` or its own `restaurant.bg`) can route verified tenant hostnames to its existing IIS site. Every hostname gets an exact HTTP binding and an SNI HTTPS binding with its own Let's Encrypt certificate. No catch-all or wildcard binding is ever added, other sites are never touched, and IIS is not restarted. The application receives the original `Host` header and decides which tenant it belongs to.

1. A super admin enables it per site with `PUT /api/sites/:id/hostname-policy` (or MCP `set_site_hostname_policy`): `enabled`, `platformDomain`, optional `cloudflareZoneId` (the platform's zone; DeploymentTool then creates and deletes a proxied CNAME for each platform subdomain), `originAddress` (public IPv4 for custom domain A records), `verificationPrefix` (default `_dt-verify`), `reservedLabels`, `allowCustomDomains` and `maxHostnames`.
2. A project admin of the site (a person or the application's own DeploymentTool account) registers a hostname: `POST /api/sites/:id/hostnames {"hostname":"restaurant.bg"}`. Registration is idempotent and returns the records to publish. A custom domain needs the TXT record `<verificationPrefix>.<hostname>` = `dt-verify=<token>` and an A record to `originAddress` (DNS-only, or proxied in the owner's own Cloudflare zone with SSL mode Full (strict)). A platform subdomain needs no proof: one label under `platformDomain`, never a reserved label (`www`, `api`, `admin`, `connect`, `mail`… plus the site's list).
3. `POST /api/sites/:id/hostnames/:hostname/activate` queues the worker job. It re-checks the TXT record through public resolvers (`HOSTNAME_DNS_RESOLVERS`, default `1.1.1.1,8.8.8.8`), waits until the name resolves publicly, refuses a hostname that another IIS site already binds, backs up the site's bindings, adds the HTTP binding, issues the certificate with win-acme (HTTP-01 self-hosting, store `WebHosting`, IIS installation on the site) and checks HTTPS through IIS with certificate validation. A failed issuance removes the HTTP binding it added. win-acme's scheduled task renews the certificate and rebinds it.
4. Poll `GET /api/sites/:id/hostnames/:hostname`: `status` is `pending`, `provisioning`, `active`, `failed` (see `error`) or `removing`, with `certificate` and `health`. `POST …/check` refreshes health and certificate data. `DELETE …/:hostname` removes the bindings, the SNI mapping, the renewal, unused certificates for that name and the DNS record DeploymentTool created, then the registration.

IIS restarts an in-process ASP.NET Core application whenever its site's bindings change. With `IIS_CCS_PATH` set, win-acme writes the certificate to the store before IIS is touched (`--store centralssl --installation none`), both bindings are added in one change (one restart per activation, one per removal), and renewals only replace the `.pfx` file (no restart). Enable CCS once with `Enable-WebCentralCertProvider` and a dedicated low-privilege local account that can only read the folder.

Every binding change writes a JSON backup to `HOSTNAME_BACKUP_DIR` (default `C:\ProgramData\DeploymentTool\backups\hostnames\<site>\`). Roll a site back with `scripts\windows\restore-site-bindings.ps1 -Backup <file>` (`-WhatIf` first). It changes only that site. Pipeline deployments switch the physical path and keep all bindings. The worker needs win-acme at `WACS_PATH` (default `C:\MailServer\win-acme\wacs.exe`) with a registered ACME account, and runs as a local administrator.

| Worker setting | Default |
| --- | --- |
| `WACS_PATH` | `C:\MailServer\win-acme\wacs.exe` |
| `HOSTNAME_BACKUP_DIR` | `%ProgramData%\DeploymentTool\backups\hostnames` |
| `HOSTNAME_DNS_RESOLVERS` | `1.1.1.1,8.8.8.8` |
| `HOSTNAME_DNS_WAIT_MS` | `90000` |
| `IIS_CCS_PATH` | empty. Set to an IIS Centralized Certificate Store folder (for example `C:\ProgramData\IIS-CCS`) to keep certificates there as `<hostname>.pfx`. |

MCP: `list_site_hostnames`, `get_site_hostname_policy`, and for project admins `register_site_hostname`, `activate_site_hostname`, `check_site_hostname`, `remove_site_hostname`.

## hMailServer and SMTP

- Set `HMAILSERVER_ADMIN_PASSWORD` on the local worker and select the installed COM bitness. Restart the worker, then open **Mail** to see domains and the configured SMTP listener addresses, ports and TLS modes.
- Create or enable a domain, open **Manage**, then add a mailbox with a password or reset an existing mailbox password. For an Active Directory mailbox, manage its password through Active Directory.
- Set **Forward to** and choose whether to keep an original copy in the mailbox. Clear the destination to remove forwarding. An alias can forward mail without a mailbox. Each mailbox or alias has an enable flag. The worker checks local forwarding loops. Omitting the mailbox enable flag on an API or MCP update preserves its current state. New or reset mailbox passwords are encrypted in the queue.
- **DKIM signing:** open the domain under **Mail → Manage** and choose **Enable DKIM** (REST `PUT /api/network/mail/dkim` with `{ "domain", "enabled", "rotate", "selector" }`, MCP `configure_hmail_dkim`). The worker generates a 2048-bit RSA key, stores it in `DKIM_KEY_DIR` (default `%ProgramData%\DeploymentTool\dkim`, readable only by SYSTEM, Administrators and the hMailServer service account), enables signing in hMailServer with relaxed canonicalization and SHA-256, and shows the TXT record to publish, for example `dt202612._domainkey.example.com`. Enabling again keeps the existing key, so a published record stays valid. **Rotate key** creates a key with a new selector; publish the new record and keep the old one for a few days. Keys configured outside the DKIM folder are never read or shown.
- In the matching Cloudflare zone, choose **IIS / SMTP setup → hMailServer / SMTP** and enter the public address and a hostname such as `mail.example.com`. Review the DNS-only A/AAAA record, MX, SPF and DMARC drafts. Enter the public DKIM key and selector shown in **Mail** to preview the DKIM TXT record. Save the desired records individually. Merge SPF senders into one record if other systems send mail for the domain.
- Keep the mail host DNS only. Direct inbound TCP 25 to the hMailServer machine. For client submission, configure TCP 587 with required STARTTLS, SMTP authentication and a certificate for the mail hostname. Configure relay permissions and DKIM signing in hMailServer. Ask the address provider to set PTR for the public IP and confirm that outbound TCP 25 is available.

## Windows hosts mappings

Enable `ALLOW_HOSTS_MANAGEMENT=true` on the worker and open **Windows Hosts**. Add a hostname and an IPv4 or IPv6 address such as `127.0.0.1`, `::1` or a server on the local network. Remove a row and apply to delete a managed mapping. These overrides apply on the Windows server. The dashboard saves through `POST /api/network/hosts/save` so edits work behind IIS configurations that reject PUT with HTTP 405. Existing API clients can still use `PUT /api/network/hosts`.

The worker manages a delimited section in `%SystemRoot%\System32\drivers\etc\hosts`. It preserves Windows and manual mappings outside that section, protects localhost, rejects conflicts with manual entries and checks the file revision before replacing it. Each write produces a backup at `hosts.deploymenttool.bak` and tries to flush the Windows DNS client cache.

## Vault

A super admin adds or rotates a database connection string, SMTP credential, or other service secret in **Vault**. The API seals values with AES-256-GCM before putting jobs in MongoDB. List responses expose names and types. In **Sites → Secrets**, attach an entry to a site-specific variable such as `DATABASE_URL`, `SMTP_PASSWORD` or `CONNECTIONSTRINGS__DEFAULT`. Applications read the value from the pool's process environment. Use Vault entries for a site's whole runtime configuration, not only secrets: one entry per variable (for example `shop.site-url` bound to `SITE_URL`) replaces a `.env` file in the release. To edit a value, choose **Change value** next to the entry; values are write-only and never shown again. Rotation reapplies existing bindings and recycles the affected pools. If a rotation partially fails, the job names affected sites. Reapply it after resolving the reported problem.

IIS needs the actual value at runtime, so protect `applicationHost.config`, IIS configuration history and their backups with the same care as other server secrets. Scope each database or service credential to the site and its required permissions.

## Approved PowerShell

Super admins can submit PowerShell text through **Scripts**, `POST /api/scripts/run` or MCP `run_powershell`. The job returns the SHA-256 used to authorize the exact text, with UTF-8 BOM and CRLF normalized. A local Windows admin reviews the script and registers it from a trusted file:

```powershell
.\scripts\windows\approve-script.ps1 -ScriptPath C:\Review\SiteMaintenance.ps1 `
  -ApprovalDirectory C:\ProgramData\DeploymentTool\ApprovedScripts `
  -RunAs 'SERVERNAME\DeploymentScripts'
```

Create the account as a local standard user with **Log on as a batch job** and access only to files or services needed by the script. Grant it read access to the approval directory. The approval helper asks for the account password locally to register the S4U task. The worker needs no account password and Task Scheduler does not retain it for S4U. Keep that directory and scheduled task definitions writable by local administrators only. Have the service owner review referenced programs, files and arguments as well as the PowerShell itself. The worker runs the verified task at limited privilege via Task Scheduler with a 45-second limit and no caller-provided arguments. A submission without a matching approved file and task fails. Use the returned job result for Task Scheduler status. For script-specific diagnostics, the approved script can write to a local log with a scoped ACL. Legacy batch scripts remain available as saved text. Convert them to approved PowerShell tasks for execution.

## Server management policy

Routine server work uses fixed, parameterized actions instead of per-script approval. A local administrator approves one policy file that decides which actions, sites, files and services the worker may touch. MCP clients cannot read the file directly or change it. Arbitrary PowerShell still goes through **Approved PowerShell** above.

```powershell
# Review the policy, then approve it from an elevated session:
.\scripts\windows\approve-server-policy.ps1 -PolicyPath .\scripts\windows\server-policy.example.json
```

The helper copies the file to `C:\ProgramData\DeploymentTool\policy\server-admin.json` (override with `SERVER_POLICY_FILE` in `worker.env`) and records its SHA-256 in `server-admin.json.approved`. It also restricts the folder and both files to SYSTEM and Administrators. Before every action the worker checks the ACLs, refuses links, and compares the hash. A policy edited after approval, or made writable by anyone else, is refused until it is approved again. Policy changes take effect without a worker restart.

| Grant | MCP tools | What it allows |
| --- | --- | --- |
| `iis.read` | `get_iis_site_config`, `get_app_pool_config` | Effective site configuration (bindings, default documents, compression, client and output cache, upload limit, handlers), pool settings and environment variable names. |
| `iis.write` | `set_iis_site_config`, `set_app_pool_config` | Allowlisted site settings (written to `applicationHost.config` for the site) and pool settings. The pool identity cannot be changed, and shared pools are refused. |
| `iis.control` | `control_site` | Start, stop or restart a site, or start, stop, restart or recycle its pool. Stop and restart need `confirm=true`. |
| `php.read` | `get_php_config` | PHP handler, version, startup problems, `php.ini` directives and extensions, the site's `.user.ini`, FastCGI settings. |
| `php.write` | `set_php_site_config` | Allowlisted per-directory directives in the site's `.user.ini`. |
| `php.global.write` | `set_php_global_config` | Allowlisted `php.ini` directives (including OPcache and the realpath cache) and installed extensions. Needs `confirm=true`. `php.ini` is backed up, and restored automatically if PHP reports new startup problems. |
| `fastcgi.write` | `set_fastcgi_config` | Limits and timeouts of the policy's `php-cgi.exe` FastCGI application. Needs `confirm=true`. |
| `file.read` | `list_site_files`, `read_site_file` | Files inside a registered site's physical path. `.env*`, keys, certificates and `.git` are never returned. |
| `file.write` | `write_site_file` | Create or replace files inside the site's path, up to `maxWriteBytes`. Writes are atomic, take optional SHA-256 concurrency checks, back up the previous version and validate `web.config` XML. Executables, scripts (`.exe`, `.dll`, `.ps1`, `.bat`, `.cmd`, `.vbs` and similar) and `.git` are always refused. |
| `service.read` | `list_services` | Status of the services named in `services.read` and `services.control`. |
| `service.control` | `control_service` | Start, stop or restart services in `services.control`. Stop and restart need `confirm=true`. IIS (`W3SVC`, `WAS`), MongoDB, the worker itself and core Windows services are never controllable. Use `restart_iis` for IIS. |
| `diag.read` | `read_iis_log`, `list_worker_processes`, `read_server_events` | Site request logs, worker processes with PHP children, recent IIS, PHP, .NET and service events. |

`get_server_policy` shows the approved policy, its hash and the protections that always apply. The tools wait up to 25 seconds; a longer task returns an ID for `get_server_task`. Project administrators may use the site-scoped read tools on their own sites. Every change and every server-wide read requires a super administrator.

Protections that apply whatever the policy says: protected sites and pools (`IIS_PROTECTED_SITES`, `IIS_PROTECTED_POOLS`) and inventory-only imports are read-only. Paths cannot leave the site directory, pass through links or use streams. The IIS site must still match its registered pool and path. No action deletes sites, pools or files. Every request, including refusals, is appended to `C:\ProgramData\DeploymentTool\Logs\server-admin-audit.jsonl` (`SERVER_ADMIN_AUDIT_FILE`) with the user, MCP connection, action, target, policy hash and the before and after values. File content is logged as its size and hash. A change is logged before it runs, and nothing changes if the log cannot be written. Backups go to `C:\ProgramData\DeploymentTool\backups\server-admin`.

## Server monitoring

**Server** shows sample freshness, IIS site and service state, management HTTP health, available disk and RAM, CPU utilization, and top processes by CPU, RAM and data I/O. Super administrators can also see recent critical, error and warning events from the Windows System and Application logs. The worker samples every 30 seconds. **Worker jobs** shows persisted results even after the dashboard or its application pool restarts. If the worker is interrupted mid-job, it marks the interrupted job failed on startup so you can inspect the actual IIS state before retrying.

## REST API

Use `Authorization: Bearer <token>` from `POST /api/auth/login`. `GET /healthz` is a public readiness endpoint for the dashboard and MongoDB. Queued requests return HTTP 202 and a record ID. Super administrators can read worker jobs and server health. Project administrators and operators can deploy projects in their scope.

| Method | Path | Purpose |
| --- | --- | --- |
| GET / POST | `/api/sites` | List registered sites / queue site creation (super admin). |
| GET / PUT / DELETE | `/api/sites/:id` | Read site / queue update or removal (super admin). For an import, removal unregisters the site. |
| POST | `/api/sites/import/preview`, `/api/sites/import` | Super admin. Scan the worker's IIS or register selected existing sites. |
| GET | `/api/sites/:id/refs` | List Git branches and tags. |
| GET | `/api/sites/:id/pipeline` | Release pipeline summary: repository, allowed branches, step names, health check. |
| GET | `/api/sites/:id/pipeline/refs?branch=` | Allowed branches and the 30 latest commits of a branch, read by the worker. |
| GET / POST / PUT | `/api/sites/:id/github` | Read triggers and recent runs / replace triggers (project admin or super admin) within the assigned scope. |
| POST | `/api/github/webhook` | Receive signed GitHub workflow run events. Uses GitHub HMAC instead of JWT. |
| PUT | `/api/sites/:id/secrets` | Super admin. Set `{ "environment": "DATABASE_URL", "secret": "orders-db" }`. Use `"secret": null` to detach. |
| GET / POST | `/api/deployments` | Deployment history (without logs) / queue `{ "siteId": "...", "gitRef": "main" }`, or for a release pipeline `{ "siteId": "...", "branch": "main", "commit": "<optional sha>" }`. |
| GET | `/api/deployments/:id`, `/api/deployments/:id/stream` | Result or SSE logs with a bearer header. |
| GET | `/api/management/github` | Super admin. GitHub sign-in availability, connected accounts with the pipelines using them, and missing pipeline credentials. |
| POST | `/api/management/github/oauth/start`, `.../oauth/complete` | Super admin, browser session only. Start (optional `{ "name" }`) and finish GitHub sign-in. |
| DELETE | `/api/management/github/:name` | Super admin. Revoke and remove a GitHub connection that no pipeline uses. |
| GET / POST | `/api/management/vault` | Super admin. List metadata / queue `{ "name": "orders-db", "kind": "database", "value": "..." }`. |
| GET | `/api/management/server` | Super admin. Read a full server snapshot. |
| POST | `/api/management/iis/restart` | Super admin. Queue restart with `{ "confirm": true }`. |
| GET | `/api/management/operations`, `/api/management/operations/:id` | Super admin. Job history or individual status. |
| GET / POST | `/api/scripts` | Super admin. List and save script templates. |
| GET / PUT / DELETE | `/api/scripts/:id` | Super admin. Read, update or delete a template. |
| POST | `/api/scripts/run` | Super admin. Queue `{ "type": "powershell", "content": "..." }`. |
| GET / PUT / DELETE | `/api/network/cloudflare` | Super admin. Read connection status, connect with `{ "token": "..." }` or disconnect. |
| POST | `/api/network/cloudflare/oauth/start`, `/api/network/cloudflare/oauth/complete` | Super admin browser session. Start Cloudflare sign-in and finish the OAuth callback. |
| GET | `/api/network/cloudflare/zones` | Super admin. List accessible zones. |
| GET / POST | `/api/network/cloudflare/zones/:zoneId/records` | Super admin. List or create records. |
| PATCH / DELETE | `/api/network/cloudflare/zones/:zoneId/records/:recordId` | Super admin. Update or delete a DNS record. |
| POST | `/api/network/dns/preview`, `/api/network/iis/bind` | Super admin. Preview IIS/SMTP records or queue an IIS binding. |
| POST | `/api/network/mail/read` | Super admin. Queue a mail inventory read. Pass optional `domain` and `offset`. |
| PUT | `/api/network/mail/domains`, `/api/network/mail/accounts`, `/api/network/mail/aliases` | Super admin. Save mail settings through the worker. |
| POST | `/api/network/hosts/read`, `/api/network/hosts/save` | Super admin. Queue a hosts read or save `{ "revision": "...", "entries": [...] }`. |
| GET / POST | `/api/users` | Super admin. List or create users. |
| PUT / DELETE | `/api/users/:id` | Super admin. Update or delete a user. |
| GET / PUT | `/api/sites/:id/hostname-policy` | Read (project scope) / set (super admin) tenant hostname policy. |
| GET / POST | `/api/sites/:id/hostnames` | List / register a tenant hostname (project admin). Returns verification and routing records. |
| GET / DELETE | `/api/sites/:id/hostnames/:hostname` | Status, certificate and health / queue removal. |
| POST | `/api/sites/:id/hostnames/:hostname/activate`, `/check` | Queue activation or a health check. |
| POST | `/api/auth/login` | Exchange credentials for a Bearer token for REST and MCP. |
| POST / DELETE | `/api/auth/session` | Create or revoke the dashboard cookie session. Requires the browser origin and `X-DeploymentTool-Request: 1`. |
| GET / PUT | `/api/auth/me`, `/api/auth/change-password` | Read current user / change own password and revoke existing sessions and tokens. |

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

Open **MCP Connections** in the dashboard, or visit `/mcp-connect.html`. The page explains setup for ChatGPT, ChatGPT Work, Claude, Claude Cowork, Codex and Claude Code. Configure `PUBLIC_ORIGIN` as the exact dashboard HTTPS origin. Give the client `https://<dashboard-host>/mcp`. Cloud-hosted clients need network access to this HTTPS endpoint and the authorization and discovery endpoints. A local CLI can use a server reachable on its private network.

The Streamable HTTP endpoint supports the [MCP 2026-07-28 revision](https://modelcontextprotocol.io/specification/2026-07-28) and stateless 2025 clients. Clients that support OAuth discover the authorization server, register via DCR and use Authorization Code with S256 PKCE. The DeploymentTool consent page lets the signed-in user choose a role and project scope. For CLI clients that need a static credential, create a scoped token in the same page. It is shown once and works only on MCP. Existing clients that use a DeploymentTool REST Bearer token continue to have the original account's MCP permissions. Use a scoped connection for new clients.

- **Viewer** can list scoped sites, inspect deployment history and GitHub workflow status, and check site health. Use `get_site_health` for the latest IIS sample. For an active managed site with a matching hostname binding, use `check_site_http` and poll `get_site_http_check` with the returned job ID. The worker sends a loopback HEAD request to the configured site over HTTP or HTTPS and reports the status. The probe checks the local binding, so public DNS, the CDN and external reachability need a separate check.
- **Viewer** can also read a site's release pipeline with `get_site_pipeline` and list allowed branches and recent commits with `list_site_commits`. `get_deployment` returns the status, pipeline stage and the last log lines (`tail`, default 80).
- **Operator** adds `deploy_site` for scoped projects. For a release pipeline pass `branch` and optionally `commit`, then poll `get_deployment` until `success` or `failed` (`rolledBack` shows an automatic rollback). **Project admin** adds `set_github_triggers`.
- **Mail viewer** is a connection profile a super admin can grant for checking hMailServer configuration and reading only the mail jobs queued by that connection.
- **Super admin** can also use server-wide tools such as `create_site`, `server_status`, `read_hmail`, `get_operation`, Vault and DNS. To create a site, call `create_site` and poll `get_operation` for the new site ID. To check mail, call `read_hmail` and poll the job for hMailServer domains and SMTP listeners, or request a domain to see mailboxes, aliases and forwarding configuration. The tool reads administration data only.

A connection cannot exceed the issuing account's current role or project access. Revoke a connection in **My connections**. Scoped tokens and OAuth grants expire after 30 days. OAuth clients can refresh their one-hour access token until the grant expires. Account changes that invalidate sign-in also invalidate its MCP connections.

Network tools for super admins include `add_iis_binding`, `configure_hmail_domain`, `configure_mailbox_forwarding`, `configure_mail_alias`, `read_windows_hosts`, `update_windows_hosts`, `preview_dns_records` and Cloudflare DNS tools. `set_vault_entry` creates a Vault entry or changes its value; the value is sealed before the job is queued, never returned, and reapplied to every bound site variable. `get_site_secrets` lists a site's variable and entry names. A value passed to `set_vault_entry` travels through the MCP client and its model provider, so prefer the dashboard for credentials you do not want there. Use the dashboard or REST for mailbox passwords.

## Development and verification

Run the dashboard with `npm start`. The Windows worker starts with `npm run worker`. The checked-in `public/css/app.css` is served directly, so production installs only need `npm ci --omit=dev`. After changing templates, classes or `styles/app.css`, run `npm ci` and `npm run build:css`, then commit the regenerated stylesheet. Run `npm test` for input and encryption regressions. Set `DT_TEST_MONGO_URI` to a test MongoDB instance with permission to create and drop temporary databases to include browser-session security, API, MCP and queue integration tests. Verify the IIS and Task Scheduler operations on a Windows Server with the matching IIS modules before enabling production restart and script execution.

The Windows smoke test provisions a disposable IIS site, checks HTTP and HTTPS, applies a fixture secret, restarts IIS on the test runner and executes an approved task under a local standard account. Run it through GitHub Actions or with `powershell -File test/windows-smoke.ps1` on an isolated Windows Server. Use `-Scope scripts` to run the approved-task check by itself. The helper uses Windows ScheduledTasks cmdlets to check the latest run and its exit code. The smoke test captures its diagnostics and applies the same 75-second process deadline as the worker.

The Windows checks also cover scanning native IIS site IDs and bindings, verifying the worker's server identity with local IIS diagnostics enabled for the test, appending an IIS hostname while keeping other bindings, replacing an isolated hosts fixture with a backup, and creating and updating mail domains, mailboxes, aliases and forwarding with an installed hMailServer, including a check that rejects a local forwarding loop. Cloudflare requests are covered by a provider fixture in the MongoDB integration tests.

Update this README alongside changes to functionality, configuration, APIs and verification.

## Application observability (OpenTelemetry)

The **Observability** dashboard receives application logs, distributed traces and metrics through OTLP/HTTP.
It uses a separate local SQLite database in WAL mode with FTS5 text indexing, not the deployment MongoDB
database. No external Seq, Grafana or Elasticsearch service is required. The dashboard needs Node.js
22.13+ (Node.js 24 LTS recommended) and a durable, writable absolute `TELEMETRY_DB_PATH` outside
the IIS document root and Git checkout. On Windows the default is
`%ProgramData%\DeploymentTool\telemetry\telemetry.sqlite`; on other systems it is
`~/.deploymenttool/telemetry/telemetry.sqlite`. Do not put this database on an SMB/network share.
The directory must be private to the dashboard process and trusted administrators.

### Register an application

1. Sign in as super administrator, open **Observability → Add OTLP source** and name the source.
2. Select a registered site or leave it **Unlinked** for an external application. Each source has its own
   write-only random credential, displayed once. It is stored as a SHA-256 hash in SQLite. Service
   names from untrusted telemetry never create or change site associations.
3. Copy the SDK configuration displayed in the dashboard. For example, in the application's environment:

```dotenv
OTEL_SERVICE_NAME=checkout-api
OTEL_EXPORTER_OTLP_ENDPOINT=https://deploy.example.com/otlp
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20YOUR_SOURCE_TOKEN
```

Enable the OpenTelemetry log, trace and metric exporters in your application's SDK. Instrument
incoming HTTP requests, runtime/process metrics, and outgoing dependencies. The endpoint accepts
POST `/otlp/v1/logs`, `/otlp/v1/traces` and `/otlp/v1/metrics` with
`application/x-protobuf` or `application/json` (including gzip, up to 4 MiB decompressed).
Use the standard OTLP/HTTP base endpoint above, not the full signal path, unless setting a
signal-specific endpoint. An OTLP/gRPC-only application can send to a local OpenTelemetry Collector
configured with an OTLP gRPC receiver and an `otlphttp` exporter pointing to the same DeploymentTool
endpoint and source Authorization header. There is no native gRPC listener in IIS/iisnode.

The source list allows administrators to change the association for **future** records or revoke a
credential; deleting a registered site makes associated historical data unlinked and hidden from
project users. Records retain their original site association if a source is reassigned. Create a
new source to rotate a credential. Do not share source keys between unrelated applications.

### Logs, traces, monitoring and alerts

* Search any signal by site, source, service.name, severity, time, operation/instrument, trace ID,
  and full-text tokens (AND search across messages, names and structured attributes). Select a trace ID
  to correlate logs and spans, and inspect details for attributes, exception events and span links.
* Logs map OpenTelemetry ERROR (17–20) and FATAL (21–24, including Critical) severities. Failed
  spans and HTTP 5xx spans are errors. An error highlights the linked site in pulsing red for 15 minutes.
  A critical log latches solid red until a project administrator explicitly acknowledges it.
  Unlinked sources cannot affect site alerts. Dashboard/Sites refresh status every 10 seconds.
  An application with no received sample for five minutes is marked stale, not healthy.
* Monitoring defaults to the last hour: observed HTTP server spans, error count, average/max latency
  and minute buckets. Span-derived counts may undercount if sampling is enabled. Standard HTTP duration
  histogram metrics provide independent request counts; delta points are summed and cumulative counters
  use per-stream baseline subtraction and reset detection. Unknown baselines are omitted and different
  instruments are reported separately to avoid silently double-counting. Counts are attributed to the
  ending sample time, so arbitrary range boundaries are approximate.
* Latest metric series include application-exported CPU, RAM, GC, runtime, request, and other custom
  measurements with original units; select the metric name to examine its historical samples. No
  instrumentation is installed in applications automatically. Existing IIS/worker health remains independent.
* All three signals have a rolling 30-day retention. Expired records are immediately excluded from
  queries and cleaned at startup and every minute, including FTS entries. Records older than the window
  or more than five minutes in the future are rejected. SQLite reuses freed pages; disk files need not
  shrink immediately. Critical alert acknowledgment state is metadata and persists even after event
  expiration. Redaction covers common secret attribute keys; never put credentials, personal information
  or request bodies in log messages or free-form trace fields. Restrict access to the DB/WAL and backups,
  and apply the same retention to any copies.

### REST and MCP

All telemetry reads enforce the existing project scope. Only super administrators can view unlinked
data or create, associate and revoke ingestion sources. Project administrators can acknowledge alerts
on sites they can access. The ingestion key has no dashboard or MCP rights.

Authenticated REST endpoints:

* `GET /api/telemetry/search` (filters `siteId` or `unlinked`, `kind=logs|traces|metrics`,
  `q`, `sourceId`, `service`, `name`, `traceId`, `minSeverity`, `from`, `to`, `limit`, `offset`;
  times are UTC Unix milliseconds).
* `GET /api/telemetry/overview`, `GET /api/telemetry/site-status`,
  `GET /api/telemetry/sources`.
* `POST /api/telemetry/sources` with `{name, siteId?}`;
  `PUT /api/telemetry/sources/:id` with `{siteId}` (null unlinks);
  `DELETE /api/telemetry/sources/:id` revokes the key.
* `POST /api/telemetry/sites/:id/acknowledge`.

MCP tools: `search_telemetry`, `get_telemetry_trace`, `get_telemetry_overview`,
`get_telemetry_site_status`, `list_telemetry_sources` and
`acknowledge_telemetry_alert` (admin roles only). Existing `list_sites` and `get_site_health`
also return telemetry status. Reconnect or refresh tool discovery in MCP clients after upgrading.
