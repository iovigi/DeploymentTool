const secondaryButton = 'border border-slate-300 rounded-lg px-3 py-2 text-sm hover:bg-slate-50';

function field(label, name, value = '', attributes = '') {
  return `<label class="block text-sm text-slate-700">${label}<input name="${name}" value="${escHtml(value)}" class="${inputStyle}" ${attributes}></label>`;
}

function checkField(label, name, checked) {
  return `<label class="block text-sm"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}> ${label}</label>`;
}

function networkForm(title, fields, submitLabel, onSubmit) {
  openModal(`<div class="p-6 space-y-4"><h2 class="font-semibold text-lg">${title}</h2>
    <form id="network-form" class="space-y-3">${fields}
      <p data-error class="text-sm text-red-700 whitespace-pre-wrap" role="alert"></p>
      <button type="submit" class="${buttonStyle}">${submitLabel}</button>
    </form></div>`);
  handleNetworkForm(document.getElementById('network-form'), onSubmit);
}

function handleNetworkForm(form, onSubmit) {
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('[type=submit]');
    const error = form.querySelector('[data-error]');
    button.disabled = true;
    error.textContent = '';
    try { await onSubmit(Object.fromEntries(new FormData(form))); }
    catch (err) { if (error.isConnected) error.textContent = err.message; }
    finally { button.disabled = false; }
  };
}

async function networkJob(method, path, payload) {
  return waitForJob(await api(method, '/network' + path, payload));
}

async function waitForJob(job) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 1500));
    const value = await api('GET', '/management/operations/' + job._id);
    if (value.status === 'success') return value.result;
    if (value.status === 'failed') throw new Error(value.error || 'Worker job failed');
  }
  throw new Error('The worker job is still queued or running. See Worker jobs for ' + job._id);
}

function actionTable(headers, rows, action) {
  return `<div class="overflow-auto"><table class="w-full text-left text-sm">
    <thead class="text-slate-500"><tr>${headers.map(header => `<th class="p-2">${escHtml(header)}</th>`).join('')}
      <th class="p-2">Actions</th></tr></thead>
    <tbody class="divide-y divide-slate-100">${rows.map((row, index) => `<tr>
      ${row.map(cell => `<td class="p-2 align-top break-all">${escHtml(cell)}</td>`).join('')}
      <td class="p-2 whitespace-nowrap">${action(index)}</td></tr>`).join('')}</tbody>
  </table></div>`;
}

function navigationButtons(page, pages, prefix) {
  return `<div class="flex items-center gap-3 mt-3 text-sm">
    <button type="button" class="${secondaryButton}" data-${prefix}="prev" ${page <= 1 ? 'disabled' : ''}>Previous</button>
    <span>Page ${page} of ${Math.max(1, pages)}</span>
    <button type="button" class="${secondaryButton}" data-${prefix}="next" ${page >= pages ? 'disabled' : ''}>Next</button>
  </div>`;
}

let cloudflareReturn;
const cloudflareQuery = new URLSearchParams(location.search);
if (cloudflareQuery.get('cloudflare') === 'oauth') {
  cloudflareReturn = cloudflareQuery;
  history.replaceState(null, '', location.pathname);
}

async function finishCloudflareSignIn() {
  const params = cloudflareReturn;
  cloudflareReturn = null;
  if (params.has('error')) return toast('Cloudflare sign-in was cancelled or declined.', 'error');
  try {
    await api('POST', '/network/cloudflare/oauth/complete', {
      state: params.get('state'), code: params.get('code'), iss: params.get('iss') || undefined,
    });
    toast('Cloudflare connected');
    if (state.page === 'dnsPage') dnsPage();
  } catch (error) { toast(error.message, 'error'); }
}

function connectCloudflareToken(reload) {
  networkForm('Connect with an API token',
    `<p class="text-sm text-slate-600">Use an API token with Zone Read and DNS Edit on the zones you want to manage.</p>
     ${field('Cloudflare API token', 'token', '', 'type="password" autocomplete="off" required')}`,
    'Connect with token', async values => {
      await api('PUT', '/network/cloudflare', values);
      closeModal();
      reload();
    });
}

