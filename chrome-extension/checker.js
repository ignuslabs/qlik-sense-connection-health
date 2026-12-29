// Injected into the selected Qlik page. All requests use that page's origin.
(() => {
  'use strict';
  const elementId = 'qlik-connection-health';
  const route = location.pathname.match(/^(.*?)\/(?:hub|qmc|sense)(?=\/|$)/i);
  if (location.protocol !== 'https:' || !route) return;
  const proxyBase = location.origin + route[1];
  const existing = document.getElementById(elementId);
  if (existing) { existing.focus(); return; }

  const guid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  const timeoutMs = 30000;
  const idKey = id => String(id || '').replace(/^\{|\}$/g, '').toLowerCase();
  const fields = ['CheckedUtc', 'Target', 'ConnectionId', 'Name', 'Type', 'Owner', 'Probe', 'Status', 'ElapsedMs', 'QixCode', 'Detail'];
  class CheckError extends Error {}
  class QixError extends CheckError {
    constructor(code) {
      super('Engine or provider rejected the request.');
      this.code = Number.isInteger(code) ? code : '';
    }
  }

  async function fetchInventory(signal) {
    const xrfkey = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    const url = proxyBase + '/qrs/dataconnection/full?xrfkey=' + xrfkey;
    let records;
    try {
      const reply = await fetch(url, {
        mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
        headers: {Accept: 'application/json', 'X-Qlik-Xrfkey': xrfkey},
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      });
      if (reply.type === 'opaqueredirect' || reply.status === 401) {
        throw new CheckError('Sign in to this Qlik virtual proxy again, then reopen the checker.');
      }
      if (reply.status === 403) throw new CheckError('QRS denied inventory access (HTTP 403). Check this account’s read permissions.');
      if (!reply.ok) throw new CheckError('QRS inventory returned HTTP ' + reply.status + '. Check the proxy route to /qrs/.');
      const body = await reply.text();
      if (/^\s*</.test(body)) throw new CheckError('QRS returned a web page. Check that you are signed in and that this virtual proxy routes /qrs/.');
      try { records = JSON.parse(body); } catch { throw new CheckError('QRS returned invalid JSON. Check the inventory route on this virtual proxy.'); }
    } catch (error) {
      if (error instanceof CheckError || signal.aborted) throw error;
      if (error.name === 'TimeoutError') throw new CheckError('The QRS inventory request timed out.');
      throw new CheckError('Chrome could not reach the QRS inventory on this virtual proxy.');
    }
    if (!Array.isArray(records)) throw new CheckError('QRS returned JSON with an unexpected shape. Expected a list of connections.');
    return records.map(item => {
      if (!item || !guid.test(item.id) || typeof item.name !== 'string' || typeof item.type !== 'string') {
        throw new CheckError('QRS returned an incomplete connection record.');
      }
      return {
        id: item.id, engineId: item.engineObjectId, name: item.name, type: item.type,
        owner: item.owner?.userId ? (item.owner.userDirectory || '') + '\\' + item.owner.userId : ''
      };
    }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  // Only one RPC is outstanding. QIX may interleave server notifications or other IDs.
  function waitForSocket(socket, eventName, signal, receive, send) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject, new DOMException('Engine request timed out.', 'TimeoutError')), timeoutMs);
      function finish(callback, value) {
        clearTimeout(timer);
        socket.removeEventListener(eventName, onEvent);
        socket.removeEventListener('error', onLost);
        socket.removeEventListener('close', onLost);
        signal.removeEventListener('abort', onAbort);
        callback(value);
      }
      function onEvent(event) {
        try {
          const result = receive(event);
          if (result !== undefined) finish(resolve, result);
        } catch (error) { finish(reject, error); }
      }
      function onLost() { finish(reject, new CheckError('The Engine WebSocket closed or could not connect.')); }
      function onAbort() { finish(reject, new DOMException('Canceled.', 'AbortError')); }
      if (signal.aborted) { onAbort(); return; }
      socket.addEventListener(eventName, onEvent);
      socket.addEventListener('error', onLost);
      socket.addEventListener('close', onLost);
      signal.addEventListener('abort', onAbort);
      try { if (send) send(); } catch (error) { finish(reject, error); }
    });
  }

  async function openEngine(appId, signal) {
    const url = new URL(proxyBase + '/app/' + appId);
    url.protocol = 'wss:';
    const socket = new WebSocket(url);
    let sequence = 0;
    function call(handle, method, params) {
      const id = ++sequence;
      return waitForSocket(socket, 'message', signal, event => {
        if (typeof event.data !== 'string' || event.data.length > 64 * 1024 * 1024) throw new CheckError('Unexpected Engine message.');
        const reply = JSON.parse(event.data);
        if (reply.id !== id) return undefined;
        if (reply.error) throw new QixError(reply.error.code);
        if (!reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result)) throw new CheckError('Missing Engine result.');
        return reply.result;
      }, () => socket.send(JSON.stringify({jsonrpc: '2.0', id, handle, method, params})));
    }
    let stage = 'WebSocket handshake';
    try {
      await waitForSocket(socket, 'open', signal, () => true);
      stage = 'OpenDoc';
      const opened = await call(-1, stage, {qDocName: appId, qNoData: true});
      const handle = opened.qReturn?.qHandle;
      if (!Number.isInteger(handle) || handle <= 0) throw new CheckError('Missing document handle.');
      stage = 'GetConnections';
      const {qConnections} = await call(handle, stage, {});
      if (!Array.isArray(qConnections)) throw new CheckError('Missing Engine connection list.');
      const byId = new Map();
      const names = new Map();
      for (const item of qConnections) {
        if (!item.qId) continue;
        const key = idKey(item.qId);
        if (byId.has(key)) throw new CheckError('Duplicate Engine connection ID.');
        byId.set(key, {id: item.qId, name: item.qName, type: item.qType});
        const name = String(item.qName || '').toLowerCase();
        names.set(name, (names.get(name) || 0) + 1);
      }
      return {byId, names, call: (method, params) => call(handle, method, params), close: () => socket.close()};
    } catch (error) {
      socket.close();
      error.stage = stage;
      throw error;
    }
  }

  async function readProfiles(file) {
    const profiles = new Map();
    if (!file) return profiles;
    let entries;
    try { entries = JSON.parse(await file.text()); } catch { throw new CheckError('Could not read the connector profile JSON.'); }
    if (!Array.isArray(entries)) throw new CheckError('The connector profile file must contain a JSON array.');
    for (const entry of entries) {
      if (!entry || !guid.test(entry.connectionId) || typeof entry.provider !== 'string' || !entry.provider ||
          !Array.isArray(entry.parameters) || !entry.parameters.every(p => typeof p === 'string') ||
          !['string', 'boolean', 'number'].includes(typeof entry.successValue) ||
          (entry.successField ? typeof entry.successField !== 'string' :
            typeof entry.successValue !== 'string' || !entry.successValue.trim())) {
        throw new CheckError('Invalid connector profile. Check the ID, provider, parameters and expected success value.');
      }
      const key = idKey(entry.connectionId);
      if (profiles.has(key)) throw new CheckError('Duplicate connection ID in the connector profiles.');
      profiles.set(key, entry);
    }
    return profiles;
  }

  function methodFor(item, profile) {
    if (profile) return 'SendGenericCommandToCustomConnector';
    const type = item.type.toLowerCase();
    if (type === 'folder' && item.name.toLowerCase() !== 'attachedfiles') return 'GetFolderItemsForConnection';
    if (['odbc', 'oledb', 'qvodbcconnectorpackage.exe'].includes(type)) return 'GetDatabases';
    return '';
  }
  function outcome(Status, Detail, QixCode = '') { return {Status, Detail, QixCode}; }

  async function probe(engine, item, method, profile) {
    const match = engine.byId.get(idKey(item.engineId)) || engine.byId.get(idKey(item.id));
    if (!match) return outcome('NO_ENGINE_MATCH', 'No matching Engine connection ID for this app and identity.');
    if (String(match.type).toLowerCase() !== item.type.toLowerCase() ||
        (profile && (profile.provider.toLowerCase() !== item.type.toLowerCase() || match.name !== item.name ||
          engine.names.get(item.name.toLowerCase()) !== 1))) {
      return outcome('CONTEXT_MISMATCH', 'Check the repository, Engine and profile mapping.');
    }
    if (profile) {
      const {qResult} = await engine.call(method, {
        qProvider: match.type, qCommand: 'JsonRequest', qMethod: 'testConnection',
        qParameters: profile.parameters, qAppendConnection: match.name
      });
      let value = qResult;
      if (profile.successField) {
        try { value = JSON.parse(qResult)?.[profile.successField]; } catch { value = undefined; }
      }
      return typeof qResult === 'string' && value === profile.successValue
        ? outcome('CONNECTOR_OK', 'Connector returned the configured success value.')
        : outcome('CHECK_NOT_CONFIRMED', 'Connector response did not match the configured success value.');
    }
    const result = await engine.call(method, {qConnectionId: match.id});
    const list = method === 'GetDatabases' ? result.qDatabases : result.qFolderItems;
    if (!Array.isArray(list)) return outcome('UNEXPECTED_REPLY', 'Expected an Engine metadata list.');
    if (!list.length) return outcome('EMPTY_RESULT', 'No visible entries in the metadata list.');
    if (!list.some(entry => typeof entry?.qName === 'string' && entry.qName.trim())) {
      return outcome('UNEXPECTED_REPLY', 'The metadata list contained no named entries.');
    }
    return outcome('METADATA_OK', 'Engine returned metadata (' + list.length + ' entries).');
  }

  async function checkConnections(inventory, appId, profiles, signal, onRow) {
    let engine;
    let blocked;
    try {
      for (const item of inventory) {
        signal.throwIfAborted();
        const row = {
          CheckedUtc: new Date().toISOString(), Target: 'proxy ' + proxyBase, ConnectionId: item.id,
          Name: item.name, Type: item.type, Owner: item.owner, Probe: '', ElapsedMs: ''
        };
        let state = outcome('INVENTORY_ONLY', '');
        if (appId) {
          const profile = profiles.get(idKey(item.id));
          row.Probe = methodFor(item, profile);
          if (!row.Probe) {
            state = outcome('NEEDS_PROBE', 'Requires an app-specific or connector-specific check.');
          } else {
            if (!engine && !blocked) {
              try { engine = await openEngine(appId, signal); } catch (error) {
                signal.throwIfAborted();
                blocked = outcome('CONTEXT_ERROR', (error.stage || 'WebSocket handshake') +
                  ' failed. Check the app ID, permissions and proxy WebSocket route.', error instanceof QixError ? error.code : '');
              }
            }
            if (blocked) state = blocked;
            else {
              const start = performance.now();
              try { state = await probe(engine, item, row.Probe, profile); } catch (error) {
                signal.throwIfAborted();
                if (error instanceof QixError) {
                  state = [5, 401, 403, 3000, 4000].includes(error.code)
                    ? outcome('ACCESS_DENIED', 'Access denied during the probe.', error.code)
                    : outcome('PROBE_ERROR', error.code === 2005 ? 'Missing connection credentials.' : error.message, error.code);
                } else {
                  state = error.name === 'TimeoutError' ? outcome('TIMEOUT', 'Probe exceeded 30 seconds.')
                    : outcome('SESSION_ERROR', 'Engine exchange failed. The next probe opens a new session.');
                  engine.close();
                  engine = null;
                }
              }
              row.ElapsedMs = Math.round(performance.now() - start);
            }
          }
        }
        onRow(Object.assign(row, state));
      }
    } finally { engine?.close(); }
  }

  function downloadCsv(rows) {
    function cell(value) {
      let text = String(value ?? '');
      if (typeof value === 'string' && (/^\s*[=+@-]/.test(text) || /^[\t\r\n]/.test(text))) text = "'" + text;
      return '"' + text.replaceAll('"', '""') + '"';
    }
    const lines = [fields.join(','), ...rows.map(row => fields.map(key => cell(row[key])).join(','))];
    const url = URL.createObjectURL(new Blob(['\uFEFF', lines.join('\r\n'), '\r\n'], {type: 'text/csv;charset=utf-8'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'qlik-connections-' + new Date().toISOString().replaceAll(':', '-') + '.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function add(parent, tag, text) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    parent.append(element);
    return element;
  }
  const dialog = add(document.body, 'dialog');
  dialog.id = elementId;
  dialog.setAttribute('aria-label', 'Qlik connection health');
  add(dialog, 'h2', 'Qlik connection health');
  add(dialog, 'p', proxyBase);
  const app = add(add(dialog, 'label', 'Monitoring app ID'), 'input');
  app.type = 'text';
  app.placeholder = 'App GUID for active checks';
  app.autocomplete = 'off';
  const currentApp = location.pathname.match(/\/sense\/app\/([^/]+)/i)?.[1];
  if (guid.test(currentApp)) app.value = currentApp;
  const options = add(dialog, 'details');
  add(options, 'summary', 'Filter and connector profiles');
  const filter = add(add(options, 'label', 'Connection name contains'), 'input');
  filter.type = 'text';
  const profileFile = add(add(options, 'label', 'Connector profiles (JSON)'), 'input');
  profileFile.type = 'file';
  profileFile.accept = '.json,application/json';
  const actions = add(dialog, 'div');
  actions.className = 'qh-actions';
  const live = add(actions, 'button', 'Check connections');
  live.className = 'qh-primary';
  const inventoryButton = add(actions, 'button', 'Inventory only');
  const cancel = add(actions, 'button', 'Cancel run');
  cancel.hidden = true;
  const status = add(dialog, 'p');
  status.setAttribute('role', 'status');
  const summary = add(dialog, 'ul');
  const footer = add(dialog, 'div');
  footer.className = 'qh-actions';
  const download = add(footer, 'button', 'Download CSV');
  download.disabled = true;
  const close = add(footer, 'button', 'Close');
  let controller;
  let rows = [];
  async function run(active) {
    if (controller) return;
    const appId = app.value.trim();
    if (active && !guid.test(appId)) { status.textContent = 'Enter the monitoring app GUID, or choose Inventory only.'; app.focus(); return; }
    controller = new AbortController();
    const {signal} = controller;
    rows = [];
    summary.replaceChildren();
    for (const input of [live, inventoryButton, download, app, filter, profileFile]) input.disabled = true;
    cancel.hidden = false;
    status.textContent = 'Reading the QRS inventory…';
    try {
      const profiles = await readProfiles(active && profileFile.files[0]);
      const contains = filter.value.trim().toLowerCase();
      const items = (await fetchInventory(signal)).filter(item => item.name.toLowerCase().includes(contains));
      if (!items.length) throw new CheckError('No visible connections matched. Check the filter and your Qlik account permissions.');
      const update = () => { status.textContent = 'Checked ' + rows.length + ' of ' + items.length + ' connections.'; };
      update();
      await checkConnections(items, active ? appId : '', profiles, signal, row => { rows.push(row); update(); });
      status.textContent = (active ? 'Checked ' : 'Inventoried ') + rows.length + ' connections.';
    } catch (error) {
      status.textContent = signal.aborted ? 'Canceled after ' + rows.length + ' completed connections.'
        : (error instanceof CheckError ? error.message : 'The check could not finish. Reopen the checker from your signed-in Qlik tab.');
    } finally {
      const counts = new Map();
      for (const row of rows) counts.set(row.Status, (counts.get(row.Status) || 0) + 1);
      for (const [name, count] of counts) add(summary, 'li', name + ' · ' + count);
      for (const input of [live, inventoryButton, app, filter, profileFile]) input.disabled = false;
      download.disabled = !rows.length;
      cancel.hidden = true;
      controller = null;
    }
  }
  live.onclick = () => run(true);
  inventoryButton.onclick = () => run(false);
  cancel.onclick = () => controller?.abort();
  download.onclick = () => downloadCsv(rows);
  close.onclick = () => dialog.close();
  dialog.addEventListener('close', () => { controller?.abort(); dialog.remove(); }, {once: true});
  dialog.showModal();
})();
