// Injected into the selected Qlik page. All requests use that page's origin.
(() => {
  'use strict';
  const elementId = 'qlik-connection-health';
  const route = location.pathname.match(/^(.*?)\/(?:hub|qmc|sense|dataloadeditor)(?=\/|$)/i);
  if (location.protocol !== 'https:' || !route) return;
  const proxyBase = location.origin + route[1];
  const existing = document.getElementById(elementId);
  if (existing) { existing.focus(); return; }

  const guid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  const timeoutMs = 30000;
  const idKey = id => String(id || '').replace(/^\{|\}$/g, '').toLowerCase();
  const isRest = type => /^QvRestConnector(?:\.exe)?$/i.test(type);
  const fields = ['CheckedUtc', 'Target', 'ConnectionId', 'Name', 'Type', 'Owner', 'Probe', 'Status', 'ElapsedMs', 'QixCode', 'Detail'];
  class CheckError extends Error {}
  class QixError extends CheckError {
    constructor(code) {
      super('Engine or provider rejected the request.');
      this.code = Number.isInteger(code) ? code : '';
    }
  }

  // Keep only the saved HTTP method. Quoted values may themselves contain ";method=GET".
  function restMethod(definition) {
    if (typeof definition !== 'string' || !definition.trim()) return '';
    let body = definition.trim();
    if (/^CUSTOM\b/i.test(body)) {
      const wrapped = /^CUSTOM\s+CONNECT\s+TO\s+(?:"([\s\S]*)"|'([\s\S]*)'|\[([\s\S]*)\])\s*;?$/i.exec(body);
      if (!wrapped) return 'UNKNOWN';
      body = (wrapped[1] ?? wrapped[2] ?? wrapped[3]).trim();
    }
    const pair = /\s*([a-z][a-z0-9_. -]*?)\s*=\s*(?:"((?:[^"]|"")*)"|'((?:[^']|'')*)'|\{((?:[^}]|}})*)\}|([^;'"\r\n{}]*))\s*(?:;|$)/iy;
    let method = '';
    while (pair.lastIndex < body.length) {
      const field = pair.exec(body);
      if (!field) return 'UNKNOWN';
      const key = field[1].toLowerCase();
      const value = (field[2] ?? field[3] ?? field[4] ?? field[5]).trim();
      if (key === 'provider' && !isRest(value)) return 'UNKNOWN';
      if (key === 'queryheaders' && /x-http-method|x-method-override/i.test(value)) return 'UNKNOWN';
      if (key === 'method') {
        if (method || !/^(GET|POST)$/i.test(value)) return 'UNKNOWN';
        method = value.toUpperCase();
      }
    }
    return method || 'UNKNOWN';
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
        restMethod: isRest(item.type) ? restMethod(item.connectionstring) : '',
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
      function onLost(event) {
        const message = event.type === 'close' ? 'The Engine WebSocket closed (code ' + event.code + ').'
          : 'Chrome reported a WebSocket error.';
        finish(reject, new CheckError(message));
      }
      function onAbort() { finish(reject, new DOMException('Canceled.', 'AbortError')); }
      if (signal.aborted) { onAbort(); return; }
      socket.addEventListener(eventName, onEvent);
      socket.addEventListener('error', onLost);
      socket.addEventListener('close', onLost);
      signal.addEventListener('abort', onAbort);
      try { if (send) send(); } catch (error) { finish(reject, error); }
    });
  }

  function documentHandle(result) {
    const handle = result.qReturn?.qHandle;
    if (!Number.isInteger(handle) || handle <= 0) throw new CheckError('The Engine returned no document handle.');
    return handle;
  }

  async function openMonitoringApp(call, appId, signal) {
    try {
      return documentHandle(await call(-1, 'OpenDoc', {qDocName: appId, qNoData: true}));
    } catch (error) {
      if (!(error instanceof QixError) || ![1002, 1009].includes(error.code)) throw error;
      // A second socket can share the app tab's Engine session. Verify the active app before using it.
      try {
        const handle = documentHandle(await call(-1, 'GetActiveDoc', {}));
        const {qLayout} = await call(handle, 'GetAppLayout', {});
        if (idKey(qLayout?.qFileName) === idKey(appId)) return handle;
      } catch {
        signal.throwIfAborted();
      }
      throw error;
    }
  }

  async function openEngine(appId, signal) {
    const temporary = !appId;
    const target = temporary ? 'engineData/identity/' + crypto.randomUUID() : appId;
    const url = new URL(proxyBase + '/app/' + target);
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
      let handle;
      if (temporary) {
        stage = 'CreateSessionApp';
        const created = await call(-1, stage, {});
        const sessionId = created.qSessionAppId || created.qReturn?.qGenericId;
        if (typeof sessionId !== 'string' || !/^SessionApp_.+/i.test(sessionId) ||
            created.qReturn?.qType !== 'Doc') {
          throw new CheckError('Qlik did not identify a newly created temporary app.');
        }
        handle = documentHandle(created);
      } else {
        stage = 'OpenDoc';
        handle = await openMonitoringApp(call, appId, signal);
      }
      stage = 'GetConnections';
      const {qConnections} = await call(handle, stage, {});
      if (!Array.isArray(qConnections)) throw new CheckError('Missing Engine connection list.');
      const byId = new Map();
      const byName = new Map();
      for (const item of qConnections) {
        const name = String(item.qName || '').toLowerCase();
        const connection = {id: item.qId, name: item.qName, type: item.qType,
          restMethod: isRest(item.qType) ? restMethod(item.qConnectionString) : ''};
        // A null entry records an ambiguous name, including duplicates without IDs.
        byName.set(name, byName.has(name) ? null : connection);
        if (!item.qId) continue;
        const key = idKey(item.qId);
        if (byId.has(key)) throw new CheckError('Duplicate Engine connection ID.');
        byId.set(key, connection);
      }
      const engine = {byId, byName, call: (method, params) => call(handle, method, params), close: () => socket.close()};
      if (temporary) {
        // Only the handle returned by CreateSessionApp may receive SetScript or DoReload.
        async function reload() {
          try {
            const {qReturn} = await engine.call('DoReload', {qMode: 1, qPartial: false, qDebug: false});
            return qReturn;
          } catch (error) {
            if ((signal.aborted || error.name === 'TimeoutError') && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({jsonrpc: '2.0', id: ++sequence, handle: -1, method: 'CancelReload', params: {}}));
            }
            throw error;
          }
        }
        stage = 'Session app control reload';
        await engine.call('SetScript', {qScript: 'SET ErrorMode=2;'});
        if (await reload() !== true) throw new CheckError('The control reload did not succeed. No connection was tested.');
        engine.connect = async name => {
          const literal = name.replaceAll("'", "''");
          try {
            await engine.call('SetScript', {qScript: "SET ErrorMode=2;\nLIB CONNECT TO '" + literal + "';"});
          } catch (error) {
            error.stage = 'SetScript';
            throw error;
          }
          return reload();
        };
      }
      return engine;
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
      const shared = entry?.scope === 'rest-get';
      if (!entry || typeof entry.provider !== 'string' || !entry.provider ||
          !Array.isArray(entry.parameters) || !entry.parameters.every(p => typeof p === 'string') ||
          !['string', 'boolean', 'number'].includes(typeof entry.successValue) ||
          (entry.successField ? typeof entry.successField !== 'string' :
            typeof entry.successValue !== 'string' || !entry.successValue.trim())) {
        throw new CheckError('Invalid connector profile. Check the ID, provider, parameters and expected success value.');
      }
      if (shared) {
        if (Object.hasOwn(entry, 'connectionId') || !isRest(entry.provider) || entry.parameters.length) {
          throw new CheckError('A shared REST GET rule requires a REST provider, empty parameters and no connectionId.');
        }
      } else if (Object.hasOwn(entry, 'scope') || !guid.test(entry.connectionId)) {
        throw new CheckError('Use a connection GUID or the shared rest-get scope in the connector profile.');
      }
      const key = shared ? 'rest-get' : idKey(entry.connectionId);
      if (profiles.has(key)) throw new CheckError('Duplicate connection ID or REST GET scope in the connector profiles.');
      profiles.set(key, entry);
    }
    return profiles;
  }

  function methodFor(item, profile, nativeRest) {
    if (profile || nativeRest) return 'SendGenericCommandToCustomConnector';
    const type = item.type.toLowerCase();
    if (type === 'folder' && item.name.toLowerCase() !== 'attachedfiles') return 'GetFolderItemsForConnection';
    if (['odbc', 'oledb', 'qvodbcconnectorpackage.exe'].includes(type)) return 'GetDatabases';
    return '';
  }
  function outcome(Status, Detail, QixCode = '') { return {Status, Detail, QixCode}; }

  function contextFailure(error) {
    const stage = error.stage || 'WebSocket handshake';
    const code = error instanceof QixError ? error.code : '';
    let hint;
    if (stage === 'OpenDoc' && [1002, 1009].includes(code)) {
      hint = 'Qlik reports the app is already open. Close its tabs and retry from the Hub with the monitoring app GUID.';
    } else if (stage === 'OpenDoc' && code === 1003) {
      hint = 'Qlik could not find the app. Use the GUID immediately after /sense/app/ on this site.';
    } else if (stage === 'OpenDoc' && [5, 403, 4000].includes(code)) {
      hint = 'Qlik denied access. Open the monitoring app from the Hub with the same account to verify access.';
    } else if (['CreateSessionApp', 'Session app control reload', 'SetScript'].includes(stage)) {
      hint = error instanceof CheckError && !(error instanceof QixError) ? error.message :
        'Check that this account can create a temporary Engine app, set its script and reload it.';
    } else if (stage === 'GetConnections' && [5, 403, 4000].includes(code)) {
      hint = 'Verify the signed-in account has reload permission on the monitoring app.';
    } else if (error.name === 'TimeoutError') {
      hint = 'The Engine did not reply within ' + (timeoutMs / 1000) + ' seconds.';
    } else if (stage === 'WebSocket handshake') {
      hint = 'Check the Engine WebSocket route through this virtual proxy.';
    } else if (error instanceof CheckError && !(error instanceof QixError)) {
      hint = error.message;
    } else {
      hint = 'Check the Engine log at the UTC time in the CSV.';
    }
    return outcome('CONTEXT_ERROR', stage + ' failed' + (code === '' ? '' : ' (QIX ' + code + ')') + '. ' + hint, code);
  }

  function restReplyHint(raw) {
    if (typeof raw !== 'string' || raw.length > 4096) return '';
    const statusWord = /^(ok|success|successful|failed|failure|error|connected|disconnected|true|false|qvx_ok|qvx_connect_error)$/i;
    if (statusWord.test(raw)) return ' Observed the text ' + JSON.stringify(raw) + '.';
    let body;
    try { body = JSON.parse(raw); } catch { return ''; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
    const indicators = [];
    for (const key of ['success', 'qSuccess', 'status', 'qStatus', 'qMessage', 'result', 'qResult']) {
      const value = body[key];
      if (typeof value === 'boolean' || (typeof value === 'string' && statusWord.test(value))) {
        indicators.push(key + '=' + JSON.stringify(value));
      }
    }
    return indicators.length ? ' Observed ' + indicators.join(', ') + '.' : '';
  }

  function nativeRestResult(raw) {
    // Full-string matching rejects conflicting flags, duplicate keys and stringified booleans.
    const verdict = typeof raw === 'string' && (/^\s*(true|false)\s*$/.exec(raw) ||
      /^\s*\{\s*"(?:success|qSuccess)"\s*:\s*(true|false)\s*\}\s*$/.exec(raw));
    if (verdict) {
      return verdict[1] === 'true' ? outcome('CONNECTOR_OK', 'REST testConnection returned an explicit true verdict.')
        : outcome('PROBE_ERROR', 'REST testConnection returned an explicit false verdict.');
    }
    return outcome('REST_UNCONFIRMED', 'REST testConnection replied without a recognized boolean verdict.' + restReplyHint(raw) + ' ' +
      'Compare the reply from a known-good GET with a known failure and configure a shared REST GET response profile.');
  }

  async function probe(engine, item, method, profile, nativeRest) {
    const connectOnly = method === 'LIB CONNECT TO';
    const nameMatch = engine.byName.get(item.name.toLowerCase());
    if (connectOnly && nameMatch === null) return outcome('CONTEXT_MISMATCH', 'Multiple Engine connections share this saved name.');
    const match = engine.byId.get(idKey(item.engineId)) || engine.byId.get(idKey(item.id)) || (connectOnly && nameMatch);
    if (!match) return outcome('NO_ENGINE_MATCH', connectOnly
      ? 'No matching saved connection is visible to the temporary app. LIB CONNECT TO was not sent.'
      : 'No matching Engine connection ID for this app and user. The selected probe was not sent.');
    const custom = method === 'SendGenericCommandToCustomConnector';
    if (String(match.type).toLowerCase() !== item.type.toLowerCase() ||
        (profile && profile.provider.toLowerCase() !== item.type.toLowerCase()) ||
        ((connectOnly || custom) && (!match.name || match.name !== item.name || nameMatch !== match))) {
      return outcome('CONTEXT_MISMATCH', 'Check the repository, Engine and profile mapping.');
    }
    if (nativeRest || (connectOnly && isRest(item.type))) {
      const methods = [item.restMethod, match.restMethod].filter(Boolean);
      if (!methods.length || !methods.every(saved => saved === 'GET')) {
        return outcome('REST_SKIPPED', methods.includes('POST') ? 'The saved method is POST. No REST request was sent.'
          : 'Could not verify a saved GET method. No REST request was sent.');
      }
      if (profile?.parameters.length) return outcome('REST_SKIPPED', 'This profile supplies custom parameters. Use the standard check for an individually verified profile.');
    }
    if (connectOnly) {
      // Qlik expands $(...) even inside quotes. Only embed a single literal saved name.
      if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\$\(/u.test(match.name)) {
        return outcome('CONNECT_SKIPPED', 'The saved name contains a script expansion or a control character.');
      }
      const ok = await engine.connect(match.name);
      if (typeof ok !== 'boolean') return outcome('UNEXPECTED_REPLY', 'DoReload did not return a boolean result.');
      return ok ? outcome('CONNECT_OK', 'Qlik completed LIB CONNECT TO for this saved name.')
        : outcome('CONNECT_FAILED', 'The temporary app passed its control reload, then the LIB CONNECT TO reload failed.');
    }
    if (custom) {
      const {qResult} = await engine.call(method, {
        qProvider: match.type, qCommand: 'JsonRequest', qMethod: 'testConnection',
        qParameters: profile?.parameters ?? [], qAppendConnection: match.name
      });
      if (!profile) return nativeRestResult(qResult);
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

  async function checkConnections(inventory, appId, profiles, restMode, signal, onRow) {
    let engine;
    let blocked;
    const connectOnly = restMode === 'connect';
    const duplicateNames = new Set();
    if (connectOnly) {
      const names = new Set();
      for (const item of inventory) {
        const key = item.name.toLowerCase();
        if (names.has(key)) duplicateNames.add(key);
        names.add(key);
      }
    }
    try {
      for (const item of inventory) {
        signal.throwIfAborted();
        const row = {
          CheckedUtc: new Date().toISOString(), Target: 'proxy ' + proxyBase, ConnectionId: item.id,
          Name: item.name, Type: item.type, Owner: item.owner, Probe: '', ElapsedMs: ''
        };
        let state = outcome('INVENTORY_ONLY', '');
        if (appId || connectOnly) {
          const nativeRest = (restMode === 'only' || restMode === 'include') && isRest(item.type);
          const profile = connectOnly ? undefined : profiles.get(idKey(item.id)) || (nativeRest ? profiles.get('rest-get') : undefined);
          row.Probe = connectOnly ? 'LIB CONNECT TO' : methodFor(item, profile, nativeRest);
          if (connectOnly && ['folder', 'internet', 'webfile'].includes(item.type.toLowerCase())) {
            state = outcome('CONNECT_SKIPPED', 'Folder and web-file sources use lib:// paths. A saved-name connect does not test them.');
          } else if (connectOnly && duplicateNames.has(item.name.toLowerCase())) {
            state = outcome('CONTEXT_MISMATCH', 'Multiple repository connections share this name.');
          } else if ((nativeRest || connectOnly) && item.restMethod === 'POST') {
            state = outcome('REST_SKIPPED', 'The saved method is POST. No REST request was sent.');
          } else if (!row.Probe) {
            let detail = 'Requires a connector-specific check.';
            if (isRest(item.type)) {
              detail = 'Choose REST GETs only in Probe scope to test saved GET connections.';
            } else if (item.type.toLowerCase() === 'folder' && item.name.toLowerCase() === 'attachedfiles') {
              detail = 'Check attachments from the app that owns them.';
            }
            state = outcome('NEEDS_PROBE', detail);
          } else {
            if (!engine && !blocked) {
              try { engine = await openEngine(connectOnly ? '' : appId, signal); } catch (error) {
                signal.throwIfAborted();
                blocked = contextFailure(error);
              }
            }
            if (blocked) state = blocked;
            else {
              const start = performance.now();
              try { state = await probe(engine, item, row.Probe, profile, nativeRest); } catch (error) {
                signal.throwIfAborted();
                if (error.stage === 'SetScript' && error instanceof QixError) {
                  blocked = state = contextFailure(error);
                } else if (error instanceof QixError) {
                  state = [5, 401, 403, 3000, 4000].includes(error.code)
                    ? outcome('ACCESS_DENIED', 'Access denied during the probe.', error.code)
                    : outcome('PROBE_ERROR', ({
                      4: 'Qlik reports an invalid path. For a folder, check the saved path from the Engine node.',
                      1008: 'Qlik failed to connect to the app during this probe. Retry this connection alone and check the Engine log at the CSV time.',
                      2005: 'Missing connection credentials.'
                    })[error.code] || error.message, error.code);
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
  const currentApp = location.pathname.match(/\/(?:sense|dataloadeditor)\/app\/([^/]+)/i)?.[1];
  if (guid.test(currentApp)) app.value = currentApp;
  const scope = add(add(dialog, 'label', 'Probe scope'), 'select');
  add(scope, 'option', 'Standard checks and profiles').value = 'profiles';
  add(scope, 'option', 'REST GETs only').value = 'only';
  add(scope, 'option', 'Standard checks and REST GETs').value = 'include';
  add(scope, 'option', 'LIB CONNECT only').value = 'connect';
  const connectHint = add(dialog, 'p', 'Tests each saved name in a temporary Qlik app. CONNECT_OK means the connection opened. Endpoint data is checked by a read.');
  connectHint.hidden = true;
  const options = add(dialog, 'details');
  const optionsTitle = add(options, 'summary', 'Filter and connector profiles');
  const filter = add(add(options, 'label', 'Connection name contains'), 'input');
  filter.type = 'text';
  const profileFile = add(add(options, 'label', 'Connector profiles (JSON)'), 'input');
  profileFile.type = 'file';
  profileFile.accept = '.json,application/json';
  scope.onchange = () => {
    const connectOnly = scope.value === 'connect';
    app.parentElement.hidden = connectOnly;
    profileFile.parentElement.hidden = connectOnly;
    connectHint.hidden = !connectOnly;
    optionsTitle.textContent = connectOnly ? 'Filter connections' : 'Filter and connector profiles';
  };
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
    if (active && scope.value !== 'connect' && !guid.test(appId)) { status.textContent = 'Enter the monitoring app GUID, or choose Inventory only.'; app.focus(); return; }
    controller = new AbortController();
    const {signal} = controller;
    rows = [];
    summary.replaceChildren();
    for (const input of [live, inventoryButton, download, app, scope, filter, profileFile]) input.disabled = true;
    cancel.hidden = false;
    status.textContent = 'Reading the QRS inventory…';
    try {
      const restMode = active ? scope.value : 'profiles';
      const profiles = await readProfiles(active && restMode !== 'connect' && profileFile.files[0]);
      const contains = filter.value.trim().toLowerCase();
      const items = (await fetchInventory(signal)).filter(item => item.name.toLowerCase().includes(contains) &&
        (restMode !== 'only' || isRest(item.type)));
      if (!items.length && restMode === 'only') throw new CheckError('No saved Qlik REST connections matched this name filter.');
      if (!items.length) throw new CheckError('No visible connections matched. Check the filter and your Qlik account permissions.');
      const update = () => { status.textContent = 'Processed ' + rows.length + ' of ' + items.length + ' connections.'; };
      update();
      await checkConnections(items, active ? appId : '', profiles, restMode, signal, row => { rows.push(row); update(); });
      status.textContent = (active ? 'Results for ' : 'Inventoried ') + rows.length + ' connections.';
    } catch (error) {
      status.textContent = signal.aborted ? 'Canceled after ' + rows.length + ' completed connections.'
        : (error instanceof CheckError ? error.message : 'The check could not finish. Reopen the checker from your signed-in Qlik tab.');
    } finally {
      const groups = new Map();
      for (const row of rows) {
        if (!groups.has(row.Status)) groups.set(row.Status, []);
        groups.get(row.Status).push(row);
      }
      for (const [name, group] of groups) {
        const line = add(summary, 'li', name + ' · ' + group.length);
        if (['CONTEXT_ERROR', 'PROBE_ERROR', 'REST_SKIPPED', 'REST_UNCONFIRMED', 'CONNECT_FAILED', 'CONNECT_SKIPPED'].includes(name)) {
          const details = new Set(group.map(row => name === 'PROBE_ERROR' && row.QixCode !== ''
            ? 'QIX ' + row.QixCode + ' · ' + row.Detail : row.Detail));
          for (const detail of details) add(line, 'div', detail);
        } else if (name === 'NEEDS_PROBE') {
          const types = new Map();
          for (const row of group) {
            const type = row.Type.toLowerCase() === 'folder' && row.Name.toLowerCase() === 'attachedfiles'
              ? row.Type + ' (AttachedFiles)' : row.Type;
            types.set(type, (types.get(type) || 0) + 1);
          }
          add(line, 'div', Array.from(types, ([type, count]) => type + ' (' + count + ')').join(', '));
        }
      }
      for (const input of [live, inventoryButton, app, scope, filter, profileFile]) input.disabled = false;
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