async function dnsPage() {
  const view = document.getElementById('page-content');
  const layout = document.createElement('div');
  layout.className = 'space-y-4';
  view.replaceChildren(layout);
  layout.textContent = 'Loading Cloudflare…';
  let status;
  try { status = await api('GET', '/network/cloudflare'); }
  catch (err) { layout.textContent = err.message; return; }
  if (!layout.isConnected) return;

  layout.innerHTML = `<section class="${panelStyle} flex flex-wrap gap-3 items-center">
      <div class="grow"><h2 class="font-semibold">Cloudflare</h2><p class="text-sm text-slate-500">${status.connected ?
        (status.mode === 'oauth' ? 'Connected with Cloudflare sign-in' : 'Connected with an API token') :
        (status.oauthAvailable ? 'Sign in to Cloudflare to manage DNS zones.' : 'Set PUBLIC_ORIGIN to the dashboard HTTPS origin to enable Cloudflare sign-in.')}</p></div>
      ${status.oauthAvailable ? `<button id="cloudflare-connect" class="${buttonStyle}">${status.connected ? 'Reconnect with Cloudflare' : 'Connect Cloudflare'}</button>` : ''}
      <button id="cloudflare-token" class="${secondaryButton}">Use API token</button>
      ${status.connected ? `<button id="cloudflare-disconnect" class="${secondaryButton}">Disconnect</button>` : ''}
    </section>
    <section id="cloudflare-zones" class="${panelStyle}" hidden></section>
    <section id="cloudflare-records" class="${panelStyle}" hidden></section>`;
  const connectButton = layout.querySelector('#cloudflare-connect');
  if (connectButton) connectButton.onclick = async () => {
    connectButton.disabled = true;
    try {
      const { authorizationUrl } = await api('POST', '/network/cloudflare/oauth/start');
      location.assign(authorizationUrl);
    } catch (error) {
      connectButton.disabled = false;
      toast(error.message, 'error');
    }
  };
  layout.querySelector('#cloudflare-token').onclick = () => connectCloudflareToken(dnsPage);
  if (!status.connected) return;
  layout.querySelector('#cloudflare-disconnect').onclick = async () => {
    if (!confirm('Disconnect DeploymentTool from Cloudflare?')) return;
    try {
      await api('DELETE', '/network/cloudflare');
      dnsPage();
    } catch (err) { toast(err.message, 'error'); }
  };

  const zonesPanel = layout.querySelector('#cloudflare-zones');
  const recordsPanel = layout.querySelector('#cloudflare-records');
  let zonePage = 1;
  let recordPage = 1;
  let selected;
  let zoneName = '';
  let recordName = '';
  let requestNumber = 0;

  const recordUrl = () => '/network/cloudflare/zones/' + selected.id + '/records';
  async function showRecords() {
    const current = ++requestNumber;
    const params = new URLSearchParams({ page: recordPage, name: recordName });
    recordsPanel.hidden = false;
    recordsPanel.textContent = 'Loading records…';
    try {
      const data = await api('GET', recordUrl() + '?' + params);
      if (current !== requestNumber || !recordsPanel.isConnected) return;
      recordsPanel.innerHTML = `<div class="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h2 class="font-semibold">${escHtml(selected.name)}</h2>
        <div class="flex gap-2"><button id="dns-guide" class="${secondaryButton}">IIS / SMTP setup</button>
        <button id="dns-new" class="${buttonStyle}">Add record</button></div>
      </div>
      <form id="dns-record-search" class="flex gap-2 mb-2">${field('Filter by name', 'name', recordName)}
        <button class="${secondaryButton} self-end">Search</button></form>
      ${data.items.length ? actionTable(['Type', 'Name', 'Content or data', 'TTL', 'Proxy'], data.items.map(record => [
        record.type, record.name, record.content || (record.data && JSON.stringify(record.data)), record.ttl === 1 ? 'Auto' : record.ttl,
        record.proxied ? 'Proxied' : 'DNS only',
      ]), index => `<button type="button" data-edit="${index}" class="text-indigo-700 mr-3">Edit</button>
        <button type="button" data-delete="${index}" class="text-red-700">Delete</button>`) : '<p class="text-sm text-slate-500">No matching records.</p>'}
      ${navigationButtons(recordPage, data.pagination?.total_pages || recordPage, 'record-page')}`;
      const url = recordUrl();
      recordsPanel.querySelector('#dns-record-search').onsubmit = event => {
        event.preventDefault();
        recordName = new FormData(event.currentTarget).get('name').trim();
        recordPage = 1;
        showRecords();
      };
      recordsPanel.querySelectorAll('[data-record-page]').forEach(button => button.onclick = () => {
        recordPage += button.dataset.recordPage === 'next' ? 1 : -1;
        showRecords();
      });
      recordsPanel.querySelector('#dns-guide').onclick = () => openDnsGuide(selected, status.publicIp, url, showRecords);
      recordsPanel.querySelector('#dns-new').onclick = () => dnsRecordForm(url, {}, showRecords);
      recordsPanel.querySelectorAll('[data-edit]').forEach(button => button.onclick = () =>
        dnsRecordForm(url, data.items[button.dataset.edit], showRecords));
      recordsPanel.querySelectorAll('[data-delete]').forEach(button => button.onclick = async () => {
        const record = data.items[button.dataset.delete];
        if (!confirm(`Delete ${record.type} ${record.name} from Cloudflare?`)) return;
        try {
          await api('DELETE', url + '/' + record.id);
          showRecords();
        } catch (err) { toast(err.message, 'error'); }
      });
    } catch (err) { if (current === requestNumber) recordsPanel.textContent = err.message; }
  }

  async function showZones() {
    zonesPanel.hidden = false;
    zonesPanel.textContent = 'Loading zones…';
    try {
      const data = await api('GET', '/network/cloudflare/zones?' + new URLSearchParams({ page: zonePage, name: zoneName }));
      if (!zonesPanel.isConnected) return;
      zonesPanel.innerHTML = `<div class="flex flex-wrap gap-3 items-end">
        <form id="dns-zone-search" class="flex gap-2">${field('Find zone', 'name', zoneName, 'placeholder="example.com"')}
          <button class="${secondaryButton} self-end">Search</button></form>
        <label class="text-sm">Cloudflare zone<select id="dns-zone-select" class="${inputStyle}">
          <option value="">Choose a zone</option>${data.items.map((zone, index) => `<option value="${index}">${escHtml(zone.name)}</option>`).join('')}
        </select></label></div>
        ${navigationButtons(zonePage, data.pagination?.total_pages || zonePage, 'zone-page')}`;
      const select = zonesPanel.querySelector('#dns-zone-select');
      const currentRegion = data.items.findIndex(zone => zone.id === selected?.id);
      if (currentRegion >= 0) select.value = currentRegion;
      if (!selected && data.items.length === 1) { select.value = '0'; selected = data.items[0]; showRecords(); }
      select.onchange = () => {
        selected = data.items[select.value];
        recordPage = 1;
        recordName = '';
        if (selected) showRecords();
        else { requestNumber++; recordsPanel.hidden = true; }
      };
      zonesPanel.querySelector('#dns-zone-search').onsubmit = event => {
        event.preventDefault();
        zoneName = new FormData(event.currentTarget).get('name').trim();
        zonePage = 1;
        showZones();
      };
      zonesPanel.querySelectorAll('[data-zone-page]').forEach(button => button.onclick = () => {
        zonePage += button.dataset.zonePage === 'next' ? 1 : -1;
        showZones();
      });
    } catch (err) { zonesPanel.textContent = err.message; }
  }
  showZones();
}

