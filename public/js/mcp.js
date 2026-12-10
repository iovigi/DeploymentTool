const mcpConsent = new URLSearchParams(location.hash.slice(1)).get('request');
const mcpRoleLabels = { mail_reader: 'Mail viewer' };
let pendingMcpConsent = location.pathname === '/mcp-connect.html' && /^[A-Za-z0-9_-]{43}$/.test(mcpConsent || '') ? mcpConsent : null;
if (pendingMcpConsent) history.replaceState(null, '', location.pathname);

function mcpGuide(url) {
  const endpoint = escHtml(url || 'https://your-dashboard.example/mcp');
  return `<section class="${panelStyle}">
    <h2 class="text-lg font-semibold">Connect an MCP client</h2>
    <p class="mt-2">Use this Streamable HTTP endpoint and sign in to DeploymentTool when the client opens the consent page.</p>
    <code class="block py-2 break-all">${endpoint}</code>
    ${url ? '' : '<p class="text-sm text-red-700">Set PUBLIC_ORIGIN to the dashboard’s exact HTTPS origin to enable OAuth.</p>'}
    <dl class="mt-4 space-y-4">
      <div><dt class="font-semibold">ChatGPT</dt><dd>In Apps settings, enable the option to add a custom MCP app, add the endpoint, select OAuth and connect. Availability depends on your plan. <a class="text-action" href="https://help.openai.com/en/articles/12584461">ChatGPT instructions</a></dd></div>
      <div><dt class="font-semibold">ChatGPT Work</dt><dd>Ask a workspace admin to add or approve the MCP app under Workspace Settings → Apps. Open the published app in your workspace and connect with your own DeploymentTool account.</dd></div>
      <div><dt class="font-semibold">Claude</dt><dd>In Customize → Connectors, choose + Add → Add custom connector. Enter the endpoint and connect. In a managed workspace, the owner may need to add the connector first. <a class="text-action" href="https://support.claude.com/en/articles/11175166">Claude instructions</a></dd></div>
      <div><dt class="font-semibold">Claude Cowork</dt><dd>Add the same remote connector in Claude, then connect it and enable it for your Cowork session. Claude brokers remote connectors, so its backend needs to reach the HTTPS endpoint.</dd></div>
      <div><dt class="font-semibold">Codex</dt><dd><pre class="overflow-auto">codex mcp add deploymenttool --url ${endpoint}
codex mcp login deploymenttool --oauth-client-registration dcr</pre>Or set <code>bearer_token_env_var = "DEPLOYMENTTOOL_MCP_TOKEN"</code> in the server’s Codex config and load a token into that environment variable. <a class="text-action" href="https://developers.openai.com/codex/mcp/">Codex instructions</a></dd></div>
      <div><dt class="font-semibold">Claude Code</dt><dd><pre class="overflow-auto">claude mcp add --transport http deploymenttool ${endpoint}</pre>Open <code>/mcp</code> in Claude Code and authenticate when prompted. <a class="text-action" href="https://code.claude.com/docs/en/mcp">Claude Code instructions</a></dd></div>
    </dl>
    <p class="mt-4 text-sm text-slate-600">Cloud-hosted clients need to reach the endpoint and OAuth discovery URLs over HTTPS. A client on your machine can use an endpoint it can reach privately.</p>
  </section>`;
}

