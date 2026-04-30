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
  inner.innerHTML = `<span>${type === 'success' ? '✓' : type === 'error' ? '✕' : 'ℹ'}</span> ${msg}`;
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
  if (state.user.role !== 'admin') {
    document.querySelectorAll('.admin-only').forEach((el) => el.classList.add('hidden'));
  }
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
  const titles = { dashboard: 'Dashboard', sites: 'Sites', deployments: 'Deployments', scripts: 'Scripts', users: 'Users' };
  document.getElementById('page-title').textContent = titles[page] || page;
  document.getElementById('page-action').innerHTML = '';
  const pages = { dashboard, sites, deployments, scripts, users };
  if (pages[page]) pages[page]();
}

/* ===== HELPERS ===== */
function badge(status) {
  return `<span class="badge-${status || 'unknown'}">${status || 'unknown'}</span>`;
}
function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString();
}
function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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
    content.innerHTML = `<div class="text-red-500">${err.message}</div>`;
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
                <td class="px-6 py-3">${iisStateBadge(s.iisState)}</td>
                <td class="px-6 py-3 text-xs text-slate-500 max-w-xs truncate">${s.gitRepo ? escHtml(s.gitRepo) : '—'}</td>
                <td class="px-6 py-3 text-slate-500 text-xs">${s.lastDeployedAt ? `${escHtml(s.lastDeployedRef || '')} ${fmtDate(s.lastDeployedAt)}` : '—'}</td>
                <td class="px-6 py-3">
                  <div class="flex gap-2 flex-wrap">
                    ${s.gitRepo ? `<button onclick="openDeployModal('${s._id}','${escHtml(s.name)}')" class="text-xs bg-indigo-100 text-indigo-700 hover:bg-indigo-200 px-3 py-1 rounded-full font-medium transition-colors">Deploy</button>` : ''}
                    ${state.user.role === 'admin' ? `
                      <button onclick="openSiteModal('${s._id}')" class="text-xs bg-slate-100 text-slate-700 hover:bg-slate-200 px-3 py-1 rounded-full font-medium transition-colors">Edit</button>
                      <button onclick="deleteSite('${s._id}','${escHtml(s.name)}')" class="text-xs bg-red-100 text-red-700 hover:bg-red-200 px-3 py-1 rounded-full font-medium transition-colors">Delete</button>
                    ` : ''}
                  </div>
                </td>
              </tr>`).join('') : '<tr><td colspan="6" class="px-6 py-10 text-center text-slate-400">No sites yet. Create one!</td></tr>'}
          </tbody>
        </table>
      </div>`;
  } catch (err) {
    content.innerHTML = `<div class="text-red-500">${err.message}</div>`;
  }
}

function iisStateBadge(state) {
  const map = { Started: 'badge-success', Stopped: 'badge-failed', Unknown: 'badge-unknown' };
  return `<span class="${map[state] || 'badge-unknown'}">${state || 'Unknown'}</span>`;
}

async function openSiteModal(id) {
  let site = null;
  if (id) {
    try { site = await api('GET', `/sites/${id}`); } catch {}
  }
  const v = site || {};
  const bindings = v.bindings || [{ protocol: 'http', port: 80, hostname: '' }];
  const b = bindings[0] || {};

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
            <label class="block text-sm font-medium text-slate-700 mb-1">Physical Path *</label>
            <input name="physicalPath" value="${escHtml(v.physicalPath || '')}" required
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            <p class="text-xs text-slate-400 mt-1">e.g. C:\\inetpub\\wwwroot\\mysite</p>
          </div>
          <div>
            <label class="block text-sm font-medium text-slate-700 mb-1">App Pool Name</label>
            <input name="appPoolName" value="${escHtml(v.appPoolName || '')}" placeholder="${v.name ? v.name + 'Pool' : 'auto'}"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          </div>
          <div>
            <label class="block text-sm font-medium text-slate-700 mb-1">Protocol</label>
            <select name="protocol" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option value="http" ${b.protocol === 'http' ? 'selected' : ''}>HTTP</option>
              <option value="https" ${b.protocol === 'https' ? 'selected' : ''}>HTTPS</option>
            </select>
          </div>
          <div>
            <label class="block text-sm font-medium text-slate-700 mb-1">Port</label>
            <input name="port" type="number" value="${b.port || 80}"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          </div>
          <div>
            <label class="block text-sm font-medium text-slate-700 mb-1">Hostname</label>
            <input name="hostname" value="${escHtml(b.hostname || '')}" placeholder="Leave blank for all"
              class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
          </div>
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

  document.getElementById('site-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const payload = {
      physicalPath: f.get('physicalPath'),
      appPoolName: f.get('appPoolName'),
      bindings: [{ protocol: f.get('protocol'), port: parseInt(f.get('port')), hostname: f.get('hostname') || '' }],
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
      toast(`Site ${id ? 'updated' : 'created'} successfully`);
      closeModal();
      sites();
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
    toast('Site deleted');
    sites();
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
      <button type="button" onclick="document.getElementById('deploy-ref').value='${escHtml(r.name)}'"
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
    content.innerHTML = `<div class="text-red-500">${err.message}</div>`;
  }
}