const commonRecordTypes = ['A', 'AAAA', 'CAA', 'CERT', 'CNAME', 'DNSKEY', 'DS', 'HTTPS', 'LOC', 'MX', 'NAPTR',
  'NS', 'OPENPGPKEY', 'PTR', 'SMIMEA', 'SRV', 'SSHFP', 'SVCB', 'TLSA', 'TXT', 'URI'];

function dnsRecordForm(url, record, refresh) {
  const options = Object.fromEntries(['data', 'settings', 'tags', 'comment'].filter(key => record[key] != null)
    .map(key => [key, record[key]]));
  const initialProxy = ((!record.id || record.proxiable) && typeof record.proxied === 'boolean') ? String(record.proxied) : '';
  networkForm(record.id ? 'Edit DNS record' : 'Add DNS record', `
    ${field('Type', 'type', record.type, 'list="dns-types" required maxlength="16"')}
    <datalist id="dns-types">${commonRecordTypes.map(type => `<option value="${type}">`).join('')}</datalist>
    ${field('Name', 'name', record.name, 'placeholder="app.example.com" required')}
    <label class="block text-sm">Content<textarea name="content" rows="2" class="${inputStyle}">${escHtml(record.data ? '' : record.content)}</textarea></label>
    <div class="grid grid-cols-2 gap-3">
      ${field('TTL (1 = Auto)', 'ttl', record.ttl ?? 1, 'type="number" min="1" max="86400"')}
      ${field('Priority', 'priority', record.priority, 'type="number" min="0" max="65535"')}
    </div>
    <label class="block text-sm">Proxy mode<select name="proxied" class="${inputStyle}">
      <option value="">Provider default</option>
      <option value="false" ${initialProxy === 'false' ? 'selected' : ''}>DNS only</option>
      <option value="true" ${initialProxy === 'true' ? 'selected' : ''}>Proxied</option>
    </select></label>
    <label class="block text-sm">Advanced fields (JSON)
      <textarea name="options" rows="5" class="${inputStyle} font-mono" placeholder='{"data": {"priority": 1, "weight": 1, "port": 443, "target": "service.example.com"}}'>${escHtml(Object.keys(options).length ? JSON.stringify(options, null, 2) : '')}</textarea></label>
    <p class="text-xs text-slate-500">Use data for structured records. Advanced fields also accept comment, tags and settings.</p>`,
    'Save record', async values => {
      let extra;
      try { extra = JSON.parse(values.options || '{}'); }
      catch { throw new Error('Advanced fields must be valid JSON'); }
      if (!extra || Array.isArray(extra) || typeof extra !== 'object' ||
          Object.keys(extra).some(key => !['data', 'settings', 'tags', 'comment'].includes(key))) {
        throw new Error('Use data, settings, tags or comment in advanced fields');
      }
      const body = {
        ...extra, type: values.type.trim().toUpperCase(), name: values.name.trim(),
        ...(values.content && { content: values.content }),
        ...(values.ttl && { ttl: Number(values.ttl) }),
        ...(values.priority && { priority: Number(values.priority) }),
        ...(values.proxied !== '' && { proxied: values.proxied === 'true' }),
      };
      if (record.id && body.type !== record.type) delete body.proxied; // Let Cloudflare validate the new record type.
      await api(record.id ? 'PATCH' : 'POST', record.id ? url + '/' + record.id : url, body);
      closeModal();
      refresh();
    });
}

