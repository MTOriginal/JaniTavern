const api = window.janitavern;

const els = {
  accountMarker: document.getElementById('account-marker'),
  accountStatus: document.getElementById('account-status'),
  accountDetail: document.getElementById('account-detail'),
  targetMarker: document.getElementById('target-marker'),
  targetStatus: document.getElementById('target-status'),
  targetDetail: document.getElementById('target-detail'),
  openJanitor: document.getElementById('open-janitor'),
  clearSession: document.getElementById('clear-session'),
  endpointUrl: document.getElementById('endpoint-url'),
  lanField: document.getElementById('lan-field'),
  lanUrls: document.getElementById('lan-urls'),
  lanHint: document.getElementById('lan-hint'),
  serverMarker: document.getElementById('server-marker'),
  serverStatus: document.getElementById('server-status'),
  form: document.getElementById('settings-form'),
  port: document.getElementById('port'),
  apiKey: document.getElementById('api-key'),
  allowLan: document.getElementById('allow-lan'),
  syncSettings: document.getElementById('sync-settings'),
  saveSettings: document.getElementById('save-settings'),
  settingsError: document.getElementById('settings-error'),
  savedNote: document.getElementById('saved-note'),
  log: document.getElementById('log'),
  emptyLog: document.getElementById('empty-log'),
};

let formLoaded = false;
let formDirty = false;
let saving = false;
let savedNoteTimer = null;
let clearArmed = false;
let clearTimer = null;

function setMarker(el, tone) {
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

function renderAccount(state) {
  const { account } = state;
  if (account.signedIn) {
    const display = account.name || account.userName || 'JanitorAI user';
    setMarker(els.accountMarker, 'ok');
    els.accountStatus.textContent = `Signed in as ${display}`;
    els.accountDetail.textContent = account.userName && account.userName !== display
      ? `JanitorAI handle @${account.userName}`
      : state.janitorWindowOpen
        ? 'Your JanitorAI session is active.'
        : 'The JanitorAI window is closed. Reopen it to change the active chat.';
    return;
  }
  setMarker(els.accountMarker, state.janitorWindowOpen ? 'warn' : null);
  els.accountStatus.textContent = 'Not signed in';
  els.accountDetail.textContent = state.janitorWindowOpen
    ? 'Sign in to JanitorAI in the window that just opened.'
    : 'Open the JanitorAI window and sign in to your account.';
}

function renderTarget(state) {
  const { target, account } = state;
  if (!account.signedIn) {
    setMarker(els.targetMarker, null);
    els.targetStatus.textContent = 'No active chat';
    els.targetDetail.textContent = 'Sign in first, then open any character chat in JanitorAI.';
    return;
  }
  if (!target) {
    setMarker(els.targetMarker, 'warn');
    els.targetStatus.textContent = 'No active chat';
    els.targetDetail.textContent = 'Open a character chat in JanitorAI so JaniTavern knows which bot to write with.';
    return;
  }
  setMarker(els.targetMarker, 'ok');
  const bot = target.characterName || 'JanitorAI character';
  els.targetStatus.textContent = `Active bot: ${bot}`;
  els.targetDetail.textContent = `Each SillyTavern prompt starts a new chat with ${bot}.`;
}

function renderLanUrls(server) {
  els.lanField.hidden = !server.allowLan;
  if (!server.allowLan) return;
  els.lanUrls.replaceChildren();
  const urls = server.lanUrls ?? [];
  if (urls.length === 0) {
    els.lanHint.textContent = 'No network address was found. Connect this computer to Wi-Fi or Ethernet, then save again.';
    return;
  }
  for (const [index, url] of urls.entries()) {
    const input = document.createElement('input');
    input.type = 'text';
    input.readOnly = true;
    input.value = url;
    input.setAttribute('aria-label', urls.length > 1 ? `Network URL ${index + 1} of ${urls.length}` : 'Network URL');
    input.addEventListener('focus', () => input.select());
    els.lanUrls.append(input);
  }
  els.lanHint.textContent = urls.length > 1
    ? 'Use whichever URL your phone can reach. If none connect, allow JaniTavern through the computer\'s firewall for private networks.'
    : 'Use this URL on your phone. If it cannot connect, allow JaniTavern through the computer\'s firewall for private networks.';
}

function renderServer(state) {
  const { server, settings } = state;
  els.endpointUrl.value = server.url;
  renderLanUrls(server);
  if (server.running) {
    if (server.allowLan) {
      setMarker(els.serverMarker, settings.apiKey ? 'ok' : 'warn');
      els.serverStatus.textContent = settings.apiKey
        ? `Listening on port ${server.port} for this network. Requests need the API key.`
        : `Listening on port ${server.port} for this network. No API key is set, so any device on your network can use it.`;
      return;
    }
    setMarker(els.serverMarker, 'ok');
    els.serverStatus.textContent = `Listening on ${server.host}:${server.port}. Ready for SillyTavern.`;
    return;
  }
  setMarker(els.serverMarker, 'bad');
  els.serverStatus.textContent = server.error
    ? `Server stopped: ${server.error}`
    : 'Server is not running. Save a different port to try again.';
}

function renderSettings(state) {
  if (!formLoaded || !formDirty) {
    els.port.value = String(state.settings.port);
    els.apiKey.value = state.settings.apiKey;
    els.allowLan.checked = Boolean(state.settings.allowLan);
    els.syncSettings.checked = Boolean(state.settings.syncGenerationSettings);
    formLoaded = true;
    if (!formDirty) els.port.removeAttribute('aria-invalid');
  }
}

function render(state) {
  renderAccount(state);
  renderTarget(state);
  renderServer(state);
  renderSettings(state);
}

function formatTime(at) {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function appendLog(line) {
  const wasNearBottom = els.log.scrollHeight - els.log.scrollTop - els.log.clientHeight < 32;
  const item = document.createElement('li');
  const time = document.createElement('time');
  time.textContent = formatTime(line.at);
  const text = document.createElement('span');
  const prefix = line.level === 'error' ? 'Error: ' : line.level === 'warn' ? 'Warning: ' : '';
  text.textContent = prefix + line.message;
  if (line.level === 'warn' || line.level === 'error') {
    text.className = `level-${line.level}`;
  }
  item.append(time, text);
  els.log.append(item);
  while (els.log.children.length > 300) els.log.firstElementChild.remove();
  els.emptyLog.hidden = true;
  if (wasNearBottom || els.log.children.length === 1) {
    els.log.scrollTop = els.log.scrollHeight;
  }
}

function showSettingsError(message) {
  els.settingsError.textContent = message;
  els.settingsError.hidden = false;
}

function clearSettingsError() {
  els.settingsError.hidden = true;
  els.settingsError.textContent = '';
}

function flashSaved(message = 'Saved.') {
  els.savedNote.textContent = message;
  if (savedNoteTimer) clearTimeout(savedNoteTimer);
  savedNoteTimer = setTimeout(() => {
    els.savedNote.textContent = '';
    savedNoteTimer = null;
  }, 3000);
}

function readPort() {
  const raw = els.port.value.trim();
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

formLoaded = false;
els.form.addEventListener('input', () => {
  formDirty = true;
  els.port.removeAttribute('aria-invalid');
  els.savedNote.textContent = '';
});

els.port.addEventListener('blur', () => {
  const port = readPort();
  if (els.port.value.trim() !== '' && port == null) els.port.setAttribute('aria-invalid', 'true');
});

els.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving) return;
  clearSettingsError();

  const port = readPort();
  if (port == null) {
    els.port.setAttribute('aria-invalid', 'true');
    showSettingsError('Port must be a whole number from 1024 to 65535.');
    els.port.focus();
    return;
  }

  const patch = {
    port,
    apiKey: els.apiKey.value.trim(),
    allowLan: els.allowLan.checked,
    syncGenerationSettings: els.syncSettings.checked,
  };
  saving = true;
  els.saveSettings.disabled = true;
  try {
    const state = await api.updateSettings(patch);
    formDirty = false;
    render(state);
    if (!state.server.running && state.server.error) {
      showSettingsError(`Saved, but the server could not start: ${state.server.error}`);
    } else {
      flashSaved('Saved.');
    }
  } catch (err) {
    showSettingsError(err?.message || 'Could not save settings.');
  } finally {
    saving = false;
    els.saveSettings.disabled = false;
  }
});