async function mcpConnections() {
  const view = document.getElementById('page-content');
  view.textContent = 'Loading MCP connections…';
  try {
    const [config, sites, consent] = await Promise.all([
      api('GET', '/mcp-access'),
      api('GET', '/sites'),
      pendingMcpConsent ? api('GET', '/mcp-access/consent/' + pendingMcpConsent) : null,
    ]);
    if (state.page !== 'mcpConnections') return;
    view.innerHTML = `<div class="space-y-4">
      <section class="${panelStyle}">
        <h2 class="text-lg font-semibold">${consent ? 'Authorize an MCP connection' : 'Create a scoped MCP token'}</h2>
        ${consent ? `<p class="mt-2"><strong>${escHtml(consent.name)}</strong> requests access. It will receive the authorization at <strong>${escHtml(consent.destination)}</strong>.</p>` : ''}
        <form id="mcp-grant" class="mt-4 space-y-3">
          ${consent ? '' : field('Connection name', 'name', '', 'required maxlength="100"')}
          <label class="block">Role<select name="role" class="${inputStyle}">
            ${config.roles.map(role => `<option value="${role}">${mcpRoleLabels[role] || roleLabels[role]}</option>`).join('')}
          </select></label>
          ${checkField('All projects available to my account', 'allProjects', false)}
          <fieldset id="mcp-projects" class="border rounded-lg max-h-40 overflow-auto p-2 text-sm"><legend>Projects</legend>
            ${sites.length ? sites.map(site => `<label class="block py-1"><input name="projectIds" type="checkbox" value="${site._id}"> ${escHtml(site.name)}</label>`).join('') : 'No projects available.'}
          </fieldset>
          <p id="mcp-grant-info" class="text-sm text-slate-600">Choose the projects the client can see. Viewer access can read site health and deployment history.</p>
          <p id="mcp-grant-error" role="alert" class="text-sm text-red-700"></p>
          <button type="submit" class="${buttonStyle}">${consent ? 'Authorize' : 'Create token'}</button>
          ${consent ? `<button id="mcp-deny" type="button" class="${secondaryButton}">Deny</button>` : ''}
        </form>
        <div id="mcp-token-result" hidden class="mt-4"></div>
      </section>
      ${consent ? '' : `<section class="${panelStyle}"><h2 class="mb-3 text-lg font-semibold">My connections</h2>
        ${config.grants.length ? actionTable(['Connection', 'Role', 'Projects', 'Expires'], config.grants.map(grant => [
          grant.name, mcpRoleLabels[grant.role] || roleLabels[grant.role], grant.allProjects ? 'All allowed' : grant.projectIds.length, fmtDate(grant.expiresAt),
        ]), i => `<button class="text-action" type="button" data-mcp-revoke="${config.grants[i]._id}">Revoke</button>`) : '<p>No active connections.</p>'}
      </section>`}
      ${mcpGuide(config.url)}
    </div>`;
    const form = view.querySelector('#mcp-grant');
    const role = form.elements.role;
    const all = form.elements.allProjects;
    const projects = form.querySelector('#mcp-projects');
    const error = form.querySelector('#mcp-grant-error');
    const info = form.querySelector('#mcp-grant-info');
    function updateRole() {
      if (role.value === 'superadmin') all.checked = true;
      if (role.value === 'mail_reader') all.checked = false;
      all.disabled = ['superadmin', 'mail_reader'].includes(role.value);
      projects.hidden = all.checked || role.value === 'mail_reader';
      const descriptions = {
        superadmin: 'Full server access includes IIS provisioning, mail administration, DNS, approved scripts and IIS restart.',
        admin: 'Manage GitHub triggers, deploy and view the selected projects.',
        operator: 'Deploy and view the selected projects.',
        viewer: 'View site health and deployment history for the selected projects.',
        mail_reader: 'Read hMailServer configuration and the results of this connection’s mail inspections.',
      };
      info.textContent = descriptions[role.value];
    }
    role.onchange = all.onchange = updateRole;
    updateRole();
    const path = consent ? '/mcp-access/consent/' + pendingMcpConsent : '/mcp-access';
    async function submit(approved) {
      const buttons = [...form.querySelectorAll('button')];
      buttons.forEach(button => { button.disabled = true; });
      error.textContent = '';
      try {
        const data = await api('POST', path, {
          approved, name: form.elements.name?.value, role: role.value,
          allProjects: all.checked, projectIds: all.checked ? [] : new FormData(form).getAll('projectIds'),
        });
        if (consent) {
          pendingMcpConsent = null;
          location.assign(data.redirect);
          return;
        }
        await mcpConnections();
        if (state.page !== 'mcpConnections') return;
        const result = view.querySelector('#mcp-token-result');
        result.hidden = false;
        result.innerHTML = `<label class="block font-semibold">Copy the token now<input class="${inputStyle}" readonly></label>`;
        const token = result.querySelector('input');
        token.value = data.token;
        token.select();
      } catch (failure) { error.textContent = failure.message; }
      finally { buttons.forEach(button => { button.disabled = false; }); }
    }
    form.onsubmit = event => {
      event.preventDefault();
      if (role.value !== 'superadmin' || confirm('Grant this MCP connection full server administration?')) submit(true);
    };
    const deny = form.querySelector('#mcp-deny');
    if (deny) deny.onclick = () => submit(false);
    view.querySelectorAll('[data-mcp-revoke]').forEach(button => {
      button.onclick = async () => {
        if (!confirm('Revoke access for this MCP connection?')) return;
        try {
          await api('DELETE', '/mcp-access/' + button.dataset.mcpRevoke);
          await mcpConnections();
        } catch (failure) { toast(failure.message, 'error'); }
      };
    });
  } catch (error) {
    if (state.page === 'mcpConnections') {
      view.textContent = error.message;
      if (pendingMcpConsent) {
        const dismiss = document.createElement('button');
        dismiss.className = secondaryButton;
        dismiss.textContent = 'Return to connections';
        dismiss.onclick = () => { pendingMcpConsent = null; mcpConnections(); };
        view.append(' ', dismiss);
      }
    }
  }
}