function openDnsGuide(zone, defaultIp, url, refresh, previous = {}) {
  networkForm('IIS and SMTP DNS setup', `
    <label class="block text-sm">Service<select name="purpose" class="${inputStyle}">
      <option value="iis">IIS website</option><option value="mail">hMailServer / SMTP</option>
    </select></label>
    ${field('Domain or website hostname', 'domain', previous.domain || zone.name, 'required')}
    ${field('Public server IPv4 or IPv6', 'ip', previous.ip || defaultIp, 'required')}
    <div data-iis>${checkField('Proxy website traffic through Cloudflare', 'proxied', previous.proxied)}</div>
    <div data-mail hidden class="space-y-2">
      ${field('Mail server hostname', 'mailHost', previous.mailHost || ('mail.' + zone.name))}
      ${field('DKIM selector (optional)', 'selector', previous.selector)}
      ${field('DKIM public key (optional)', 'dkimPublicKey', previous.dkimPublicKey)}
    </div>`,
    'Preview records', async values => {
      const input = { purpose: values.purpose, domain: values.domain, ip: values.ip };
      Object.assign(input, values.purpose === 'mail' ? {
        mailHost: values.mailHost,
        ...(values.selector && { selector: values.selector }),
        ...(values.dkimPublicKey && { dkimPublicKey: values.dkimPublicKey }),
      } : { proxied: values.proxied === 'on' });
      const preview = await api('POST', '/network/dns/preview', input);
      showDnsDrafts(zone, input, preview, url, refresh);
    });
  const form = document.getElementById('network-form');
  form.elements.purpose.value = previous.purpose || 'iis';
  form.elements.purpose.onchange = () => {
    form.querySelector('[data-iis]').hidden = form.elements.purpose.value === 'mail';
    form.querySelector('[data-mail]').hidden = form.elements.purpose.value !== 'mail';
  };
  form.elements.purpose.onchange();
}

function showDnsDrafts(zone, input, preview, url, refresh) {
  openModal(`<div class="p-6 space-y-4"><h2 class="font-semibold">Review suggested DNS records</h2>
    ${actionTable(['Type', 'Name', 'Value'], preview.records.map(record => [record.type, record.name, record.content]),
      index => `<button type="button" class="text-indigo-700" data-draft="${index}">Use draft</button>`)}
    <ul class="list-disc ml-5 space-y-2 text-sm text-slate-700">${preview.hints.map(hint => `<li>${escHtml(hint)}</li>`).join('')}</ul>
    ${input.purpose === 'iis' ? `<button id="guide-bind-iis" class="${buttonStyle}">Add IIS binding</button>` : ''}
    <button id="guide-back" class="${secondaryButton}">Back</button>
  </div>`);
  document.querySelectorAll('[data-draft]').forEach(button => button.onclick = () =>
    dnsRecordForm(url, preview.records[button.dataset.draft], () => {
      refresh();
      showDnsDrafts(zone, input, preview, url, refresh);
    }));
  document.getElementById('guide-back').onclick = () => openDnsGuide(zone, input.ip, url, refresh, input);
  const bind = document.getElementById('guide-bind-iis');
  if (bind) bind.onclick = () => bindIisForm(input.domain);
}

async function bindIisForm(hostname) {
  try {
    const sites = (await api('GET', '/sites')).filter(site => !site.provisioning && !site.iisImport?.readOnly);
    if (!sites.length) throw new Error('Create a managed IIS site first');
    networkForm('Add IIS hostname binding', `
      <label class="block text-sm">Site<select name="site" class="${inputStyle}">
        ${sites.map(site => `<option value="${site._id}">${escHtml(site.name)}</option>`).join('')}
      </select></label>
      ${field('Hostname', 'hostname', hostname, 'required')}
      <label class="block text-sm">Protocol<select name="protocol" class="${inputStyle}">
        <option value="http">HTTP</option><option value="https">HTTPS</option>
      </select></label>
      ${field('Port', 'port', 80, 'type="number" min="1" max="65535" required')}
      <div hidden data-certificate>${field('Installed certificate thumbprint', 'certificateThumbprint')}</div>`,
      'Queue IIS binding', async values => {
        await api('POST', '/network/iis/bind', { id: values.site, binding: {
          hostname: values.hostname, protocol: values.protocol, port: Number(values.port),
          ...(values.protocol === 'https' && { certificateThumbprint: values.certificateThumbprint.trim() }),
        } });
        closeModal();
        navigate('operations');
      });
    const form = document.getElementById('network-form');
    form.elements.protocol.onchange = () => {
      const secure = form.elements.protocol.value === 'https';
      form.elements.port.value = secure ? 443 : 80;
      form.querySelector('[data-certificate]').hidden = !secure;
      form.elements.certificateThumbprint.required = secure;
    };
  } catch (err) { toast(err.message, 'error'); }
}

