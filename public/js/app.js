const state = { user: null, page: 'dashboard' };

const roleLabels = { superadmin: 'Super admin', admin: 'Project admin', operator: 'Operator', viewer: 'Viewer' };
const superAdmin = () => state.user?.role === 'superadmin';

async function api(method, path, body) {
  const opts = {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-DeploymentTool-Request': '1' },
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`/api${path}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = data.error || `HTTP ${res.status}`;
    if (res.headers.get('X-DeploymentTool-Auth') === 'required' && state.user) {
      showLogin('Your session expired. Sign in again.');
    }
    throw Object.assign(new Error(message), { status: res.status });
  }
  return data;
}

/* ===== TOAST ===== */
let toastTimer;
function toast(msg, type = 'success') {
  const el = document.getElementById('toast');
  const inner = document.getElementById('toast-inner');
  const colors = { success: 'bg-green-600', error: 'bg-red-600', info: 'bg-indigo-600' };
  inner.className = `px-4 py-3 rounded-xl shadow-xl text-sm font-medium text-white flex items-center gap-2 ${colors[type] || colors.info}`;
  inner.innerHTML = `<span>${type === 'success' ? '✓' : type === 'error' ? '✕' : 'ℹ'}</span> ${escHtml(msg)}`;
  el.classList.remove('hide');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hide'), 3500);
}

const dialog = document.getElementById('modal-overlay');
const modalContent = document.getElementById('modal-content');

function openModal(html) {
  modalContent.innerHTML = html;
  if (!dialog.open) dialog.showModal();
  const title = modalContent.querySelector('h2, h3');
  dialog.setAttribute('aria-label', title?.textContent.trim() || 'DeploymentTool dialog');
  const firstInput = modalContent.querySelector('input:not([type=hidden]):not([disabled]), textarea, select');
  if (firstInput) firstInput.focus();
}

function closeModal() {
  if (dialog.open) dialog.close();
  modalContent.replaceChildren();
}

document.getElementById('modal-dismiss').addEventListener('click', closeModal);
dialog.addEventListener('click', event => { if (event.target === dialog) closeModal(); });
dialog.addEventListener('cancel', event => { event.preventDefault(); closeModal(); });

const loginForm = document.getElementById('login-form');
const loginPassword = document.getElementById('login-password');
const passwordToggle = document.getElementById('toggle-password');
const loginError = document.getElementById('login-error');

function showPassword(visible) {
  loginPassword.type = visible ? 'text' : 'password';
  passwordToggle.textContent = visible ? 'Hide' : 'Show';
  passwordToggle.setAttribute('aria-pressed', String(visible));
}
passwordToggle.addEventListener('click', () => showPassword(loginPassword.type === 'password'));

loginForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = loginForm.querySelector('[type=submit]');
  button.disabled = true;
  loginError.classList.add('hidden');
  try {
    const { user } = await api('POST', '/auth/session', {
      username: document.getElementById('login-username').value.trim(),
      password: loginPassword.value,
    });
    loginPassword.value = '';
    showPassword(false);
    state.user = user;
    showApp();
  } catch (err) {
    loginError.textContent = err.message;
    loginError.classList.remove('hidden');
  } finally { button.disabled = false; }
});

function showApp() {
  refreshWarmup();
  document.getElementById('login-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');
  document.getElementById('sidebar-user').textContent = state.user.username;
  document.getElementById('sidebar-role').textContent = roleLabels[state.user.role] || state.user.role;
  document.getElementById('sidebar-initial').textContent = [...state.user.username][0]?.toUpperCase() || '?';
  document.querySelectorAll('.superadmin-only').forEach(el => el.classList.toggle('hidden', !superAdmin()));
  if (superAdmin() && cloudflareReturn) {
    navigate('dnsPage');
    finishCloudflareSignIn();
  } else if (superAdmin() && githubReturn) {
    navigate('vaultPage');
    finishGitHubSignIn();
  } else navigate(location.pathname === '/mcp-connect.html' ? 'mcpConnections' : 'dashboard');
}

function showLogin(message = '') {
  document.getElementById("warmup-alert").classList.add("hidden");
  state.user = null;
  closeModal();
  toggleNavigation(false);
  document.getElementById('app-view').classList.add('hidden');
  document.getElementById('page-content').replaceChildren();
  document.getElementById('page-action').replaceChildren();
  document.getElementById('login-view').classList.remove('hidden');
  loginError.textContent = message;
  loginError.classList.toggle('hidden', !message);
  loginPassword.value = '';
  showPassword(false);
  document.getElementById('login-username').focus();
}

document.getElementById('logout-btn').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api('DELETE', '/auth/session');
    loginForm.reset();
    showLogin();
  } catch (err) { toast(err.message, 'error'); }
  finally { button.disabled = false; }
});

document.getElementById('account-btn').addEventListener('click', () => {
  toggleNavigation(false);
  networkForm('Change your password', `
    ${field('Current password', 'currentPassword', '', 'type="password" autocomplete="current-password" required')}
    ${field('New password', 'newPassword', '', 'type="password" autocomplete="new-password" minlength="14" required')}
    ${field('Confirm new password', 'confirmPassword', '', 'type="password" autocomplete="new-password" minlength="14" required')}
    <p class="text-sm text-slate-500">Use at least 14 characters. Saving signs you out on every device.</p>`,
  'Change password', async ({ currentPassword, newPassword, confirmPassword }) => {
    if (newPassword !== confirmPassword) throw new Error('The passwords do not match');
    const username = state.user.username;
    await api('PUT', '/auth/change-password', { currentPassword, newPassword });
    showLogin('Password changed. Sign in with your new password.');
    document.getElementById('login-username').value = username;
    loginPassword.focus();
  });
});

const menuToggle = document.getElementById('menu-toggle');
const navScrim = document.getElementById('nav-scrim');

function toggleNavigation(open) {
  document.getElementById('sidebar').classList.toggle('rail-open', open);
  navScrim.classList.toggle('hidden', !open);
  menuToggle.setAttribute('aria-expanded', String(open));
}
menuToggle.addEventListener('click', () => toggleNavigation(menuToggle.getAttribute('aria-expanded') !== 'true'));
navScrim.addEventListener('click', () => { toggleNavigation(false); menuToggle.focus(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !dialog.open && menuToggle.getAttribute('aria-expanded') === 'true') {
    toggleNavigation(false);
    menuToggle.focus();
  }
});

document.querySelectorAll('.nav-link[data-page]').forEach(el => {
  el.addEventListener('click', () => navigate(el.dataset.page));
});

function navigate(page) {
  toggleNavigation(false);
  state.page = page;
  document.querySelectorAll('.nav-link').forEach(el => {
    const selected = el.dataset.page === page;
    el.classList.toggle('active', selected);
    if (selected) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  const titles = { dashboard: 'Dashboard', telemetry: 'Observability', sites: 'Sites', deployments: 'Deployments', scripts: 'Scripts', serverPage: 'Server', dnsPage: 'DNS', mailPage: 'Mail', hostsPage: 'Windows Hosts', vaultPage: 'Vault', operations: 'Worker jobs', users: 'Users', mcpConnections: 'MCP Connections' };
  const title = document.getElementById('page-title');
  title.textContent = titles[page] || page;
  title.focus({ preventScroll: true });
  document.getElementById('page-action').replaceChildren();
  const pages = { dashboard, telemetry, sites, deployments, scripts, serverPage, vaultPage, operations, users, dnsPage, mailPage, hostsPage, mcpConnections };
  pages[page]?.();
}

/* ===== HELPERS ===== */
function badge(status) {
  const label = ['pending', 'running', 'success', 'failed'].includes(status) ? status : 'unknown';
  return `<span class="badge-${label}">${label[0].toUpperCase() + label.slice(1)}</span>`;
}
function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString();
}
function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* ===== DASHBOARD ===== */
async function dashboard() {
  const content = document.getElementById('page-content');
  const view = document.createElement('section');
  view.textContent = 'Loading dashboard…';
  content.replaceChildren(view);

  try {
    const [sites, deployments, server] = await Promise.all([
      api('GET', '/sites'), api('GET', '/deployments'), superAdmin() ? api('GET', '/management/server') : {},
    ]);
    if (!view.isConnected) return;
    const online = sites.filter(site => site.iisState === 'Started').length;
    const active = deployments.filter(item => item.status === 'running' || item.status === 'pending').length;
    const finished = deployments.filter(item => item.status === 'success' || item.status === 'failed');
    const successRate = finished.length ? Math.round(finished.filter(item => item.status === 'success').length * 100 / finished.length) + '%' : '—';
    const worker = { online: 'Worker online', stale: 'Worker sample stale', waiting: 'Waiting for worker' }[server.status] || 'Worker unavailable';
    const cpu = Number.isFinite(server.metrics?.cpuPercent) ? server.metrics.cpuPercent + '%' : '—';
    const ram = Number.isFinite(server.metrics?.freeMemoryBytes) ? formatSize(server.metrics.freeMemoryBytes) + ' free' : 'No memory sample';
    const health = server.iis?.health;
    const headline = health?.ok ? 'IIS dashboard responding' : health ? 'IIS health check needs attention' : 'IIS health check pending';
    const colors = ['bg-indigo-50 text-indigo-700', 'bg-violet-50 text-violet-700', 'bg-emerald-50 text-emerald-700', 'bg-sky-50 text-sky-700'];

    view.innerHTML = `
      <div class="overview-banner">
        <div>
          <h2>${superAdmin() ? 'Infrastructure overview' : 'Project overview'}</h2>
          ${superAdmin() ? `<p>${headline}${server.sampledAt ? ' · Sampled ' + escHtml(fmtDate(server.sampledAt)) : ''}</p>` : ''}
        </div>
        ${superAdmin() ? `<button type="button" class="worker-chip" data-online="${server.status === 'online'}" data-action="serverPage">${worker}</button>` : ''}
      </div>
      <div class="grid grid-cols-2 xl:grid-cols-4 gap-3 mb-5">
        ${[
          ['Sites', sites.length, online + ' running in IIS', '◫'],
          ['Deployments', deployments.length, active + ' pending or running', '↑'],
          ['Success rate', successRate, finished.length + ' finished deployments', '✓'],
          ...(superAdmin() ? [['Server CPU', cpu, ram, '▤']] : []),
        ].map(([label, value, note, icon], index) => `<article class="overview-stat">
          <span class="stat-label">${label}</span>
          <span class="stat-icon ${colors[index]}" aria-hidden="true">${icon}</span>
          <strong class="stat-value">${value}</strong>
          <span class="stat-note">${note}</span>
        </article>`).join('')}
      </div>
      <section class="bg-white rounded-2xl shadow-sm border border-slate-200 mb-4"><div class="panel-heading"><h2>Application telemetry</h2><button class="text-action" data-action="openTelemetrySite" data-id="">Observability</button></div><div class="telemetry-site-grid">
        ${sites.map(s=>`<article data-telemetry-status="${escHtml(s.telemetry?.status||'no-data')}"><strong>${escHtml(s.name)}</strong>${telemetryStatus(s)}</article>`).join('') || '<p>No registered sites.</p>'}
      </div></section>
      <section class="bg-white rounded-2xl shadow-sm border border-slate-200">
        <div class="panel-heading">
          <h2>Recent deployments</h2>
          <button type="button" class="text-action" data-action="deploymentsPage">All deployments →</button>
        </div>
        <div class="overflow-x-auto">
          <table class="stack-table w-full dashboard-table">
            <thead class="bg-slate-50 border-y border-slate-100"><tr><th>Site</th><th>Git ref</th><th>Status</th><th>Requested by</th><th>Created</th></tr></thead>
            <tbody class="divide-y divide-slate-100">
              ${deployments.length ? deployments.slice(0, 8).map(item => `<tr class="hover:bg-slate-50">
                <td data-label="Site"><button type="button" class="text-action" data-action="showDeploymentLogs" data-id="${item._id}">${escHtml(item.siteName)}</button></td>
                <td data-label="Git ref" class="font-mono">${escHtml(item.gitRef)}</td>
                <td data-label="Status">${badge(item.status)}</td>
                <td data-label="Requested by">${escHtml(item.deployedByUsername || '—')}</td>
                <td data-label="Created" class="text-slate-500">${escHtml(fmtDate(item.createdAt))}</td>
              </tr>`).join('') : '<tr><td colspan="5" class="text-slate-500">No deployments yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </section>`;
    refreshTelemetryStatuses();
  } catch (err) {
    view.textContent = err.message;
    view.className = 'form-error';
  }
}

function statCard(icon, label, value, color) {
  const colors = { indigo: 'bg-indigo-50 text-indigo-600', violet: 'bg-violet-50 text-violet-600', green: 'bg-green-50 text-green-600' };
  return `
    <div class="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 flex items-center gap-4">
      <div class="text-3xl w-12 h-12 flex items-center justify-center rounded-xl ${colors[color]}">${icon}</div>
      <div>
        <div class="text-2xl font-bold text-slate-800">${value}</div>
        <div class="text-sm text-slate-500">${label}</div>
      </div>
    </div>`;
}

/* ===== SITES ===== */
async function sites() {
  const content = document.getElementById('page-content');
  if (superAdmin()) {
    document.getElementById('page-action').innerHTML = `
      <div class="flex gap-2">
        <button type="button" data-action="openIisImport" class="${secondaryButton}">Import IIS sites</button>
        <button type="button" data-action="openSiteModal" class="${buttonStyle}">+ New Site</button>
      </div>`;
  }
  content.innerHTML = `<div class="text-slate-400">Loading...</div>`;
  try {
    const data = await api('GET', '/sites');
    content.innerHTML = `
      <div class="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-x-auto">
        <table class="stack-table w-full text-sm">
          <thead class="bg-slate-50 text-slate-500 text-xs uppercase">
            <tr>
              <th class="px-6 py-3 text-left">Name</th>
              <th class="px-6 py-3 text-left">Physical Path</th>
              <th class="px-6 py-3 text-left">IIS State</th>
              <th class="px-6 py-3 text-left">Git Repo</th>
              <th class="px-6 py-3 text-left">Last Deploy</th>
              <th class="px-6 py-3 text-left">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${data.length ? data.map((s) => `
              <tr class="hover:bg-slate-50" data-telemetry-status="${escHtml(s.telemetry?.status||'no-data')}">
                <td data-label="Name" class="px-6 py-3 font-semibold">${escHtml(s.name)}
                  <div>${telemetryStatus(s)}</div>
                  ${s.iisImport ? `<div class="font-normal text-xs text-slate-500">${escHtml(s.iisImport.server)} · ${s.iisImport.readOnly ? 'View only' : 'Imported'}</div>` : ''}
                </td>
                <td data-label="Physical path" class="px-6 py-3 font-mono text-xs text-slate-600">${escHtml(s.physicalPath)}</td>
                <td data-label="IIS state" class="px-6 py-3">${s.provisioning ? badge('pending') : iisStateBadge(s.iisState)}</td>
                <td data-label="Repository" class="px-6 py-3 text-xs text-slate-500 max-w-xs truncate">${s.pipeline ? `<span class="badge-success" title="Release pipeline ${escHtml(s.pipeline.file)}">Pipeline</span> ${escHtml(s.pipeline.repository)}` : s.gitRepo ? escHtml(s.gitRepo) : '—'}</td>
                <td data-label="Last deployment" class="px-6 py-3 text-slate-500 text-xs">${s.lastDeployedAt ? `${escHtml(s.lastDeployedRef || '')} ${fmtDate(s.lastDeployedAt)}` : '—'}</td>
                <td data-label="Actions" class="px-6 py-3">
                  <div class="flex gap-2 flex-wrap">
                    ${state.user.role !== 'viewer' && !s.provisioning && (s.pipeline || (s.gitRepo && !s.iisImport?.readOnly)) ? `<button data-action="openDeployModal" data-id="${s._id}" data-name="${escHtml(s.name)}" data-pipeline="${s.pipeline ? '1' : ''}" class="text-xs bg-indigo-100 text-indigo-700 hover:bg-indigo-200 px-3 py-1 rounded-full font-medium transition-colors">Deploy</button>` : ''}
                    ${!s.provisioning && !s.iisImport?.readOnly ? `<button data-action="openWarmup" data-id="${s._id}" class="text-xs bg-slate-100 text-slate-700 px-3 py-1 rounded-full">Warm-up</button>` : ""}
                    ${!s.provisioning && (s.pipeline || s.githubTriggers?.length || (s.gitRepo && !s.iisImport?.readOnly)) ? `<button data-action="openGitHubActions" data-id="${s._id}" class="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1 rounded-full">GitHub Actions</button>` : ''}
                    ${s.iisImport ? `<button data-action="openImportedSite" data-id="${s._id}" class="text-xs bg-slate-100 text-slate-700 px-3 py-1 rounded-full">Import details</button>` : ''}
                    ${superAdmin() ? `
                      ${!s.provisioning && !s.iisImport?.readOnly ? `<button data-action="openSiteSecrets" data-id="${s._id}" class="text-xs bg-emerald-100 text-emerald-800 px-3 py-1 rounded-full">Secrets</button>
                      <button data-action="openSiteModal" data-id="${s._id}" class="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1 rounded-full font-medium transition-colors">Edit</button>` : ''}
                      <button data-action="${s.iisImport ? 'removeImportedSite' : 'deleteSite'}" data-id="${s._id}" data-name="${escHtml(s.name)}" class="text-xs bg-red-100 text-red-700 hover:bg-red-200 px-3 py-1 rounded-full font-medium transition-colors">${s.iisImport ? 'Remove registration' : 'Delete'}</button>
                    ` : ''}
                  </div>
                </td>
              </tr>`).join('') : `<tr><td colspan="6" class="px-6 py-10 text-center text-slate-400">${superAdmin() ? 'No sites registered yet.' : 'No projects have been assigned to you.'}</td></tr>`}
          </tbody>
        </table>
      </div>`;
    refreshTelemetryStatuses();
  } catch (err) {
    content.innerHTML = `<div class="text-red-500">${escHtml(err.message)}</div>`;
  }
}

function iisStateBadge(state) {
  const map = { Started: 'badge-success', Stopped: 'badge-failed', Unknown: 'badge-unknown' };
  return `<span class="${map[state] || 'badge-unknown'}">${state || 'Unknown'}</span>`;
}

async function openSiteModal(id) {
  let site = null;
  if (id) {
    try { site = await api('GET', `/sites/${id}`); } catch (err) { return toast(err.message, 'error'); }
  }
  const v = site || {};
  const bindings = v.bindings || [{ protocol: 'http', port: 80, hostname: '' }];

  openModal(`
    <div class="p-6">
      <h2 class="text-lg font-bold text-slate-800 mb-5">${id ? 'Edit Site' : 'New Site'}</h2>
      <form id="site-form" class="space-y-4">
        <div class="grid grid-cols-2 gap-4">
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Site Name *</label>
            <input name="name" value="${escHtml(v.name || '')}" ${id ? 'disabled' : ''} required
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 ${id ? 'bg-slate-100' : ''}"/>
          </div>
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Physical Path</label>
            <input name="physicalPath" value="${escHtml(v.physicalPath)}" ${id ? 'disabled' : ''}
              placeholder="Generate directory under the managed root"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm"/>
          </div>
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Application pool runtime</label>
            <select name="runtime" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm">
              ${id ? '<option value="">Keep current runtime</option>' : ''}
              <option value="unmanaged">No managed code (static, ASP.NET Core, Node, PHP)</option>
              <option value="net-v4">.NET Framework v4</option>
              <option value="net-v2">.NET Framework v2</option>
            </select>
          </div>
          <fieldset class="col-span-2 space-y-2">
            <legend class="font-medium text-sm text-slate-700">IIS bindings</legend>
            <div id="site-bindings" class="space-y-2"></div>
            <button type="button" id="add-binding" class="text-indigo-700 text-sm">+ Add binding</button>
          </fieldset>
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Git Repository URL</label>
            <input name="gitRepo" value="${escHtml(v.gitRepo || '')}" placeholder="https://github.com/org/repo.git"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          </div>
          <div>
            <label class="block text-sm font-medium text-slate-700 mb-1">Default Branch</label>
            <input name="gitBranch" value="${escHtml(v.gitBranch || 'main')}"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          </div>
          <div></div>
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Pre-Deploy Script (PowerShell)</label>
            <textarea name="preDeployScript" rows="3" placeholder="# Runs before git checkout"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500">${escHtml(v.preDeployScript || '')}</textarea>
          </div>
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Post-Deploy Script (PowerShell)</label>
            <textarea name="postDeployScript" rows="3" placeholder="# Runs after git checkout, before IIS restart"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500">${escHtml(v.postDeployScript || '')}</textarea>
          </div>
        </div>
        <div id="site-form-error" class="text-red-500 text-sm hidden"></div>
        <div class="flex gap-3 pt-2">
          <button type="submit" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg transition-colors text-sm">
            ${id ? 'Update' : 'Create'} Site
          </button>
          <button type="button" data-action="closeModal" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">
            Cancel
          </button>
        </div>
      </form>
    </div>`);

  const rows = document.getElementById('site-bindings');
  for (const binding of bindings) addSiteBinding(rows, binding);
  document.getElementById('add-binding').onclick = () => {
    if (rows.children.length < 10) addSiteBinding(rows);
  };
  document.getElementById('site-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const payload = {
      ...(f.get('physicalPath') && { physicalPath: f.get('physicalPath') }),
      ...(f.get('runtime') && { runtime: f.get('runtime') }),
      bindings: [...rows.children].map(row => {
        const protocol = row.querySelector('[name=protocol]').value;
        return {
          protocol, port: Number(row.querySelector('[name=port]').value),
          hostname: row.querySelector('[name=hostname]').value,
          ...(protocol === 'https' && { certificateThumbprint: row.querySelector('[name=certificate]').value.trim() }),
        };
      }),
      gitRepo: f.get('gitRepo'),
      gitBranch: f.get('gitBranch'),
      preDeployScript: f.get('preDeployScript'),
      postDeployScript: f.get('postDeployScript'),
    };
    if (!id) payload.name = f.get('name');

    const errEl = document.getElementById('site-form-error');
    try {
      if (id) await api('PUT', `/sites/${id}`, payload);
      else await api('POST', '/sites', payload);
      toast('Site change queued');
      closeModal();
      navigate('operations');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
}

async function deleteSite(id, name) {
  if (!confirm(`Delete site "${name}"? This will remove it from IIS but NOT delete files.`)) return;
  try {
    await api('DELETE', `/sites/${id}`);
    toast('Site removal queued');
    navigate('operations');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ===== DEPLOY MODAL ===== */
async function openDeployModal(siteId, siteName, element) {
  if (element?.dataset.pipeline) return openPipelineDeploy(siteId, siteName);
  openModal(`
    <div class="p-6">
      <h2 class="text-lg font-bold text-slate-800 mb-1">Deploy: ${escHtml(siteName)}</h2>
      <p class="text-slate-500 text-sm mb-5">Select a branch/tag or enter a commit hash</p>
      <form id="deploy-form" class="space-y-4">
        <div>
          <label class="block text-sm font-medium text-slate-700 mb-1">Git Ref (branch / tag / commit)</label>
          <input id="deploy-ref" name="gitRef" required placeholder="main"
            class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          <div id="refs-container" class="mt-2 flex flex-wrap gap-1"></div>
          <button type="button" id="load-refs-btn" data-action="loadRefs" data-id="${siteId}"
            class="mt-2 text-xs text-indigo-600 hover:underline">Load available branches/tags</button>
        </div>
        <div id="deploy-form-error" class="text-red-500 text-sm hidden"></div>
        <div class="flex gap-3">
          <button type="submit" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg transition-colors text-sm">
            🚀 Deploy
          </button>
          <button type="button" data-action="closeModal" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">
            Cancel
          </button>
        </div>
      </form>
    </div>`);

  document.getElementById('deploy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const gitRef = document.getElementById('deploy-ref').value.trim();
    const errEl = document.getElementById('deploy-form-error');
    try {
      const dep = await api('POST', '/deployments', { siteId, gitRef });
      closeModal();
      navigate('deployments');
      setTimeout(() => showDeploymentLogs(dep._id), 300);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
}

/* Release pipeline deployment: pick an allowed branch, then the tip or a recent commit. */
async function openPipelineDeploy(siteId, siteName) {
  openModal(`
    <div class="p-6">
      <h2 class="text-lg font-bold text-slate-800 mb-1">Deploy: ${escHtml(siteName)}</h2>
      <p id="pipeline-summary" class="text-slate-500 text-sm mb-4">Loading pipeline…</p>
      <form id="pipeline-form" class="space-y-4">
        <div>
          <label for="pipeline-branch" class="block text-sm font-medium text-slate-700 mb-1">Branch</label>
          <select id="pipeline-branch" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm" disabled><option>Loading…</option></select>
        </div>
        <fieldset>
          <legend class="block text-sm font-medium text-slate-700 mb-1">Commit</legend>
          <div id="pipeline-commits" class="border border-slate-200 rounded-lg max-h-72 overflow-y-auto divide-y divide-slate-100 text-sm">
            <div class="p-3 text-slate-400">Loading commits from the worker…</div>
          </div>
        </fieldset>
        <details class="text-sm text-slate-600"><summary class="cursor-pointer">Pipeline steps</summary><ol id="pipeline-steps" class="list-decimal ml-6 mt-2 space-y-0.5"></ol></details>
        <div id="pipeline-error" class="text-red-500 text-sm hidden"></div>
        <div class="flex gap-3">
          <button type="submit" id="pipeline-submit" disabled class="flex-1 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold py-2 rounded-lg text-sm">🚀 Deploy</button>
          <button type="button" data-action="closeModal" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg text-sm">Cancel</button>
        </div>
      </form>
    </div>`);
  const select = document.getElementById('pipeline-branch');
  const list = document.getElementById('pipeline-commits');
  const submit = document.getElementById('pipeline-submit');
  const errEl = document.getElementById('pipeline-error');
  const showError = message => { errEl.textContent = message; errEl.classList.toggle('hidden', !message); };

  api('GET', `/sites/${siteId}/pipeline`).then(pipeline => {
    document.getElementById('pipeline-summary').textContent =
      `${pipeline.repository} → ${pipeline.baseDir}\\releases · keeps ${pipeline.keepReleases} releases${pipeline.rollbackOnFailure ? ' · automatic rollback' : ''}`;
    document.getElementById('pipeline-steps').innerHTML = [
      'Fetch and export the commit', ...pipeline.steps, 'Link shared folders and set permissions',
      ...((pipeline.services || []).length ? [`Stop services: ${pipeline.services.join(', ')}`] : []), ...(pipeline.migrate || []),
      ...((pipeline.services || []).length ? ['Start the services from the new release'] : []), 'Switch IIS and recycle the pool',
      ...(pipeline.health ? [`Health check ${pipeline.health}`] : []), ...pipeline.verify,
    ].map(step => `<li>${escHtml(step)}</li>`).join('');
  }).catch(err => showError(err.message));

  async function load(branch) {
    submit.disabled = true;
    select.disabled = true;
    list.innerHTML = '<div class="p-3 text-slate-400">Loading commits from the worker…</div>';
    try {
      const refs = await api('GET', `/sites/${siteId}/pipeline/refs${branch ? '?branch=' + encodeURIComponent(branch) : ''}`);
      select.innerHTML = refs.branches.map(item => `<option value="${escHtml(item.name)}" ${item.name === refs.branch ? 'selected' : ''}>${escHtml(item.name)}${item.name === refs.defaultBranch ? ' (default)' : ''}</option>`).join('');
      if (!refs.branches.some(item => item.name === refs.branch)) {
        list.innerHTML = '<div class="p-3 text-slate-500">This branch was not found. Choose another branch.</div>';
        return;
      }
      list.innerHTML = `
        <label class="flex gap-3 p-3 hover:bg-slate-50 cursor-pointer"><input type="radio" name="commit" value="" checked>
          <span><span class="font-medium">Latest commit on ${escHtml(refs.branch)}</span><span class="block text-xs text-slate-500">Resolved by the worker when the deployment starts</span></span></label>
        ${refs.commits.map(item => `
          <label class="flex gap-3 p-3 hover:bg-slate-50 cursor-pointer"><input type="radio" name="commit" value="${escHtml(item.sha)}">
            <span class="min-w-0"><span class="font-mono text-xs text-indigo-700">${escHtml(item.sha.slice(0, 8))}</span>
              <span class="block truncate">${escHtml(item.subject)}</span>
              <span class="block text-xs text-slate-500">${escHtml(item.author)} · ${fmtDate(item.date)}</span></span></label>`).join('')}`;
      submit.disabled = false;
      showError('');
    } catch (err) {
      list.innerHTML = '';
      showError(err.message);
    } finally {
      select.disabled = false;
    }
  }
  select.addEventListener('change', () => load(select.value));
  load();

  document.getElementById('pipeline-form').addEventListener('submit', async event => {
    event.preventDefault();
    const commit = list.querySelector('input[name=commit]:checked')?.value;
    submit.disabled = true;
    try {
      const dep = await api('POST', '/deployments', { siteId, branch: select.value, ...(commit && { commit }) });
      closeModal();
      navigate('deployments');
      setTimeout(() => showDeploymentLogs(dep._id), 300);
    } catch (err) {
      showError(err.message);
      submit.disabled = false;
    }
  });
}

async function loadRefs(siteId) {
  const btn = document.getElementById('load-refs-btn');
  const container = document.getElementById('refs-container');
  btn.textContent = 'Loading...';
  btn.disabled = true;
  try {
    const refs = await api('GET', `/sites/${siteId}/refs`);
    const input = document.getElementById('deploy-ref');
    container.innerHTML = refs.map((r) => `
      <button type="button" data-action="useRef" data-ref="${escHtml(r.name)}"
        class="text-xs ${r.type === 'branch' ? 'bg-indigo-100 text-indigo-700' : 'bg-green-100 text-green-700'} px-2 py-0.5 rounded-full hover:opacity-80 transition-opacity">
        ${r.type === 'branch' ? '⎇' : '🏷'} ${escHtml(r.name)}
      </button>`).join('');
    btn.classList.add('hidden');
  } catch (err) {
    btn.textContent = 'Load refs (failed)';
    btn.disabled = false;
    toast(err.message, 'error');
  }
}

/* ===== DEPLOYMENTS ===== */
async function deployments() {
  const content = document.getElementById('page-content');
  content.innerHTML = `<div class="text-slate-400">Loading...</div>`;
  try {
    const data = await api('GET', '/deployments');
    content.innerHTML = `
      <div class="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-x-auto">
        <table class="stack-table w-full text-sm">
          <thead class="bg-slate-50 text-slate-500 text-xs uppercase">
            <tr>
              <th class="px-6 py-3 text-left">Site</th>
              <th class="px-6 py-3 text-left">Ref</th>
              <th class="px-6 py-3 text-left">Commit</th>
              <th class="px-6 py-3 text-left">Status</th>
              <th class="px-6 py-3 text-left">By</th>
              <th class="px-6 py-3 text-left">Date</th>
              <th class="px-6 py-3 text-left">Logs</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${data.length ? data.map((d) => `
              <tr class="hover:bg-slate-50">
                <td data-label="Site" class="px-6 py-3 font-semibold">${escHtml(d.siteName)}</td>
                <td data-label="Git ref" class="px-6 py-3 font-mono text-xs">${escHtml(d.gitRef)}</td>
                <td data-label="Commit" class="px-6 py-3 font-mono text-xs text-slate-500">${d.resolvedCommit ? escHtml(d.resolvedCommit.slice(0, 8)) : '—'}</td>
                <td data-label="Status" class="px-6 py-3">${deploymentStatus(d)}</td>
                <td data-label="Requested by" class="px-6 py-3">${escHtml(d.deployedByUsername || '—')}</td>
                <td data-label="Created" class="px-6 py-3 text-slate-500 text-xs">${fmtDate(d.createdAt)}</td>
                <td data-label="Logs" class="px-6 py-3">
                  <button data-action="showDeploymentLogs" data-id="${d._id}"
                    class="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1 rounded-full font-medium transition-colors">
                    View Logs
                  </button>
                </td>
              </tr>`).join('') : '<tr><td colspan="7" class="px-6 py-10 text-center text-slate-400">No deployments yet</td></tr>'}
          </tbody>
        </table>
      </div>`;
  } catch (err) {
    content.innerHTML = `<div class="text-red-500">${escHtml(err.message)}</div>`;
  }
}

function deploymentStatus(record) {
  const stage = record.stage && ['pending', 'running'].includes(record.status) ? ` <span class="text-xs text-slate-500">${escHtml(record.stage)}</span>` : '';
  const rolledBack = record.rolledBack ? ' <span class="text-xs text-amber-700">rolled back</span>' : '';
  return badge(record.status) + stage + rolledBack;
}

function showDeploymentLogs(id) {
  openModal(`
    <div class="p-6">
      <div class="flex items-center justify-between mb-4">
        <h2 class="text-lg font-bold text-slate-800">Deployment Logs</h2>
        <span id="dep-status-badge"></span>
      </div>
      <pre id="log-box" class="bg-slate-900 text-slate-100 text-sm rounded-xl p-4 h-96 overflow-y-auto whitespace-pre-wrap"></pre>
      <button data-action="closeModal" class="mt-4 w-full border border-slate-300 rounded-lg py-2">Close</button>
    </div>`);
  const logBox = document.getElementById('log-box');
  const statusBadge = document.getElementById('dep-status-badge');
  async function refresh() {
    if (!logBox.isConnected || !state.user) return;
    try {
      const record = await api('GET', `/deployments/${id}`);
      statusBadge.innerHTML = deploymentStatus(record);
      if (record.logs.length !== Number(logBox.dataset.lines || 0)) {
        logBox.textContent = record.logs.join('\n');
        logBox.dataset.lines = record.logs.length;
        logBox.scrollTop = logBox.scrollHeight;
      }
      if (['pending', 'running'].includes(record.status)) setTimeout(refresh, 1500);
    } catch (err) { logBox.textContent = err.message; }
  }
  refresh();
}

/* ===== SCRIPTS ===== */

async function scripts() {
  const content = document.getElementById('page-content');
  document.getElementById('page-action').innerHTML = `
    <button data-action="openScriptModal" class="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors">
      + New Script
    </button>`;

  content.innerHTML = `<div class="text-slate-400">Loading...</div>`;
  try {
    const data = await api('GET', '/scripts');
    content.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <!-- Script list -->
        <div class="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
          <div class="px-4 py-3 border-b border-slate-100 font-semibold text-slate-700 text-sm">Saved Scripts</div>
          <div id="scripts-list" class="divide-y divide-slate-100">
            ${data.length ? data.map((s) => `
              <div class="px-4 py-3 flex items-center justify-between hover:bg-slate-50 cursor-pointer" data-action="selectScript" data-id="${s._id}">
                <div>
                  <div class="font-medium text-sm text-slate-800">${escHtml(s.name)}</div>
                  <div class="text-xs text-slate-400">${s.type}</div>
                </div>
                <div class="flex gap-1">
                  <button aria-label="Edit script" data-action="openScriptModal" data-id="${s._id}" class="text-slate-400 hover:text-indigo-600 text-xs px-2 py-1">✏️</button>
                  <button aria-label="Delete script" data-action="deleteScript" data-id="${s._id}" data-name="${escHtml(s.name)}" class="text-slate-400 hover:text-red-500 text-xs px-2 py-1">🗑️</button>
                </div>
              </div>`).join('') : '<div class="px-4 py-8 text-center text-slate-400 text-sm">No scripts yet</div>'}
          </div>
        </div>

        <!-- Editor + runner -->
        <div class="lg:col-span-2 space-y-4">
          <div class="bg-white rounded-2xl shadow-sm border border-slate-200">
            <div class="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <div class="flex items-center gap-3">
                <span class="font-semibold text-slate-700 text-sm" id="script-editor-title">PowerShell script</span>
                <select id="script-type-select" class="text-xs border border-slate-300 rounded px-2 py-1">
                  <option value="powershell">PowerShell</option>
                  <option value="batch">Batch</option>
                </select>
              </div>
              <button id="run-script-btn" data-action="runScript"
                class="bg-green-600 hover:bg-green-700 text-white text-xs font-semibold px-4 py-1.5 rounded-lg transition-colors">
                ▶ Run
              </button>
            </div>
            <p class="px-4 py-2 text-sm text-slate-600">Execution requires approval of the exact script on the Windows server.</p>
            <textarea id="script-editor" rows="12" placeholder="# Write your script here..."
              class="w-full px-4 py-3 text-sm font-mono text-slate-700 focus:outline-none resize-none border-0"></textarea>
          </div>
          <div class="bg-white rounded-2xl shadow-sm border border-slate-200">
            <div class="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <span class="font-semibold text-slate-700 text-sm">Output</span>
              <button data-action="clearOutput" class="text-xs text-slate-400 hover:text-slate-600">Clear</button>
            </div>
            <div id="script-output" class="bg-slate-900 rounded-b-2xl p-4 min-h-32 max-h-64 overflow-y-auto"></div>
          </div>
        </div>
      </div>`;
  } catch (err) {
    content.innerHTML = `<div class="text-red-500">${escHtml(err.message)}</div>`;
  }
}

async function selectScript(id) {
  try {
    const s = await api('GET', `/scripts/${id}`);
    document.getElementById('script-editor').value = s.content;
    document.getElementById('script-type-select').value = s.type;
    document.getElementById('script-editor-title').textContent = s.name;
  } catch (err) {
    toast(err.message, 'error');
  }
}

function clearOutput() {
  document.getElementById('script-output').innerHTML = '';
}

async function runScript() {
  const content = document.getElementById('script-editor').value;
  const type = document.getElementById('script-type-select').value;
  const button = document.getElementById('run-script-btn');
  button.disabled = true;
  clearOutput();
  try {
    const job = await api('POST', '/scripts/run', { content, type });
    appendOutput(`Queued ${job._id}`);
    appendOutput(`Approval SHA-256 ${job.hash}`);
    if (!document.getElementById('script-output')) return;
    const update = async () => {
      if (!button.isConnected || !state.user) return;
      try {
        const result = await api('GET', `/management/operations/${job._id}`);
        if (['pending', 'running'].includes(result.status)) return setTimeout(update, 1500);
        appendOutput(result.error || 'Approved script completed', result.error ? 'text-red-400' : 'text-green-300');
      } catch (err) { appendOutput(err.message, 'text-red-400'); }
      button.disabled = false;
    };
    update();
  } catch (err) {
    appendOutput(err.message, 'text-red-400');
    button.disabled = false;
  }
}

function appendOutput(text, colorClass) {
  const output = document.getElementById('script-output');
  if (!output) return;
  const div = document.createElement('div');
  div.className = `log-line ${colorClass || 'text-slate-300'}`;
  div.textContent = text;
  output.appendChild(div);
  output.scrollTop = output.scrollHeight;
}

async function openScriptModal(id) {
  let script = null;
  if (id) { try { script = await api('GET', `/scripts/${id}`); } catch {} }
  const v = script || {};

  openModal(`
    <div class="p-6">
      <h2 class="text-lg font-bold text-slate-800 mb-5">${id ? 'Edit' : 'New'} Script</h2>
      <form id="script-form" class="space-y-4">
        <div class="grid grid-cols-2 gap-4">
          <div>
            <label class="block text-sm font-medium text-slate-700 mb-1">Name *</label>
            <input name="name" value="${escHtml(v.name || '')}" required
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          </div>
          <div>
            <label class="block text-sm font-medium text-slate-700 mb-1">Type</label>
            <select name="type" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option value="powershell" ${v.type !== 'batch' ? 'selected' : ''}>PowerShell</option>
              <option value="batch" ${v.type === 'batch' ? 'selected' : ''}>Batch</option>
            </select>
          </div>
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Description</label>
            <input name="description" value="${escHtml(v.description || '')}"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          </div>
          <div class="col-span-2">
            <label class="block text-sm font-medium text-slate-700 mb-1">Script Content *</label>
            <textarea name="content" rows="8" required
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500">${escHtml(v.content || '')}</textarea>
          </div>
        </div>
        <div id="script-form-error" class="text-red-500 text-sm hidden"></div>
        <div class="flex gap-3">
          <button type="submit" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg transition-colors text-sm">Save</button>
          <button type="button" data-action="closeModal" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">Cancel</button>
        </div>
      </form>
    </div>`);

  document.getElementById('script-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const payload = { name: f.get('name'), type: f.get('type'), description: f.get('description'), content: f.get('content') };
    const errEl = document.getElementById('script-form-error');
    try {
      if (id) await api('PUT', `/scripts/${id}`, payload);
      else await api('POST', '/scripts', payload);
      toast(`Script ${id ? 'updated' : 'created'}`);
      closeModal();
      scripts();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
}

async function deleteScript(id, name) {
  if (!confirm(`Delete script "${name}"?`)) return;
  try {
    await api('DELETE', `/scripts/${id}`);
    toast('Script deleted');
    scripts();
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ===== USERS ===== */
async function users() {
  const view = document.getElementById('page-content');
  document.getElementById('page-action').innerHTML = `<button data-action="openUserModal" class="${buttonStyle}">+ New User</button>`;
  view.textContent = 'Loading users…';
  try {
    const [accounts, projects] = await Promise.all([api('GET', '/users'), api('GET', '/sites')]);
    if (state.page !== 'users') return;
    const projectIds = new Set(projects.map(site => site._id));
    const rows = accounts.map(account => [
      account.username, roleLabels[account.role], account.role === 'superadmin' || account.allProjects ? 'All projects' :
        (account.projectIds || []).filter(id => projectIds.has(id)).length + ' assigned',
      account.active ? 'Active' : 'Inactive',
    ]);
    view.innerHTML = `<div class="bg-white rounded-2xl shadow-sm border border-slate-200">
      ${actionTable(['Username', 'Role', 'Project access', 'Status'], rows, index => {
        const account = accounts[index];
        return account.role === 'superadmin' ? '—' : `
          <button data-action="openUserModal" data-id="${account._id}" class="text-action mr-2">Edit</button>
          <button data-action="deleteUser" data-id="${account._id}" data-name="${escHtml(account.username)}" class="text-red-700">Delete</button>`;
      })}
    </div>`;
  } catch (error) {
    if (state.page === 'users') view.textContent = error.message;
  }
}

async function openUserModal(id) {
  try {
    const [accounts, projects] = await Promise.all([id ? api('GET', '/users') : [], api('GET', '/sites')]);
    if (state.page !== 'users') return;
    const user = id ? accounts.find(account => account._id === id) : {};
    if (!user || user.role === 'superadmin') return;
    const assigned = new Set(user.projectIds || []);
    networkForm(id ? 'Edit User' : 'New User', `
      ${field('Username', 'username', user.username || '', id ? 'readonly' : 'required maxlength="128"')}
      ${field(id ? 'New password (optional)' : 'Password', 'password', '',
        `type="password" minlength="14" autocomplete="new-password" ${id ? '' : 'required'}`)}
      <label class="block text-sm">Role<select name="role" class="${inputStyle}">
        ${['viewer', 'operator', 'admin'].map(role => `<option value="${role}" ${user.role === role ? 'selected' : ''}>${roleLabels[role]}</option>`).join('')}
      </select></label>
      <fieldset class="space-y-2">
        <legend class="text-sm font-semibold">Project access</legend>
        ${checkField('All current and future projects', 'allProjects', user.allProjects)}
        <div id="project-access-list" class="border rounded-lg max-h-40 overflow-auto p-2 text-sm ${user.allProjects ? 'hidden' : ''}">
          ${projects.length ? projects.map(site => `<label class="flex gap-2 items-center py-1">
            <input type="checkbox" name="projectIds" value="${site._id}" ${assigned.has(site._id) ? 'checked' : ''}>
            <span>${escHtml(site.name)}</span>
          </label>`).join('') : '<p class="text-slate-500">No projects are registered yet.</p>'}
        </div>
      </fieldset>
      ${id ? checkField('Active', 'active', user.active) : ''}`, id ? 'Save user' : 'Create user', async values => {
      const form = document.getElementById('network-form');
      const payload = {
        role: values.role, allProjects: values.allProjects === 'on', projectIds: new FormData(form).getAll('projectIds'),
        ...(values.password && { password: values.password }),
        ...(id ? { active: values.active === 'on' } : { username: values.username }),
      };
      await api(id ? 'PUT' : 'POST', id ? '/users/' + id : '/users', payload);
      closeModal();
      toast(id ? 'User updated' : 'User created');
      users();
    });
    const checkbox = document.querySelector('#network-form [name=allProjects]');
    checkbox.onchange = () => document.getElementById('project-access-list').classList.toggle('hidden', checkbox.checked);
  } catch (error) { toast(error.message, 'error'); }
}

async function deleteUser(id, name) {
  if (!confirm(`Delete user "${name}"?`)) return;
  try {
    await api('DELETE', `/users/${id}`);
    toast('User deleted');
    users();
  } catch (err) {
    toast(err.message, 'error');
  }
}

const inputStyle = 'w-full border border-slate-300 rounded-lg px-3 py-2 text-sm';
const buttonStyle = 'bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium px-4 py-2 rounded-lg';
const panelStyle = 'bg-white rounded-xl border border-slate-200 p-4';

function addSiteBinding(rows, value = { protocol: 'http', port: 80 }) {
  const row = document.createElement('div');
  row.className = 'grid grid-cols-2 gap-2 rounded-lg border border-slate-200 p-2';
  row.innerHTML = `
    <label class="text-xs">Protocol<select name="protocol" class="${inputStyle}">
      <option value="http">HTTP</option><option value="https">HTTPS</option>
    </select></label>
    <label class="text-xs">Port<input name="port" type="number" min="1" max="65535" required value="${escHtml(value.port)}" class="${inputStyle}"></label>
    <label class="text-xs col-span-2">Hostname<input name="hostname" value="${escHtml(value.hostname)}" class="${inputStyle}"></label>
    <label class="text-xs col-span-2">Certificate thumbprint<input name="certificate" value="${escHtml(value.certificateThumbprint)}" class="${inputStyle}"></label>
    <button type="button" class="text-xs text-red-700 text-left">Remove binding</button>`;
  const protocol = row.querySelector('[name=protocol]');
  const cert = row.querySelector('[name=certificate]');
  protocol.value = value.protocol;
  const sync = () => {
    cert.parentElement.classList.toggle('hidden', protocol.value !== 'https');
    cert.required = protocol.value === 'https';
  };
  protocol.addEventListener('change', sync);
  row.querySelector('button').onclick = () => { if (rows.children.length > 1) row.remove(); };
  sync();
  rows.appendChild(row);
}

function table(headers, rows) {
  return `<div class="overflow-auto"><table class="w-full text-left text-sm">
    <thead class="text-slate-500"><tr>${headers.map(header => `<th class="p-2">${escHtml(header)}</th>`).join('')}</tr></thead>
    <tbody class="divide-y divide-slate-100">${rows.map(row => `<tr>${row.map(cell =>
      `<td class="px-2 py-2 align-top">${escHtml(cell)}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}

function formatSize(value) {
  if (!Number.isFinite(value)) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

async function serverPage() {
  const content = document.getElementById('page-content');
  const view = document.createElement('div');
  view.className = 'space-y-4';
  view.textContent = 'Loading…';
  content.replaceChildren(view);
  if (superAdmin()) {
    const button = document.createElement('button');
    button.className = buttonStyle;
    button.textContent = 'Restart IIS';
    document.getElementById('page-action').replaceChildren(button);
    button.onclick = async () => {
      if (!confirm('Restart all IIS sites? This also briefly interrupts this dashboard.')) return;
      button.disabled = true;
      try {
        await api('POST', '/management/iis/restart', { confirm: true });
        toast('IIS restart queued');
        navigate('operations');
      } catch (err) {
        toast(err.message, 'error');
        button.disabled = false;
      }
    };
  }
  async function refresh() {
    if (!view.isConnected || !state.user) return;
    try {
      const { status, sampledAt, iis, metrics, events, technologies, errors } = await api('GET', '/management/server');
      const memory = metrics?.memoryBytes;
      const free = metrics?.freeMemoryBytes;
      const health = iis?.health;
      const sections = [
        `<div class="grid grid-cols-1 gap-3 md:grid-cols-3">
          ${statCard('⬡', 'Worker', status, status === 'online' ? 'green' : 'indigo')}
          ${statCard('↗', 'Server CPU', Number.isFinite(metrics?.cpuPercent) ? metrics.cpuPercent + '%' : '—', 'indigo')}
          ${statCard('▤', 'Available RAM', Number.isFinite(free) ? formatSize(free) + ' / ' + formatSize(memory) : '—', 'indigo')}
        </div>
        <p class="text-xs text-slate-500">${sampledAt ? 'Sampled ' + fmtDate(sampledAt) : 'Waiting for the first worker sample'}</p>`,
      ];
      if (iis) sections.push(`<section class="${panelStyle}"><h2 class="font-semibold">IIS status</h2>
        <p class="text-sm py-2">Management health check: ${health?.ok ? 'Healthy (HTTP 200)' : escHtml(health?.statusCode || health?.error || 'Unavailable')}</p>
        ${table(['Service', 'State'], (iis.services || []).map(s => [s.name, s.status]))}
        ${table(['Site', 'App pool', 'State'], (iis.sites || []).map(s => [s.name, s.pool, s.state]))}</section>`);
      if (metrics?.disks?.length) sections.push(`<section class="${panelStyle}"><h2 class="font-semibold">Local disks</h2>
        ${table(['Drive', 'Free', 'Capacity'], metrics.disks.map(d => [d.drive, formatSize(d.freeBytes), formatSize(d.bytes)]))}</section>`);
      const groups = [['CPU', 'cpuPercent', n => n + '%'], ['RAM', 'memoryBytes', formatSize],
        ['I/O', 'ioBytesPerSecond', n => formatSize(n) + '/s']];
      sections.push(`<div class="grid gap-3 xl:grid-cols-3">${groups.filter(([, key]) => metrics?.[key + 'Leaders']?.length)
        .map(([label, key, display]) => `<section class="${panelStyle}"><h2 class="font-semibold">Top processes by ${label}</h2>
          ${table(['Process', 'PID', label], metrics[key + 'Leaders'].map(p => [p.name, p.id, display(p[key])]))}</section>`).join('')}</div>`);
      if (technologies) sections.push(`<details class="${panelStyle}"><summary class="cursor-pointer font-semibold">Installed IIS technologies</summary>
        ${table(['Component', 'Detected'], [
          ['Windows', metrics?.os], ['IIS', technologies.iisVersion],
          ['Runtime modes in existing pools', technologies.runtimeVersions?.join(', ')],
          ['Global modules', technologies.modules?.join(', ')], ['Handler mappings', technologies.handlers?.join(', ')],
          ['Database and mail services', technologies.localServices?.map(service => `${service.name} (${service.status})`).join(', ')],
        ])}</details>`);
      if (events) sections.push(`<section class="${panelStyle}"><h2 class="font-semibold">Recent Windows events</h2>
        ${events.length ? table(['Time', 'Log', 'Level', 'Event', 'Details'], [...events].sort((a, b) => b.time.localeCompare(a.time))
          .map(event => [fmtDate(event.time), event.log, event.level, `${event.source} #${event.id}`, event.message])) :
        '<p class="text-sm text-slate-500 py-2">No recent warning or error events in the sample.</p>'}</section>`);
      if (errors?.length) sections.push(`<p class="text-sm text-amber-800">${escHtml(errors.join(' · '))}</p>`);
      view.innerHTML = sections.join('');
    } catch (err) { view.textContent = err.message; }
    setTimeout(refresh, 15000);
  }
  refresh();
}

async function operations() {
  const view = document.createElement('div');
  view.className = panelStyle;
  view.textContent = 'Loading…';
  document.getElementById('page-content').replaceChildren(view);
  async function refresh() {
    if (!view.isConnected || !state.user) return;
    try {
      const jobs = await api('GET', '/management/operations');
      view.innerHTML = jobs.length ? table(['Queued', 'Job', 'Requested by', 'Status', 'Result', 'ID'],
        jobs.map(job => [fmtDate(job.createdAt), job.kind, job.requestedBy, job.status,
          job.error || (job.result && JSON.stringify(job.result)) || '', job._id])) : 'No worker jobs yet.';
    } catch (err) { view.textContent = err.message; }
    setTimeout(refresh, 2500);
  }
  refresh();
}

let githubReturn;
const githubQuery = new URLSearchParams(location.search);
if (githubQuery.get('github') === 'oauth') {
  githubReturn = githubQuery;
  history.replaceState(null, '', location.pathname);
}

async function finishGitHubSignIn() {
  const params = githubReturn;
  githubReturn = null;
  if (params.has('error')) toast('GitHub sign-in was cancelled or declined.', 'error');
  else {
    try {
      const result = await api('POST', '/management/github/oauth/complete', { state: params.get('state'), code: params.get('code') });
      toast(`GitHub account ${result.login} connected as Vault entry "${result.name}"`);
    } catch (error) { toast(error.message, 'error'); }
  }
  if (state.page === 'vaultPage') vaultPage();
}

function githubPanel(status) {
  const cell = value => `<td class="px-2 py-2 align-top">${escHtml(value)}</td>`;
  const accounts = status.accounts.length ? `<div class="overflow-auto"><table class="w-full text-left text-sm">
      <thead class="text-slate-500"><tr>${['Vault entry', 'GitHub account', 'Used by pipelines', 'Connected by', 'Updated', '']
        .map(header => `<th class="p-2">${escHtml(header)}</th>`).join('')}</tr></thead>
      <tbody class="divide-y divide-slate-100">${status.accounts.map(account => `<tr>${cell(account.name)}${cell(account.login)}
        ${cell(account.usedBy.join(', ') || '—')}${cell(account.connectedBy || '—')}${cell(fmtDate(account.updatedAt))}
        <td class="px-2 py-2 text-right"><button class="${secondaryButton}" data-action="disconnectGitHub" data-name="${escHtml(account.name)}">Disconnect</button></td></tr>`).join('')}
      </tbody></table></div>`
    : '<p class="text-sm text-slate-500">No GitHub account is connected yet.</p>';
  const missing = status.missing.length ? `<p class="text-sm text-amber-700 mt-3">Release pipelines need these Git credentials: ${status.missing
    .map(item => `<b>${escHtml(item.name)}</b> (${escHtml(item.sites.join(', '))})`).join('; ')}. Connect GitHub and save it under that name.</p>` : '';
  const action = status.available ? `<form id="github-connect" class="flex flex-wrap gap-2 items-end mt-4">
      <label class="block text-sm grow">Save as Vault entry (optional)
        <input name="name" list="github-names" maxlength="64" placeholder="github-&lt;your login&gt;" value="${escHtml(status.missing[0]?.name || '')}" class="${inputStyle}">
        <datalist id="github-names">${status.missing.map(item => `<option value="${escHtml(item.name)}">`).join('')}</datalist></label>
      <button class="${buttonStyle}">Connect GitHub</button></form>`
    : `<p class="text-sm text-slate-500 mt-3">To enable GitHub sign-in, register a GitHub OAuth App with the callback URL
      <code>${escHtml(status.callbackUrl || 'https://<dashboard host>/?github=oauth')}</code>, set GITHUB_OAUTH_CLIENT_ID and
      GITHUB_OAUTH_CLIENT_SECRET in the dashboard .env, then recycle its pool.</p>`;
  return `<section class="${panelStyle}"><h2 class="font-semibold">GitHub accounts</h2>
    <p class="text-sm text-slate-500 mb-3">Sign in with GitHub so release pipelines can fetch private repositories. The token is stored encrypted in the Vault and is never shown.</p>
    ${accounts}${missing}${action}</section>`;
}

async function vaultPage() {
  const content = document.getElementById('page-content');
  document.getElementById('page-action').innerHTML = `<button class="${buttonStyle}" data-action="openVaultForm">Add or rotate secret</button>`;
  content.textContent = 'Loading…';
  try {
    const [entries, github] = await Promise.all([api('GET', '/management/vault'), api('GET', '/management/github')]);
    if (state.page !== 'vaultPage') return;
    content.innerHTML = `<div class="space-y-4">${githubPanel(github)}<div class="${panelStyle}">${entries.length ?
      vaultTable(entries) : 'No Vault entries yet.'}</div></div>`;
    const form = document.getElementById('github-connect');
    if (form) form.onsubmit = async event => {
      event.preventDefault();
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const name = form.elements.name.value.trim();
        const { authorizationUrl } = await api('POST', '/management/github/oauth/start', name ? { name } : {});
        location.assign(authorizationUrl);
      } catch (error) {
        button.disabled = false;
        toast(error.message, 'error');
      }
    };
  } catch (err) { if (state.page === 'vaultPage') content.textContent = err.message; }
}

async function disconnectGitHub(id, name) {
  if (!confirm(`Disconnect GitHub and delete Vault entry "${name}"? The token is also revoked at GitHub.`)) return;
  try {
    const result = await api('DELETE', '/management/github/' + encodeURIComponent(name));
    toast(result.revoked ? 'GitHub disconnected and the token revoked'
      : 'GitHub disconnected. If the app is still listed under GitHub Settings, Applications, revoke it there.');
  } catch (error) { toast(error.message, 'error'); }
  vaultPage();
}

// Values are write-only: "Change value" replaces an entry's value and reapplies it to the site variables bound to it.
function vaultTable(entries) {
  return `<div class="overflow-auto"><table class="w-full text-left text-sm">
    <thead class="text-slate-500"><tr>${['Name', 'Type', 'Updated', ''].map(header => `<th class="p-2">${header}</th>`).join('')}</tr></thead>
    <tbody class="divide-y divide-slate-100">${entries.map(entry => `<tr>
      <td class="px-2 py-2 align-top">${escHtml(entry.name)}</td>
      <td class="px-2 py-2 align-top">${escHtml(entry.github ? 'GitHub sign-in' : entry.kind)}</td>
      <td class="px-2 py-2 align-top">${escHtml(fmtDate(entry.updatedAt))}</td>
      <td class="px-2 py-2 text-right">${entry.github ? '' : `<button class="${secondaryButton}" data-action="openVaultForm"
        data-name="${escHtml(entry.name)}" data-kind="${escHtml(entry.kind)}">Change value</button>`}</td></tr>`).join('')}</tbody>
  </table></div>`;
}

function openVaultForm(_id, name, element) {
  const kind = element?.dataset.kind || 'database';
  const option = (value, label) => `<option value="${value}"${value === kind ? ' selected' : ''}>${label}</option>`;
  openModal(`<div class="p-6">
    <h2 class="font-semibold mb-4">${name ? `Change Vault value for ${escHtml(name)}` : 'Add or rotate a Vault secret'}</h2>
    ${name ? '<p class="text-sm text-slate-500 mb-3">The new value replaces the old one and is reapplied to every site variable bound to this entry. Those application pools recycle.</p>' : ''}
    <form id="vault-form" class="space-y-3">
      <label class="block text-sm">Name<input name="name" required maxlength="64" placeholder="orders-db" value="${escHtml(name || '')}"${name ? ' readonly' : ''} class="${inputStyle}"></label>
      <label class="block text-sm">Type<select name="kind" class="${inputStyle}">
        ${option('database', 'Database')}${option('smtp', 'SMTP')}${option('service', 'Other service')}
      </select></label>
      <label class="block text-sm">${name ? 'New value' : 'Secret value'}<input name="value" type="password" autocomplete="new-password" required class="${inputStyle}"></label>
      <div class="text-red-700 text-sm" data-error></div>
      <button class="${buttonStyle}">Queue save</button>
    </form>
  </div>`);
  queueForm('vault-form', '/management/vault', 'POST', values => values);
}

async function openSiteSecrets(id) {
  try {
    const [site, entries] = await Promise.all([api('GET', `/sites/${id}`), api('GET', '/management/vault')]);
    openModal(`<div class="p-6">
      <h2 class="font-semibold mb-4">Vault bindings for ${escHtml(site.name)}</h2>
      ${table(['Variable', 'Vault entry'], Object.entries(site.secretBindings || {}))}
      <form id="secret-binding-form" class="space-y-3 mt-4">
        <label class="block text-sm">Environment variable<input required name="environment" placeholder="DATABASE_URL" class="${inputStyle}"></label>
        <label class="block text-sm">Vault entry<select name="secret" class="${inputStyle}">
          <option value="">Detach from site</option>
          ${entries.map(entry => `<option value="${escHtml(entry.name)}">${escHtml(entry.name)} (${escHtml(entry.kind)})</option>`).join('')}
        </select></label>
        <div class="text-red-700 text-sm" data-error></div>
        <button class="${buttonStyle}">Queue binding change</button>
      </form>
    </div>`);
    queueForm('secret-binding-form', `/sites/${id}/secrets`, 'PUT', values => ({ ...values, secret: values.secret || null }));
  } catch (err) { toast(err.message, 'error'); }
}

function addGitHubTrigger(rows, trigger = {}) {
  const row = document.createElement('fieldset');
  row.className = 'grid grid-cols-2 gap-2 rounded-lg border border-slate-200 p-3';
  row.innerHTML = `
    <label class="text-xs">Workflow ID<input type="number" min="1" required value="${escHtml(trigger.workflowId)}" name="workflowId" class="${inputStyle}"></label>
    <label class="text-xs">Branch<input required maxlength="200" value="${escHtml(trigger.branch || 'main')}" name="branch" class="${inputStyle}"></label>
    <label class="col-span-2 text-xs">Event<select name="event" class="${inputStyle}">
      <option value="push">Push</option><option value="workflow_dispatch">Manual workflow run</option>
    </select></label>
    <label class="text-xs"><input type="checkbox" name="enabled" ${trigger.enabled !== false ? 'checked' : ''}> Enabled</label>
    <label class="text-xs"><input type="checkbox" name="autoDeploy" ${trigger.autoDeploy ? 'checked' : ''}> Deploy after success</label>
    <button type="button" class="text-xs text-red-700 text-left">Remove trigger</button>`;
  row.querySelector('[name=event]').value = trigger.event || 'push';
  row.querySelector('button').onclick = () => row.remove();
  rows.appendChild(row);
}

async function openGitHubActions(id) {
  try {
    const value = await api('GET', `/sites/${id}/github`);
    const admin = superAdmin() || state.user.role === 'admin';
    openModal(`<div class="p-6 space-y-4">
      <h2 class="font-semibold text-lg">GitHub Actions</h2>
      <p class="text-sm text-slate-600">${value.repository ? escHtml(value.repository) : 'Set a GitHub HTTPS repository for this site.'}</p>
      ${value.pipeline ? `<p class="text-sm text-slate-600">Pipeline ${escHtml(value.pipeline)} · Allowed branches: ${escHtml(value.allowedBranches.join(', '))}</p>` : ''}
      <p class="text-sm text-slate-600">New triggers only track CI. Select Deploy after success to deploy the tested commit if it is still the branch tip.</p>
      ${!value.webhookEnabled ? '<p class="text-sm text-amber-800">The dashboard webhook secret is unset.</p>' : ''}
      ${value.triggers.length && (value.configuredRepository !== value.repository || value.configuredPipeline !== value.pipeline) ?
        '<p class="text-sm text-amber-800">Save the triggers again to use this site’s current repository and deployment method.</p>' : ''}
      ${admin && (value.repository || value.triggers.length) ? `
        <form id="github-trigger-form" class="space-y-3">
          <div id="github-trigger-rows" class="space-y-2"></div>
          ${value.repository ? '<button type="button" id="add-github-trigger" class="text-indigo-700 text-sm">+ Add trigger</button>' : ''}
          <button type="submit" class="${buttonStyle}">Save triggers</button>
          <div class="text-red-700 text-sm" data-error></div>
        </form>` : ''}
      <section>
        <h3 class="font-semibold text-sm mb-2">Recent runs</h3>
        <div id="github-runs" class="divide-y divide-slate-100" aria-live="polite"></div>
      </section>
    </div>`);
    const view = document.getElementById('github-runs');
    const form = document.getElementById('github-trigger-form');
    function showRuns(data) {
      view.innerHTML = data.runs.length ? data.runs.map(run => `<div class="py-2 text-sm">
        <div class="flex flex-wrap gap-x-3">
          <a class="text-indigo-700 underline" href="https://github.com/${escHtml(run.repository)}/actions/runs/${run.runId}" target="_blank" rel="noopener noreferrer">
            ${escHtml(run.workflowName || 'Workflow ' + run.workflowId)}
          </a>
          <span>${escHtml(run.conclusion || run.status.replace('_', ' '))}</span>
          ${run.deployment ? `<button type="button" class="text-indigo-700 underline" data-action="showDeploymentLogs" data-id="${run.deployment.id}">Deployment ${escHtml(run.deployment.status)}</button>` : ''}
        </div>
        <p class="text-xs text-slate-500">${escHtml(run.branch)} · ${escHtml(run.commit.slice(0, 8))} · Attempt ${run.attempt} · ${fmtDate(run.runUpdatedAt)}</p>
      </div>`).join('') : '<p class="text-sm text-slate-500">No matching workflow runs received.</p>';
    }
    showRuns(value);
    if (form) {
      const rows = document.getElementById('github-trigger-rows');
      for (const trigger of value.triggers) addGitHubTrigger(rows, trigger);
      const add = document.getElementById('add-github-trigger');
      if (add) add.onclick = () => { if (rows.children.length < 20) addGitHubTrigger(rows); };
      form.onsubmit = async event => {
        event.preventDefault();
        const button = form.querySelector('[type=submit]');
        const error = form.querySelector('[data-error]');
        error.textContent = '';
        button.disabled = true;
        try {
          const triggers = [...rows.children].map(row => ({
            workflowId: Number(row.querySelector('[name=workflowId]').value),
            branch: row.querySelector('[name=branch]').value.trim(),
            event: row.querySelector('[name=event]').value,
            enabled: row.querySelector('[name=enabled]').checked,
            autoDeploy: row.querySelector('[name=autoDeploy]').checked,
          }));
          await api('POST', `/sites/${id}/github`, { triggers });
          toast('GitHub Actions triggers saved');
        } catch (err) { error.textContent = err.message; }
        finally { button.disabled = false; }
      };
    }
    async function refresh() {
      if (!view.isConnected || !state.user) return;
      try { showRuns(await api('GET', `/sites/${id}/github`)); }
      catch (err) { view.textContent = err.message; }
      setTimeout(refresh, 5000);
    }
    setTimeout(refresh, 5000);
  } catch (err) { toast(err.message, 'error'); }
}

function queueForm(id, path, method, payload) {
  document.getElementById(id).addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      await api(method, path, payload(Object.fromEntries(new FormData(form))));
      closeModal();
      navigate('operations');
    } catch (err) {
      form.querySelector('[data-error]').textContent = err.message;
      button.disabled = false;
    }
  });
}

// Keep action dispatch explicit so page and dialog templates can use a strict script policy.
async function refreshWarmup() {
  const user = state.user;
  if (!user) return;
  const banner = document.getElementById('warmup-alert');
  try {
    const { worker, sites } = await api('GET', '/sites/warmup/status');
    if (user !== state.user) return;
    const alerts = [];
    if (!worker.online && sites.length) alerts.push('Warm-up worker offline');
    for (const { name, warmup } of sites) {
      const result = warmup.result;
      if (result?.downSince) alerts.push(name + ' down since ' + fmtDate(result.downSince));
      else if (result?.error) alerts.push(name + ' — ' + result.error);
      else if (Date.now() - Date.parse(warmup.nextAt) > 60000) alerts.push(name + ' — check overdue');
    }
    const message = alerts.join(' · ');
    if (banner.textContent !== message) banner.textContent = message;
    banner.classList.toggle('hidden', !message);
  } catch {
    if (user === state.user) {
      banner.textContent = 'Warm-up status unavailable';
      banner.classList.remove('hidden');
    }
  }
}
setInterval(refreshWarmup, 30000);

async function openWarmup(id) {
  try {
    const path = '/sites/' + id + '/warmup';
    const { worker, sites: [site] } = await api('GET', path);
    const settings = site.warmup || { intervalSeconds: 300, healthPath: '' };
    const result = settings.result;
    const summary = result?.error || (result ? [
      result.ok ? 'Up' : 'Down', result.hostname, fmtDate(result.checkedAt),
      'GET / ' + (result.warm.status || result.warm.error),
      result.health && settings.healthPath + ' ' + (result.health.status || result.health.error),
    ].filter(Boolean).join(' · ') : 'No checks yet');
    const title = 'Warm-up · ' + escHtml(site.name);
    const details = `<p class="text-sm">Worker ${worker.online ? 'online' : 'offline'} · Last heartbeat ${fmtDate(worker.heartbeat)}</p>
      <p class="text-sm">${escHtml(summary)}</p>`;
    if (!['admin', 'superadmin'].includes(state.user.role)) {
      return openModal(`<div class="p-6 space-y-3"><h2>${title}</h2>${details}
        <p>${settings.enabled ? 'Every ' + Number(settings.intervalSeconds) + ' seconds' : 'Disabled'}</p></div>`);
    }
    networkForm(title, details +
      checkField('Enable periodic GET /', 'enabled', settings.enabled) +
      field('Interval in seconds (30–86400)', 'intervalSeconds', settings.intervalSeconds, 'type="number" min="30" max="86400" required') +
      field('Health path (optional)', 'healthPath', settings.healthPath, 'placeholder="/health" maxlength="200"') +
      '<p class="text-xs">When set, the health endpoint must return 2xx. Otherwise GET / must return 2xx or 3xx.</p>',
    'Save', async values => {
      await api('PUT', path, { enabled: !!values.enabled, intervalSeconds: Number(values.intervalSeconds), healthPath: values.healthPath.trim() });
      closeModal();
      toast('Warm-up settings saved');
      refreshWarmup();
    });
  } catch (error) { toast(error.message, 'error'); }
}

const actions = {
  openWarmup, openTelemetrySite, closeModal, openIisImport, openImportedSite, removeImportedSite, openSiteModal, deleteSite, openDeployModal, openGitHubActions, openSiteSecrets,
  showDeploymentLogs, loadRefs, selectScript, openScriptModal, deleteScript, runScript, clearOutput,
  openUserModal, deleteUser, openVaultForm, disconnectGitHub,
  serverPage: () => navigate('serverPage'),
  deploymentsPage: () => navigate('deployments'),
  useRef: (_id, _name, element) => { document.getElementById('deploy-ref').value = element.dataset.ref; },
};
document.addEventListener('click', event => {
  const target = event.target.closest('[data-action]');
  if (target && Object.hasOwn(actions, target.dataset.action)) {
    actions[target.dataset.action](target.dataset.id, target.dataset.name, target);
  }
});

try {
  localStorage.removeItem('dt_token');
  localStorage.removeItem('dt_user');
} catch { }
api('GET', '/auth/me').then(({ user }) => {
  state.user = user;
  showApp();
}).catch(err => showLogin(err.status === 401 ? '' : err.message));
