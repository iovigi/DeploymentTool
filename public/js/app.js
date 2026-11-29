/* ===== STATE ===== */
const state = {
  token: localStorage.getItem('dt_token') || null,
  user: JSON.parse(localStorage.getItem('dt_user') || 'null'),
  page: 'dashboard',
};

/* ===== API ===== */
async function api(method, path, body) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (state.token) opts.headers['Authorization'] = `Bearer ${state.token}`;
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`/api${path}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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

/* ===== MODAL ===== */
function openModal(html) {
  document.getElementById('modal-content').innerHTML = html;
  document.getElementById('modal-overlay').classList.remove('hidden');
}
function closeModal() {
  document.getElementById('modal-overlay').classList.add('hidden');
  document.getElementById('modal-content').innerHTML = '';
}
document.getElementById('modal-overlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeModal();
});

/* ===== AUTH ===== */
document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = document.getElementById('login-username').value.trim();
  const password = document.getElementById('login-password').value;
  const errEl = document.getElementById('login-error');
  errEl.classList.add('hidden');
  try {
    const data = await api('POST', '/auth/login', { username, password });
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('dt_token', data.token);
    localStorage.setItem('dt_user', JSON.stringify(data.user));
    showApp();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

function showApp() {
  document.getElementById('login-view').classList.add('hidden');
  document.getElementById('app-view').classList.remove('hidden');
  document.getElementById('sidebar-user').textContent = `${state.user.username} (${state.user.role})`;
  document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', state.user.role !== 'admin'));
  if (state.user.role !== 'admin' && ['scripts', 'vaultPage', 'operations', 'users', 'dnsPage', 'mailPage', 'hostsPage'].includes(state.page)) state.page = 'dashboard';
  navigate(state.page);
}

function showLogin() {
  document.getElementById('app-view').classList.add('hidden');
  document.getElementById('login-view').classList.remove('hidden');
}

document.getElementById('logout-btn').addEventListener('click', () => {
  state.token = null;
  state.user = null;
  localStorage.removeItem('dt_token');
  localStorage.removeItem('dt_user');
  showLogin();
});

/* ===== ROUTER ===== */
document.querySelectorAll('.nav-link[data-page]').forEach((el) => {
  el.addEventListener('click', () => navigate(el.dataset.page));
});

function navigate(page) {
  state.page = page;
  document.querySelectorAll('.nav-link').forEach((el) => {
    el.classList.toggle('active', el.dataset.page === page);
  });
  const titles = { dashboard: 'Dashboard', sites: 'Sites', deployments: 'Deployments', scripts: 'Scripts', serverPage: 'Server', dnsPage: 'DNS', mailPage: 'Mail', hostsPage: 'Windows Hosts', vaultPage: 'Vault', operations: 'Worker jobs', users: 'Users' };
  document.getElementById('page-title').textContent = titles[page] || page;
  document.getElementById('page-action').innerHTML = '';
  const pages = { dashboard, sites, deployments, scripts, serverPage, vaultPage, operations, users, dnsPage, mailPage, hostsPage };
  if (pages[page]) pages[page]();
}

/* ===== HELPERS ===== */
function badge(status) {
  const label = ['pending', 'running', 'success', 'failed'].includes(status) ? status : 'unknown';
  return `<span class="badge-${label}">${label}</span>`;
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
  content.innerHTML = `<div class="text-slate-400">Loading...</div>`;
  try {
    const [sites, deps] = await Promise.all([api('GET', '/sites'), api('GET', '/deployments')]);
    const successCount = deps.filter((d) => d.status === 'success').length;
    const rate = deps.length ? Math.round((successCount / deps.length) * 100) : 0;
    const recentDeps = deps.slice(0, 10);

    content.innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8">
        ${statCard('🌐', 'Total Sites', sites.length, 'indigo')}
        ${statCard('📦', 'Total Deployments', deps.length, 'violet')}
        ${statCard('✅', 'Success Rate', `${rate}%`, 'green')}
      </div>
      <div class="bg-white rounded-2xl shadow-sm border border-slate-200">
        <div class="px-6 py-4 border-b border-slate-100 font-semibold text-slate-700">Recent Deployments</div>
        <div class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-slate-50 text-slate-500 text-xs uppercase">
              <tr>
                <th class="px-6 py-3 text-left">Site</th>
                <th class="px-6 py-3 text-left">Ref</th>
                <th class="px-6 py-3 text-left">Status</th>
                <th class="px-6 py-3 text-left">By</th>
                <th class="px-6 py-3 text-left">Date</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              ${recentDeps.length ? recentDeps.map((d) => `
                <tr class="hover:bg-slate-50 cursor-pointer" onclick="showDeploymentLogs('${d._id}')">
                  <td class="px-6 py-3 font-medium">${escHtml(d.siteName)}</td>
                  <td class="px-6 py-3 font-mono text-xs">${escHtml(d.gitRef)}</td>
                  <td class="px-6 py-3">${badge(d.status)}</td>
                  <td class="px-6 py-3">${escHtml(d.deployedByUsername || '—')}</td>
                  <td class="px-6 py-3 text-slate-500">${fmtDate(d.createdAt)}</td>
                </tr>`).join('') : '<tr><td colspan="5" class="px-6 py-6 text-center text-slate-400">No deployments yet</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;
  } catch (err) {
    content.innerHTML = `<div class="text-red-500">${escHtml(err.message)}</div>`;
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
  if (state.user.role === 'admin') {
    document.getElementById('page-action').innerHTML = `
      <button onclick="openSiteModal()" class="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors">
        + New Site
      </button>`;
  }
  content.innerHTML = `<div class="text-slate-400">Loading...</div>`;
  try {
    const data = await api('GET', '/sites');
    content.innerHTML = `
      <div class="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-x-auto">
        <table class="w-full text-sm">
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
              <tr class="hover:bg-slate-50">
                <td class="px-6 py-3 font-semibold">${escHtml(s.name)}</td>
                <td class="px-6 py-3 font-mono text-xs text-slate-600">${escHtml(s.physicalPath)}</td>
                <td class="px-6 py-3">${s.provisioning ? badge('pending') : iisStateBadge(s.iisState)}</td>
                <td class="px-6 py-3 text-xs text-slate-500 max-w-xs truncate">${s.gitRepo ? escHtml(s.gitRepo) : '—'}</td>
                <td class="px-6 py-3 text-slate-500 text-xs">${s.lastDeployedAt ? `${escHtml(s.lastDeployedRef || '')} ${fmtDate(s.lastDeployedAt)}` : '—'}</td>
                <td class="px-6 py-3">
                  <div class="flex gap-2 flex-wrap">
                    ${s.gitRepo && !s.provisioning ? `<button onclick="openDeployModal('${s._id}', this.dataset.name)" data-name="${escHtml(s.name)}" class="text-xs bg-indigo-100 text-indigo-700 hover:bg-indigo-200 px-3 py-1 rounded-full font-medium transition-colors">Deploy</button>` : ''}
                    ${(s.gitRepo || s.githubTriggers?.length) && !s.provisioning ? `<button onclick="openGitHubActions('${s._id}')" class="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1 rounded-full">GitHub Actions</button>` : ''}
                    ${state.user.role === 'admin' ? `
                      ${!s.provisioning ? `<button onclick="openSiteSecrets('${s._id}')" class="text-xs bg-emerald-100 text-emerald-800 px-3 py-1 rounded-full">Secrets</button>
                      <button onclick="openSiteModal('${s._id}')" class="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1 rounded-full font-medium transition-colors">Edit</button>` : ''}
                      <button onclick="deleteSite('${s._id}', this.dataset.name)" data-name="${escHtml(s.name)}" class="text-xs bg-red-100 text-red-700 hover:bg-red-200 px-3 py-1 rounded-full font-medium transition-colors">Delete</button>
                    ` : ''}
                  </div>
                </td>
              </tr>`).join('') : '<tr><td colspan="6" class="px-6 py-10 text-center text-slate-400">No sites yet. Create one!</td></tr>'}
          </tbody>
        </table>
      </div>`;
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
          <button type="button" onclick="closeModal()" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">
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
async function openDeployModal(siteId, siteName) {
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
          <button type="button" id="load-refs-btn" onclick="loadRefs('${siteId}')"
            class="mt-2 text-xs text-indigo-600 hover:underline">Load available branches/tags</button>
        </div>
        <div id="deploy-form-error" class="text-red-500 text-sm hidden"></div>
        <div class="flex gap-3">
          <button type="submit" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg transition-colors text-sm">
            🚀 Deploy
          </button>
          <button type="button" onclick="closeModal()" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">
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

async function loadRefs(siteId) {
  const btn = document.getElementById('load-refs-btn');
  const container = document.getElementById('refs-container');
  btn.textContent = 'Loading...';
  btn.disabled = true;
  try {
    const refs = await api('GET', `/sites/${siteId}/refs`);
    const input = document.getElementById('deploy-ref');
    container.innerHTML = refs.map((r) => `
      <button type="button" onclick="document.getElementById('deploy-ref').value=this.dataset.ref" data-ref="${escHtml(r.name)}"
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
        <table class="w-full text-sm">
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
                <td class="px-6 py-3 font-semibold">${escHtml(d.siteName)}</td>
                <td class="px-6 py-3 font-mono text-xs">${escHtml(d.gitRef)}</td>
                <td class="px-6 py-3 font-mono text-xs text-slate-500">${d.resolvedCommit ? escHtml(d.resolvedCommit.slice(0, 8)) : '—'}</td>
                <td class="px-6 py-3">${badge(d.status)}</td>
                <td class="px-6 py-3">${escHtml(d.deployedByUsername || '—')}</td>
                <td class="px-6 py-3 text-slate-500 text-xs">${fmtDate(d.createdAt)}</td>
                <td class="px-6 py-3">
                  <button onclick="showDeploymentLogs('${d._id}')"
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

function showDeploymentLogs(id) {
  openModal(`
    <div class="p-6">
      <div class="flex items-center justify-between mb-4">
        <h2 class="text-lg font-bold text-slate-800">Deployment Logs</h2>
        <span id="dep-status-badge"></span>
      </div>
      <pre id="log-box" class="bg-slate-900 text-slate-100 text-sm rounded-xl p-4 h-96 overflow-y-auto whitespace-pre-wrap"></pre>
      <button onclick="closeModal()" class="mt-4 w-full border border-slate-300 rounded-lg py-2">Close</button>
    </div>`);
  const logBox = document.getElementById('log-box');
  const statusBadge = document.getElementById('dep-status-badge');
  async function refresh() {
    if (!logBox.isConnected || !state.token) return;
    try {
      const record = await api('GET', `/deployments/${id}`);
      statusBadge.innerHTML = badge(record.status);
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
    <button onclick="openScriptModal()" class="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors">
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
              <div class="px-4 py-3 flex items-center justify-between hover:bg-slate-50 cursor-pointer" onclick="selectScript('${s._id}')">
                <div>
                  <div class="font-medium text-sm text-slate-800">${escHtml(s.name)}</div>
                  <div class="text-xs text-slate-400">${s.type}</div>
                </div>
                <div class="flex gap-1">
                  <button onclick="event.stopPropagation(); openScriptModal('${s._id}')" class="text-slate-400 hover:text-indigo-600 text-xs px-2 py-1">✏️</button>
                  <button onclick="event.stopPropagation(); deleteScript('${s._id}', this.dataset.name)" data-name="${escHtml(s.name)}" class="text-slate-400 hover:text-red-500 text-xs px-2 py-1">🗑️</button>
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
              <button id="run-script-btn" onclick="runScript()"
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
              <button onclick="clearOutput()" class="text-xs text-slate-400 hover:text-slate-600">Clear</button>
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
      if (!button.isConnected || !state.token) return;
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
          <button type="button" onclick="closeModal()" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">Cancel</button>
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
  const content = document.getElementById('page-content');
  document.getElementById('page-action').innerHTML = `
    <button onclick="openUserModal()" class="bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors">
      + New User
    </button>`;
  content.innerHTML = `<div class="text-slate-400">Loading...</div>`;
  try {
    const data = await api('GET', '/users');
    content.innerHTML = `
      <div class="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="bg-slate-50 text-slate-500 text-xs uppercase">
            <tr>
              <th class="px-6 py-3 text-left">Username</th>
              <th class="px-6 py-3 text-left">Role</th>
              <th class="px-6 py-3 text-left">Status</th>
              <th class="px-6 py-3 text-left">Created</th>
              <th class="px-6 py-3 text-left">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            ${data.map((u) => `
              <tr class="hover:bg-slate-50">
                <td class="px-6 py-3 font-semibold">${escHtml(u.username)}</td>
                <td class="px-6 py-3">
                  <span class="text-xs font-medium px-2 py-0.5 rounded-full ${u.role === 'admin' ? 'bg-purple-100 text-purple-700' : 'bg-slate-100 text-slate-600'}">
                    ${u.role}
                  </span>
                </td>
                <td class="px-6 py-3">${u.active ? '<span class="badge-success">Active</span>' : '<span class="badge-failed">Inactive</span>'}</td>
                <td class="px-6 py-3 text-slate-500 text-xs">${fmtDate(u.createdAt)}</td>
                <td class="px-6 py-3">
                  <div class="flex gap-2">
                    <button onclick="openUserModal('${u._id}')" class="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1 rounded-full font-medium transition-colors">Edit</button>
                    ${u._id !== state.user._id ? `<button onclick="deleteUser('${u._id}', this.dataset.name)" data-name="${escHtml(u.username)}" class="text-xs bg-red-100 text-red-700 hover:bg-red-200 px-3 py-1 rounded-full font-medium transition-colors">Delete</button>` : ''}
                  </div>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
  } catch (err) {
    content.innerHTML = `<div class="text-red-500">${escHtml(err.message)}</div>`;
  }
}

async function openUserModal(id) {
  let user = null;
  if (id) { try { user = (await api('GET', '/users')).find((u) => u._id === id); } catch {} }
  const v = user || {};

  openModal(`
    <div class="p-6">
      <h2 class="text-lg font-bold text-slate-800 mb-5">${id ? 'Edit User' : 'New User'}</h2>
      <form id="user-form" class="space-y-4">
        <div>
          <label class="block text-sm font-medium text-slate-700 mb-1">Username *</label>
          <input name="username" value="${escHtml(v.username || '')}" ${id ? 'disabled' : ''} required
            class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 ${id ? 'bg-slate-100' : ''}"/>
        </div>
        <div>
          <label class="block text-sm font-medium text-slate-700 mb-1">${id ? 'New Password (leave blank to keep)' : 'Password *'}</label>
          <input name="password" type="password" ${id ? '' : 'required'}
            class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
        </div>
        <div>
          <label class="block text-sm font-medium text-slate-700 mb-1">Role</label>
          <select name="role" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
            <option value="operator" ${v.role !== 'admin' ? 'selected' : ''}>Operator</option>
            <option value="admin" ${v.role === 'admin' ? 'selected' : ''}>Admin</option>
          </select>
        </div>
        ${id ? `
        <div class="flex items-center gap-2">
          <input type="checkbox" name="active" id="user-active" ${v.active !== false ? 'checked' : ''} class="rounded">
          <label for="user-active" class="text-sm text-slate-700">Active</label>
        </div>` : ''}
        <div id="user-form-error" class="text-red-500 text-sm hidden"></div>
        <div class="flex gap-3">
          <button type="submit" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg transition-colors text-sm">
            ${id ? 'Update' : 'Create'} User
          </button>
          <button type="button" onclick="closeModal()" class="flex-1 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">Cancel</button>
        </div>
      </form>
    </div>`);

  document.getElementById('user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const payload = { role: f.get('role') };
    if (!id) { payload.username = f.get('username'); payload.password = f.get('password'); }
    else {
      const pw = f.get('password');
      if (pw) payload.password = pw;
      payload.active = document.getElementById('user-active').checked;
    }
    const errEl = document.getElementById('user-form-error');
    try {
      if (id) await api('PUT', `/users/${id}`, payload);
      else await api('POST', '/users', payload);
      toast(`User ${id ? 'updated' : 'created'}`);
      closeModal();
      users();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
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
  if (state.user.role === 'admin') {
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
    if (!view.isConnected || !state.token) return;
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
    if (!view.isConnected || !state.token) return;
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

async function vaultPage() {
  const content = document.getElementById('page-content');
  document.getElementById('page-action').innerHTML = `<button class="${buttonStyle}" onclick="openVaultForm()">Add or rotate secret</button>`;
  content.textContent = 'Loading…';
  try {
    const entries = await api('GET', '/management/vault');
    if (state.page !== 'vaultPage') return;
    content.innerHTML = `<div class="${panelStyle}">${entries.length ?
      table(['Name', 'Type', 'Updated'], entries.map(entry => [entry.name, entry.kind, fmtDate(entry.updatedAt)])) :
      'No Vault entries yet.'}</div>`;
  } catch (err) { if (state.page === 'vaultPage') content.textContent = err.message; }
}

function openVaultForm() {
  openModal(`<div class="p-6">
    <h2 class="font-semibold mb-4">Add or rotate a Vault secret</h2>
    <form id="vault-form" class="space-y-3">
      <label class="block text-sm">Name<input name="name" required maxlength="64" placeholder="orders-db" class="${inputStyle}"></label>
      <label class="block text-sm">Type<select name="kind" class="${inputStyle}">
        <option value="database">Database</option><option value="smtp">SMTP</option><option value="service">Other service</option>
      </select></label>
      <label class="block text-sm">Secret value<input name="value" type="password" autocomplete="new-password" required class="${inputStyle}"></label>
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
    const admin = state.user.role === 'admin';
    openModal(`<div class="p-6 space-y-4">
      <h2 class="font-semibold text-lg">GitHub Actions</h2>
      <p class="text-sm text-slate-600">${value.repository ? escHtml(value.repository) : 'Set a GitHub HTTPS repository for this site.'}</p>
      ${!value.webhookEnabled ? '<p class="text-sm text-amber-800">The dashboard webhook secret is unset.</p>' : ''}
      ${value.configuredRepository && value.configuredRepository !== value.repository ?
        '<p class="text-sm text-amber-800">Save the triggers again to use this site’s current repository.</p>' : ''}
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
          ${run.deployment ? `<button type="button" class="text-indigo-700 underline" onclick="showDeploymentLogs('${run.deployment.id}')">Deployment ${escHtml(run.deployment.status)}</button>` : ''}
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
          await api('PUT', `/sites/${id}/github`, { triggers });
          toast('GitHub Actions triggers saved');
        } catch (err) { error.textContent = err.message; }
        finally { button.disabled = false; }
      };
    }
    async function refresh() {
      if (!view.isConnected || !state.token) return;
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

/* ===== INIT ===== */
if (state.token) {
  api('GET', '/auth/me').then(({ user }) => {
    state.user = user;
    showApp();
  }).catch(showLogin);
} else {
  showLogin();
}