async function mailPage() {
  const view = document.getElementById('page-content');
  const layout = document.createElement('div');
  layout.className = 'space-y-4';
  view.replaceChildren(layout);
  let domain;
  let offset = 0;
  let generation = 0;

  function saveMail(title, fields, endpoint, payload) {
    networkForm(title, fields, 'Save in hMailServer', async values => {
      await networkJob('PUT', '/mail/' + endpoint, payload(values));
      closeModal();
      load();
    });
  }

  function domainForm(existing = {}) {
    saveMail(existing.name ? 'Edit mail domain' : 'Add mail domain', `
      ${field('Mail domain', 'domain', existing.name, `required placeholder="example.com" ${existing.name ? 'readonly' : ''}`)}
      ${checkField('Accept mail for this domain', 'active', existing.active !== false)}`, 'domains',
    values => ({ domain: values.domain, active: values.active === 'on' }));
  }

  function mailboxForm(existing = {}) {
    const selected = domain;
    saveMail(existing.address ? 'Edit mailbox' : 'Add mailbox', `
      ${field('Mailbox address', 'address', existing.address, `type="email" required placeholder="user@${escHtml(selected)}" ${existing.address ? 'readonly' : ''}`)}
      ${existing.activeDirectory ? '<p class="text-sm text-slate-600">Password is managed by Active Directory.</p>' :
        field(existing.address ? 'New password (optional)' : 'Mailbox password', 'password', '',
          `type="password" autocomplete="new-password" minlength="12" maxlength="256" ${existing.address ? '' : 'required'}`)}
      ${field('Forward to (optional)', 'forwardTo', existing.forwardTo, 'type="email" placeholder="destination@example.net"')}
      ${checkField('Keep a copy in this mailbox when forwarding', 'keepOriginal', existing.keepOriginal !== false)}
      ${checkField('Mailbox enabled', 'active', existing.active !== false)}`, 'accounts',
    values => ({
      domain: selected, address: values.address, forwardTo: values.forwardTo || null,
      keepOriginal: values.keepOriginal === 'on', active: values.active === 'on',
      ...(values.password && { password: values.password }),
    }));
  }

  function aliasForm(existing = {}) {
    const selected = domain;
    saveMail(existing.address ? 'Edit mail alias' : 'Add mail alias', `
      <p class="text-sm text-slate-600">An alias forwards mail without storing a mailbox copy.</p>
      ${field('Alias address', 'address', existing.address, `type="email" required placeholder="info@${escHtml(selected)}" ${existing.address ? 'readonly' : ''}`)}
      ${field('Forward to', 'target', existing.target, 'type="email" required')}
      ${checkField('Alias enabled', 'active', existing.active !== false)}`, 'aliases',
    values => ({ domain: selected, address: values.address, target: values.target, active: values.active === 'on' }));
  }

  async function load() {
    const request = ++generation;
    layout.textContent = 'Reading hMailServer through the Windows worker…';
    try {
      const data = await networkJob('POST', '/mail/read', { ...(domain && { domain }), offset });
      if (!layout.isConnected || request !== generation) return;
      const dkim = data.dkim || {};
      const listing = domain ? `
        <section class="${panelStyle}"><h2 class="font-semibold mb-2">DKIM signing</h2>
          <p class="text-sm text-slate-600 mb-2">${dkim.enabled ? `Outgoing mail is signed with selector <b>${escHtml(dkim.selector || '')}</b>.` :
            'Outgoing mail is not signed. Enable DKIM so receivers can verify mail from this domain.'}
            ${dkim.enabled && !dkim.managed ? ' The key is managed outside DeploymentTool; rotate to replace it with a managed key.' : ''}</p>
          ${dkim.dns ? `<p class="text-sm text-slate-600">Publish this TXT record in DNS (DNS only, not proxied):</p>
            <label class="block text-sm mt-2">Name<input readonly class="${inputStyle} font-mono" value="${escHtml(dkim.dns.name)}"></label>
            <label class="block text-sm mt-2">Value<textarea readonly rows="4" class="${inputStyle} font-mono text-xs">${escHtml(dkim.dns.value)}</textarea></label>` : ''}
          <div class="flex flex-wrap gap-2 mt-3">
            <button id="dkim-enable" class="${buttonStyle}">${dkim.enabled ? 'Show record / re-apply' : 'Enable DKIM'}</button>
            ${dkim.enabled ? `<button id="dkim-rotate" class="${secondaryButton}">Rotate key</button>
              <button id="dkim-disable" class="${secondaryButton}">Disable</button>` : ''}
          </div>
        </section>
        <section class="${panelStyle}"><h2 class="font-semibold mb-2">Mailboxes</h2>
          ${data.accounts.length ? actionTable(['Address', 'State', 'Forward to', 'Keep copy'],
            data.accounts.map(account => [account.address, account.active ? 'Enabled' : 'Disabled',
              account.forwardTo || '—', account.forwardTo ? (account.keepOriginal ? 'Yes' : 'No') : '—']),
            index => `<button class="text-indigo-700" data-mailbox="${index}">Edit</button>`) :
            '<p class="text-sm text-slate-500">No mailboxes on this page.</p>'}
        </section>
        <section class="${panelStyle}"><h2 class="font-semibold mb-2">Aliases</h2>
          ${data.aliases.length ? actionTable(['Address', 'Forward to', 'State'],
            data.aliases.map(alias => [alias.address, alias.target, alias.active ? 'Enabled' : 'Disabled']),
            index => `<button class="text-indigo-700" data-alias="${index}">Edit</button>`) :
            '<p class="text-sm text-slate-500">No aliases on this page.</p>'}
        </section>` : `
        <section class="${panelStyle}"><h2 class="font-semibold mb-2">Mail domains</h2>
          ${data.domains.length ? actionTable(['Domain', 'State', 'DKIM'],
            data.domains.map(item => [item.name, item.active ? 'Enabled' : 'Disabled',
              item.dkim?.enabled ? 'Signing (' + (item.dkim.selector || '?') + ')' : 'Off']),
            index => `<button class="text-indigo-700 mr-3" data-open-domain="${index}">Manage</button>
              <button class="text-indigo-700" data-edit-domain="${index}">Edit</button>`) :
            '<p class="text-sm text-slate-500">No mail domains on this page.</p>'}
        </section>
        <section class="${panelStyle}"><h2 class="font-semibold mb-2">Configured SMTP listeners</h2>
          ${data.smtp.length ? table(['Bind address', 'TCP port', 'Connection security'],
            data.smtp.map(listener => [listener.address, listener.port, listener.security])) :
            '<p class="text-sm text-slate-500">No SMTP listeners found.</p>'}
          <p class="text-sm text-slate-600 mt-2">Use port 25 for server-to-server SMTP and 587 with required STARTTLS and authentication for mail submission.</p>
          <button id="open-dns-from-mail" class="text-sm text-indigo-700 mt-2">Open Cloudflare DNS setup</button>
        </section>`;
      layout.innerHTML = `<div class="flex flex-wrap items-center gap-2">
        ${domain ? `<button id="mail-back" class="${secondaryButton}">All domains</button>
          <h2 class="font-semibold grow">${escHtml(domain)}</h2>
          <button id="mail-new-box" class="${buttonStyle}">Add mailbox</button>
          <button id="mail-new-alias" class="${secondaryButton}">Add alias</button>` :
          `<button id="mail-new-domain" class="${buttonStyle}">Add domain</button>`}
        <button id="mail-refresh" class="${secondaryButton}">Refresh</button>
      </div>${listing}${navigationButtons(Math.floor(offset / data.limit) + 1, Math.ceil(data.total / data.limit), 'mail-page')}`;
      layout.querySelector('#mail-refresh').onclick = load;
      layout.querySelectorAll('[data-mail-page]').forEach(button => button.onclick = () => {
        offset += button.dataset.mailPage === 'next' ? data.limit : -data.limit;
        load();
      });
      if (domain) {
        layout.querySelector('#mail-back').onclick = () => { domain = undefined; offset = 0; load(); };
        layout.querySelector('#mail-new-box').onclick = () => mailboxForm();
        layout.querySelector('#mail-new-alias').onclick = () => aliasForm();
        const dkimJob = async (payload, confirmText) => {
          if (confirmText && !confirm(confirmText)) return;
          try {
            await networkJob('PUT', '/mail/dkim', { domain, ...payload });
            load();
          } catch (error) { toast(error.message, 'error'); }
        };
        layout.querySelector('#dkim-enable').onclick = () => dkimJob({ enabled: true });
        layout.querySelector('#dkim-rotate')?.addEventListener('click', () => dkimJob({ enabled: true, rotate: true },
          'Create a new DKIM key with a new selector? Publish the new TXT record; keep the old record for a few days so mail in transit still verifies.'));
        layout.querySelector('#dkim-disable')?.addEventListener('click', () => dkimJob({ enabled: false },
          'Stop signing outgoing mail for this domain? The key is kept and can be re-enabled.'));
        layout.querySelectorAll('[data-mailbox]').forEach(button => button.onclick = () => mailboxForm(data.accounts[button.dataset.mailbox]));
        layout.querySelectorAll('[data-alias]').forEach(button => button.onclick = () => aliasForm(data.aliases[button.dataset.alias]));
      } else {
        layout.querySelector('#mail-new-domain').onclick = () => domainForm();
        layout.querySelector('#open-dns-from-mail').onclick = () => navigate('dnsPage');
        layout.querySelectorAll('[data-open-domain]').forEach(button => button.onclick = () => {
          domain = data.domains[button.dataset.openDomain].name;
          offset = 0;
          load();
        });
        layout.querySelectorAll('[data-edit-domain]').forEach(button => button.onclick = () => domainForm(data.domains[button.dataset.editDomain]));
      }
    } catch (err) {
      if (request !== generation) return;
      layout.innerHTML = `<p class="text-sm text-red-700">${escHtml(err.message)}</p>
        <button id="mail-error-back" class="${secondaryButton}">Reload domains</button>`;
      layout.querySelector('#mail-error-back').onclick = () => { domain = undefined; offset = 0; load(); };
    }
  }
  load();
}