function showDeploymentLogs(id) {
  openModal(`
    <div class="p-6">
      <div class="flex items-center justify-between mb-4">
        <h2 class="text-lg font-bold text-slate-800">Deployment Logs</h2>
        <span id="dep-status-badge"></span>
      </div>
      <div id="log-box" class="bg-slate-900 rounded-xl p-4 h-96 overflow-y-auto space-y-0.5"></div>
      <button onclick="closeModal()" class="mt-4 w-full border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold py-2 rounded-lg transition-colors text-sm">Close</button>
    </div>`);

  const logBox = document.getElementById('log-box');
  const statusBadge = document.getElementById('dep-status-badge');

  const es = new EventSource(`/api/deployments/${id}/stream?token=${state.token}`);

  es.onmessage = (e) => {
    const data = JSON.parse(e.data);
    if (data.log) {
      const div = document.createElement('div');
      div.className = 'log-line ' + (data.log.includes('ERROR') || data.log.includes('[stderr]') ? 'error' : 'info');
      div.textContent = data.log;
      logBox.appendChild(div);
      logBox.scrollTop = logBox.scrollHeight;
    }
    if (data.status) {
      statusBadge.innerHTML = badge(data.status);
    }
    if (data.done) {
      es.close();
    }
  };
  es.onerror = () => es.close();
}

/* ===== SCRIPTS ===== */
let activeScript = null;
let scriptEventSource = null;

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
                  <button onclick="event.stopPropagation(); deleteScript('${s._id}','${escHtml(s.name)}')" class="text-slate-400 hover:text-red-500 text-xs px-2 py-1">🗑️</button>
                </div>
              </div>`).join('') : '<div class="px-4 py-8 text-center text-slate-400 text-sm">No scripts yet</div>'}
          </div>
        </div>

        <!-- Editor + runner -->
        <div class="lg:col-span-2 space-y-4">
          <div class="bg-white rounded-2xl shadow-sm border border-slate-200">
            <div class="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <div class="flex items-center gap-3">
                <span class="font-semibold text-slate-700 text-sm" id="script-editor-title">Ad-hoc Script</span>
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
    content.innerHTML = `<div class="text-red-500">${err.message}</div>`;
  }
}

async function selectScript(id) {
  try {
    const s = await api('GET', `/scripts/${id}`);
    activeScript = s;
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

function runScript() {
  const content = document.getElementById('script-editor').value;
  const type = document.getElementById('script-type-select').value;
  if (!content.trim()) { toast('Script is empty', 'error'); return; }

  if (scriptEventSource) scriptEventSource.close();

  const output = document.getElementById('script-output');
  output.innerHTML = '';

  const ts = new Date().toLocaleTimeString();
  appendOutput(`▶ Running ${type} script at ${ts}...`, 'text-yellow-400');

  const form = JSON.stringify({ content, type });
  fetch('/api/scripts/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: form,
  }).then(async (res) => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();
      for (const part of parts) {
        if (!part.startsWith('data:')) continue;
        try {
          const data = JSON.parse(part.slice(5).trim());
          if (data.log) appendOutput(data.log, data.log.includes('[stderr]') ? 'text-red-400' : 'text-green-300');
          if (data.done) appendOutput(`✓ Exited with code ${data.exitCode}`, data.exitCode === 0 ? 'text-green-400' : 'text-red-400');
        } catch {}
      }
    }
  }).catch((err) => appendOutput(`Error: ${err.message}`, 'text-red-400'));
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
                    ${u._id !== state.user._id ? `<button onclick="deleteUser('${u._id}','${escHtml(u.username)}')" class="text-xs bg-red-100 text-red-700 hover:bg-red-200 px-3 py-1 rounded-full font-medium transition-colors">Delete</button>` : ''}
                  </div>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
  } catch (err) {
    content.innerHTML = `<div class="text-red-500">${err.message}</div>`;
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

/* ===== INIT ===== */
if (state.token && state.user) {
  showApp();
} else {
  document.getElementById('login-view').classList.remove('hidden');
}
