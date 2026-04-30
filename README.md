# Deployment Tool

Web-based IIS deployment management tool. Hosts in IIS via iisnode, connects to MongoDB, and provides a UI for managing IIS sites, running Git deployments, and executing scripts.

## Features

- JWT authentication with admin and operator roles
- Create and manage IIS sites via PowerShell WebAdministration
- Deploy specific Git branches, tags, or commits to sites
- Pre-deploy and post-deploy PowerShell script hooks per site
- Save and run PowerShell or batch scripts with real-time output streaming
- Full deployment history with logs stored in MongoDB

## Requirements

- Node.js 18+
- MongoDB 6+
- Windows Server with IIS and [iisnode](https://github.com/tjanczuk/iisnode) installed
- The IIS application pool user must have administrator privileges (required for WebAdministration PowerShell module)
- Git installed and available in PATH

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env and set MONGODB_URI and JWT_SECRET

# 3. Create the initial admin user
npm run init-admin

# 4. Start the server
npm start
```

Open `http://localhost:3000` and log in with the credentials from your `.env` file (default: `admin` / `Admin123!`).

For development with auto-restart:

```bash
npm run dev
```

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `MONGODB_URI` | `mongodb://localhost:27017/deployment-tool` | MongoDB connection string |
| `JWT_SECRET` | — | Secret key for signing JWT tokens. **Change this.** |
| `JWT_EXPIRES_IN` | `24h` | Token expiry duration |
| `ADMIN_USERNAME` | `admin` | Username created by `init-admin` |
| `ADMIN_PASSWORD` | `Admin123!` | Password created by `init-admin` |

## Project Structure

```
├── server.js                        # Express entry point
├── web.config                       # IIS / iisnode configuration
├── scripts/
│   └── init-admin.js                # Creates the initial admin user
├── src/
│   ├── models/
│   │   ├── User.js                  # Users (username, password, role)
│   │   ├── Site.js                  # IIS site configuration
│   │   ├── Deployment.js            # Deployment history and logs
│   │   └── Script.js                # Saved scripts
│   ├── middleware/
│   │   └── auth.js                  # JWT verification
│   ├── services/
│   │   ├── iis.service.js           # PowerShell WebAdministration wrapper
│   │   ├── git.service.js           # Git clone / fetch / checkout
│   │   └── script.service.js        # Script execution via child_process
│   ├── controllers/                 # Business logic
│   └── routes/                      # Express route definitions
└── public/
    ├── index.html                   # SPA shell
    └── js/app.js                    # All frontend logic
```

## API Reference

All endpoints except `POST /api/auth/login` require a `Bearer` token in the `Authorization` header.

### Auth

| Method | Path | Description |
|---|---|---|
| POST | `/api/auth/login` | Log in, returns JWT token |
| GET | `/api/auth/me` | Current user info |
| PUT | `/api/auth/change-password` | Change own password |

### Sites

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/sites` | All | List all sites with live IIS state |
| POST | `/api/sites` | Admin | Create site (also creates it in IIS) |
| PUT | `/api/sites/:id` | Admin | Update site config |
| DELETE | `/api/sites/:id` | Admin | Delete site from IIS and database |
| GET | `/api/sites/:id/refs` | All | List available Git branches and tags |

### Deployments

| Method | Path | Description |
|---|---|---|
| GET | `/api/deployments` | List deployments (filter by `?siteId=`) |
| POST | `/api/deployments` | Start a deployment |
| GET | `/api/deployments/:id` | Get deployment details |
| GET | `/api/deployments/:id/stream` | SSE stream of deployment logs |

### Scripts

| Method | Path | Description |
|---|---|---|
| GET | `/api/scripts` | List saved scripts |
| POST | `/api/scripts` | Create a script |
| PUT | `/api/scripts/:id` | Update a script |
| DELETE | `/api/scripts/:id` | Delete a script |
| POST | `/api/scripts/run` | Run a script, streams output as SSE |

### Users (admin only)

| Method | Path | Description |
|---|---|---|
| GET | `/api/users` | List all users |
| POST | `/api/users` | Create a user |
| PUT | `/api/users/:id` | Update role, status, or password |
| DELETE | `/api/users/:id` | Delete a user |

## Deployment Flow

When a deployment is triggered:

1. `git fetch --all --tags --prune` in the site's physical path (clones first if the directory is not already a repo)
2. `git checkout <ref>` to the specified branch, tag, or commit
3. Pre-deploy PowerShell script runs (if configured on the site)
4. Post-deploy PowerShell script runs (if configured on the site)
5. IIS application pool is restarted
6. Deployment record is updated with status and resolved commit hash

All output is streamed to the browser in real time via Server-Sent Events and persisted to MongoDB.

## Hosting in IIS

1. Install [iisnode](https://github.com/tjanczuk/iisnode/releases) on the server.
2. Create a new IIS site pointing to this project directory.
3. Set the application pool to **No Managed Code**.
4. Ensure the application pool identity is a Windows account with:
   - Administrator rights (for `Import-Module WebAdministration`)
   - Read/write access to all site physical paths you intend to manage
5. Copy `.env.example` to `.env` and fill in your values.
6. Run `npm install` and `npm run init-admin` on the server.
7. `web.config` is already in place and iisnode will route all requests through `server.js`.

## Roles

| Role | Capabilities |
|---|---|
| `admin` | Full access: manage sites, users, deployments, scripts |
| `operator` | View sites, trigger deployments, run scripts. Cannot create/delete sites or manage users. |