async function hostsPage() {
  const view = document.getElementById('page-content');
  const layout = document.createElement('div');
  layout.className = 'space-y-4';
  view.replaceChildren(layout);
  layout.textContent = 'Reading the Windows hosts file…';

  function render(value) {
    if (!layout.isConnected) return;
    layout.innerHTML = `<section class="${panelStyle}">
      <h2 class="font-semibold">DeploymentTool-managed entries</h2>
      <p class="text-sm text-slate-600 my-2">These mappings apply to this Windows server. Use 127.0.0.1 for IPv4 loopback or enter another IPv4 or IPv6 address.</p>
      <form id="hosts-form" class="space-y-3">
        <div id="hosts-rows" class="space-y-2"></div>
        <p data-error role="alert" class="text-sm text-red-700"></p>
        <div class="flex flex-wrap gap-2">
          <button type="button" id="add-host-entry" class="${secondaryButton}">Add mapping</button>
          <button type="submit" class="${buttonStyle}">Apply hosts changes</button>
          <button type="button" id="reload-hosts" class="${secondaryButton}">Reload file</button>
        </div>
      </form></section>
      <section class="${panelStyle}">
        <h2 class="font-semibold">Existing Windows or manual entries</h2>
        <p class="text-sm text-slate-600 my-2">These entries are preserved. Remove a conflicting manual mapping locally before adding it here.</p>
        ${value.external.length ? table(['Hostname', 'IP address'], value.external.map(entry => [entry.hostname, entry.ip])) :
          '<p class="text-sm text-slate-500">No active mappings outside the managed section.</p>'}
      </section>`;
    const rows = layout.querySelector('#hosts-rows');
    function add(entry = { ip: '127.0.0.1' }) {
      const row = document.createElement('div');
      row.className = 'grid sm:grid-cols-3 items-end gap-2';
      row.innerHTML = `${field('Hostname', 'hostname', entry.hostname, 'required placeholder="app.example.com"')}
        ${field('IPv4 or IPv6', 'ip', entry.ip, 'required')}
        <button type="button" class="text-sm text-red-700 text-left p-2">Remove mapping</button>`;
      row.querySelector('button').onclick = () => row.remove();
      rows.appendChild(row);
    }
    value.managed.forEach(add);
    layout.querySelector('#add-host-entry').onclick = () => { if (rows.childElementCount < 500) add(); };
    layout.querySelector('#reload-hosts').onclick = () => {
      if (confirm('Reload the Windows hosts file and discard unsaved changes?')) hostsPage();
    };
    handleNetworkForm(layout.querySelector('#hosts-form'), async () => {
      const entries = [...rows.children].map(row => ({
        hostname: row.querySelector('[name=hostname]').value,
        ip: row.querySelector('[name=ip]').value,
      }));
      const updated = await networkJob('POST', '/hosts/save', { revision: value.revision, entries });
      toast(updated.flushed === false ? 'Saved. Windows could not flush its DNS cache.' : 'Hosts mappings saved');
      render(updated);
    });
  }

  try { render(await networkJob('POST', '/hosts/read', {})); }
  catch (err) { layout.textContent = err.message; }
}