els.openJanitor.addEventListener('click', async () => {
  els.openJanitor.disabled = true;
  try {
    await api.openJanitor();
  } catch (err) {
    els.accountDetail.textContent = err?.message || 'Could not open the JanitorAI window.';
  } finally {
    els.openJanitor.disabled = false;
  }
});

function disarmClear() {
  clearArmed = false;
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = null;
  els.clearSession.textContent = 'Clear session';
  els.clearSession.classList.add('quiet');
  els.clearSession.classList.remove('primary');
}

els.clearSession.addEventListener('click', async () => {
  if (!clearArmed) {
    clearArmed = true;
    els.clearSession.textContent = 'Click again to clear sign-in';
    els.clearSession.classList.remove('quiet');
    els.clearSession.classList.add('primary');
    clearTimer = setTimeout(disarmClear, 5000);
    return;
  }
  disarmClear();
  els.clearSession.disabled = true;
  try {
    const state = await api.clearSession();
    render(state);
  } catch (err) {
    els.accountDetail.textContent = err?.message || 'Could not clear the session.';
  } finally {
    els.clearSession.disabled = false;
  }
});

els.endpointUrl.addEventListener('focus', () => els.endpointUrl.select());

api.onState(render);
api.onLog(appendLog);

(async function init() {
  try {
    const [state, logs] = await Promise.all([api.getState(), api.getLogs()]);
    render(state);
    for (const line of logs ?? []) appendLog(line);
  } catch (err) {
    els.accountStatus.textContent = 'Could not load JaniTavern state';
    els.accountDetail.textContent = err?.message || 'The control window could not reach the app.';
  }
})();