async function openIisImport() {
  let suggestion = 'localhost';
  try { suggestion = (await api('GET', '/management/server')).iis?.server || suggestion; }
  catch (err) { return toast(err.message, 'error'); }
  const selected = new Map();
  let selector;
  let manageEligible = false;

  function showServer() {
    networkForm('Import IIS sites', `
      <p class="text-sm text-slate-600">Use the IIS server name or an IP assigned to the Windows worker.</p>
      ${field('IIS server', 'server', selector || suggestion, 'required maxlength="253"')}`,
    'Scan IIS', async ({ server }) => {
      selector = server.trim();
      selected.clear();
      await scan(0);
    });
  }

  async function scan(offset) {
    const page = await waitForJob(await api('POST', '/sites/import/preview', { server: selector, offset }));
    showSites(page);
  }

  function showSites(page) {
    openModal(`<div class="p-6 space-y-4">
      <h2 class="font-semibold text-lg">Import IIS sites</h2>
      <p class="text-sm text-slate-600">IIS server: <strong>${escHtml(page.server)}</strong> · ${page.total} sites</p>
      <form id="iis-import-form" class="space-y-3">
        <div class="space-y-2">
          ${page.sites.length ? page.sites.map(site => `<label class="flex gap-2 items-start p-2 rounded-lg border border-slate-200 text-sm">
            <input type="checkbox" data-site-index="${site.id}" class="mt-1" ${site.registered ? 'disabled' : ''}
              ${selected.has(site.id) ? 'checked' : ''}>
            <span class="min-w-0">
              <strong>${escHtml(site.name)}</strong> · ${escHtml(site.state)}
              <span class="block text-xs break-all text-slate-600">${escHtml(site.physicalPath || 'Path unavailable')}</span>
              <span class="block text-xs text-slate-600">${site.registered ? 'Already registered' :
                site.eligible ? 'Eligible for management' : 'View only · ' + escHtml(site.reason)}</span>
            </span>
          </label>`).join('') : '<p class="text-sm text-slate-500">No IIS sites on this page.</p>'}
        </div>
        ${navigationButtons(Math.floor(page.offset / page.limit) + 1, Math.ceil(page.total / page.limit), 'iis-page')}
        ${checkField('Allow management for eligible sites', 'manageEligible', manageEligible)}
        <p class="text-xs text-slate-600">Import registers sites in DeploymentTool. Existing IIS configuration and files stay in place.</p>
        <p data-error class="text-sm text-red-700" role="alert"></p>
        <div class="flex flex-wrap gap-2">
          <button class="${buttonStyle}" type="submit" id="iis-import-submit"></button>
          <button class="${secondaryButton}" id="iis-change-server" type="button">Change server</button>
        </div>
      </form></div>`);
    const form = document.getElementById('iis-import-form');
    const submit = form.querySelector('#iis-import-submit');
    const error = form.querySelector('[data-error]');
    function showCount() {
      submit.textContent = selected.size ? `Import selected (${selected.size})` : 'Import selected';
      submit.disabled = selected.size === 0;
    }
    const byId = new Map(page.sites.map(site => [site.id, site]));
    form.querySelectorAll('[data-site-index]').forEach(input => input.onchange = () => {
      const site = byId.get(Number(input.dataset.siteIndex));
      if (input.checked && selected.size >= 50) {
        input.checked = false;
        error.textContent = 'Select at most 50 sites per import.';
      } else if (input.checked) selected.set(site.id, { id: site.id, revision: site.revision });
      else selected.delete(site.id);
      showCount();
    });
    form.elements.manageEligible.onchange = () => { manageEligible = form.elements.manageEligible.checked; };
    form.querySelector('#iis-change-server').onclick = showServer;
    form.querySelectorAll('[data-iis-page]').forEach(button => button.onclick = async () => {
      button.disabled = true;
      try { await scan(page.offset + (button.dataset.iisPage === 'next' ? page.limit : -page.limit)); }
      catch (err) { error.textContent = err.message; button.disabled = false; }
    });
    handleNetworkForm(form, async () => {
      const result = await waitForJob(await api('POST', '/sites/import', {
        server: selector, manageEligible, sites: [...selected.values()],
      }));
      const rows = result.sites.map(site => [
        site.name,
        site.status === 'imported' ? (site.managed ? 'Managed' : 'View only') :
          site.status === 'alreadyRegistered' ? 'Already registered' : 'Skipped',
        site.reason || '',
      ]);
      openModal(`<div class="p-6 space-y-3">
        <h2 class="font-semibold text-lg">IIS import results</h2>
        ${table(['Site', 'Result', 'Details'], rows)}
        <button type="button" data-action="closeModal" class="${buttonStyle}">Done</button>
      </div>`);
      if (state.page === 'sites') sites();
    });
    showCount();
  }
  showServer();
}

async function openImportedSite(id) {
  try {
    const site = await api('GET', '/sites/' + id);
    const info = site.iisImport;
    if (!info) return;
    openModal(`<div class="p-6 space-y-3">
      <h2 class="font-semibold text-lg">${escHtml(site.name)}</h2>
      <p class="text-sm text-slate-600">${escHtml(info.server)} · IIS site ID ${info.siteId} · ${info.readOnly ? 'View only' : 'Managed'}</p>
      ${info.reason ? `<p class="text-sm">${escHtml(info.reason)}</p>` : ''}
      ${table(['Physical path', 'Application pool', 'Managed runtime at import'],
        [[site.physicalPath, site.appPoolName, info.nativeRuntime === '' ? 'No managed code' : info.nativeRuntime || 'Unknown']])}
      <h3 class="font-semibold text-sm">Bindings at import</h3>
      ${table(['Protocol', 'Binding', 'Certificate thumbprint'], info.nativeBindings.map(binding =>
        [binding.protocol, binding.information, binding.certificateThumbprint || '—']))}
    </div>`);
  } catch (err) { toast(err.message, 'error'); }
}

async function removeImportedSite(id, name) {
  if (!confirm(`Remove "${name}" from DeploymentTool inventory?`)) return;
  try {
    await waitForJob(await api('DELETE', '/sites/' + id));
    toast('IIS site registration removed');
    if (state.page === 'sites') sites();
  } catch (err) { toast(err.message, 'error'); }
}
