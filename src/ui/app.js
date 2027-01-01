const api = window.janitavern;

const els = {
  appVersion: document.getElementById('app-version'),
  purpose: document.getElementById('purpose'),
  openSettings: document.getElementById('open-settings'),
  settingsDialog: document.getElementById('settings-dialog'),
  closeSettings: document.getElementById('close-settings'),
  cancelSettings: document.getElementById('cancel-settings'),
  settingsSummary: document.getElementById('settings-summary'),
  accountMarker: document.getElementById('account-marker'),
  accountStatus: document.getElementById('account-status'),
  accountDetail: document.getElementById('account-detail'),
  targetMarker: document.getElementById('target-marker'),
  targetStatus: document.getElementById('target-status'),
  targetDetail: document.getElementById('target-detail'),
  openJanitor: document.getElementById('open-janitor'),
  clearSession: document.getElementById('clear-session'),
  accountGenerationMarker: document.getElementById('account-generation-marker'),
  accountGenerationTitle: document.getElementById('account-generation-title'),
  accountGenerationDetail: document.getElementById('account-generation-detail'),
  localGenerationMarker: document.getElementById('local-generation-marker'),
  localGenerationTitle: document.getElementById('local-generation-title'),
  localGenerationDetail: document.getElementById('local-generation-detail'),
  endpointUrl: document.getElementById('endpoint-url'),
  lanField: document.getElementById('lan-field'),
  lanUrls: document.getElementById('lan-urls'),
  lanHint: document.getElementById('lan-hint'),
  serverMarker: document.getElementById('server-marker'),
  serverStatus: document.getElementById('server-status'),
  form: document.getElementById('settings-form'),
  sendNewChat: document.getElementById('send-new-chat'),
  sendWholePrompt: document.getElementById('send-whole-prompt'),
  redirectNewChat: document.getElementById('redirect-new-chat'),
  redirectCheck: document.getElementById('redirect-check'),
  redirectNewChatHint: document.getElementById('redirect-new-chat-hint'),
  responseLength: document.getElementById('response-length'),
  port: document.getElementById('port'),
  apiKey: document.getElementById('api-key'),
  allowLan: document.getElementById('allow-lan'),
  syncSettings: document.getElementById('sync-settings'),
  saveSettings: document.getElementById('save-settings'),
  settingsError: document.getElementById('settings-error'),
  savedNote: document.getElementById('saved-note'),
  consoleList: document.getElementById('console-list'),
  emptyConsole: document.getElementById('empty-console'),
  consoleStatus: document.getElementById('console-status'),
  copyConsole: document.getElementById('copy-console'),
  clearConsole: document.getElementById('clear-console'),
  log: document.getElementById('log'),
  emptyLog: document.getElementById('empty-log'),
  creditLink: document.getElementById('credit-link'),
};

let formLoaded = false;
let formDirty = false;
let lastState = null;
let saving = false;
let savedNoteTimer = null;
let consoleStatusTimer = null;
let clearArmed = false;
let clearTimer = null;

const consoleEntries = [];

const KIND_LABELS = {
  prompt: 'Prompt',
  reply: 'Reply',
  'helper-prompt': 'Helper prompt',
  'helper-result': 'Helper result',
  settings: 'Settings',
  edit: 'Edit',
  characters: 'Characters',
  'new-chat': 'New chat',
  export: 'Export',
  error: 'Error',
  notice: 'Notice',
};

function formatNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'not set';
}

function formatResponseLength(value) {
  return typeof value === 'boolean' ? (value ? 'Shorter' : 'Standard') : 'not set';
}

function setMarker(el, tone) {
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

function renderPurpose(state) {
  els.purpose.textContent = state.settings?.sendNewChat === false
    ? 'Bridges SillyTavern to JanitorAI through the chat that is open.'
    : 'Bridges SillyTavern to JanitorAI through a fresh chat for every prompt.';
}

function renderAccount(state) {
  const { account } = state;
  if (account.signedIn) {
    const display = account.userName ? `@${account.userName}` : account.name || account.id || 'JanitorAI user';
    setMarker(els.accountMarker, 'ok');
    els.accountStatus.textContent = `Signed in as ${display}`;
    const plan = account.plan === 'janitor+' ? ' janitor+ plan.' : account.plan === 'free' ? ' Free plan.' : '';
    els.accountDetail.textContent = state.janitorWindowOpen
      ? `Your JanitorAI session is active.${plan}`
      : `The JanitorAI window is closed.${plan} Reopen it to change the active chat.`;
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
  if (state.settings?.sendNewChat === false) {
    els.targetDetail.textContent = `Each SillyTavern prompt is sent in the open JanitorAI chat with ${bot}.`;
  } else if (state.settings?.redirectToNewChat === false) {
    els.targetDetail.textContent = `Each SillyTavern prompt starts a new chat with ${bot}; the JanitorAI window stays on the open chat.`;
  } else {
    els.targetDetail.textContent = `Each SillyTavern prompt starts a new chat with ${bot}, then switches the JanitorAI window to it.`;
  }
}

function renderGeneration(state) {
  const generation = state.generation ?? {};
  const account = generation.account ?? {};
  const local = generation.local ?? {};

  if (!state.account.signedIn) {
    setMarker(els.accountGenerationMarker, null);
    els.accountGenerationTitle.textContent = 'JanitorAI account settings';
    els.accountGenerationDetail.textContent = 'Sign in to JanitorAI to read its effective temperature, max tokens, and response length.';
  } else if (account.temperature == null && account.maxNewTokens == null && typeof account.shortResponses !== 'boolean') {
    setMarker(els.accountGenerationMarker, account.error ? 'warn' : null);
    els.accountGenerationTitle.textContent = 'Checking JanitorAI account settings';
    els.accountGenerationDetail.textContent = account.error
      ? `Could not read JanitorAI settings: ${account.error}`
      : 'Reading temperature, max tokens, and response length from your JanitorAI profile.';
  } else {
    setMarker(els.accountGenerationMarker, account.error ? 'warn' : 'ok');
    els.accountGenerationTitle.textContent = `JanitorAI account: temperature ${formatNumber(account.temperature)}, max tokens ${formatNumber(account.maxNewTokens)}, response length ${formatResponseLength(account.shortResponses)}`;
    const readAt = account.checkedAt ? ` at ${formatTime(account.checkedAt)}` : '';
    const tail = account.error ? ` Last refresh failed: ${account.error}` : '';
    const plan = account.plan ?? state.account.plan;
    const planLabel =
      plan === 'janitor+'
        ? 'janitor+, 5x Free plan'
        : plan === 'free'
          ? 'Free plan'
          : null;
    const context = `Context limit ${formatNumber(account.contextLength)} tokens${planLabel ? ` (${planLabel})` : ''}.`;
    els.accountGenerationDetail.textContent = `${context} Read from your JanitorAI profile and plan${readAt}.${tail}`;
  }

  if (generation.syncEnabled) {
    setMarker(els.localGenerationMarker, 'ok');
    els.localGenerationTitle.textContent = `SillyTavern sync: temperature ${formatNumber(local.temperature)}, max tokens ${formatNumber(local.maxNewTokens)}, response length ${formatResponseLength(local.shortResponses)}`;
    els.localGenerationDetail.textContent = 'The extension writes temperature and max tokens to JanitorAI, and each SillyTavern request can override them with its own temperature and max_tokens. Response length is set in Settings and synced to JanitorAI.';
  } else {
    setMarker(els.localGenerationMarker, null);
    els.localGenerationTitle.textContent = `SillyTavern sync: off · response length ${formatResponseLength(local.shortResponses)}`;
    els.localGenerationDetail.textContent = 'Temperature and max token overrides from SillyTavern requests are off. Response length is set in Settings and synced to JanitorAI. Change values in Extensions -> JaniTavern Extra to turn sync on.';
  }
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

function renderSettingsSummary(state) {
  const { server, settings } = state;
  const key = settings.apiKey ? 'API key on' : 'no API key';
  const lan = settings.allowLan ? 'LAN on' : 'LAN off';
  const mode = settings.sendNewChat === false
    ? 'Open JanitorAI chat'
    : settings.redirectToNewChat === false
      ? 'New chat, window stays'
      : 'New chat, window switches';
  const prompt = settings.sendWholePrompt ? 'whole prompt' : 'latest message';
  const responseLength = formatResponseLength(settings.shortResponses);
  els.settingsSummary.textContent = `Port ${settings.port ?? server.port} · ${key} · ${lan} · ${mode} · ${prompt} · response length ${responseLength}`;
}

function renderServer(state) {
  const { server, settings } = state;
  els.endpointUrl.value = server.url;
  renderLanUrls(server);
  renderSettingsSummary(state);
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

function updateRedirectAvailability() {
  const enabled = els.sendNewChat.checked;
  els.redirectNewChat.disabled = !enabled;
  els.redirectCheck.classList.toggle('is-disabled', !enabled);
  els.redirectNewChatHint.classList.toggle('is-disabled', !enabled);
}

function syncSettingsForm(state, force = false) {
  if (!state) return;
  if (!force && formLoaded && formDirty) return;
  els.port.value = String(state.settings.port);
  els.apiKey.value = state.settings.apiKey;
  els.allowLan.checked = Boolean(state.settings.allowLan);
  els.syncSettings.checked = Boolean(state.settings.syncGenerationSettings);
  els.sendNewChat.checked = state.settings.sendNewChat !== false;
  els.sendWholePrompt.checked = state.settings.sendWholePrompt === true;
  els.redirectNewChat.checked = state.settings.redirectToNewChat !== false;
  els.responseLength.value = state.settings.shortResponses === true ? 'true' : 'false';
  formLoaded = true;
  if (!formDirty) els.port.removeAttribute('aria-invalid');
  updateRedirectAvailability();
}

function renderVersion(state) {
  if (!els.appVersion) return;
  const version = typeof state?.version === 'string' ? state.version.trim() : '';
  els.appVersion.textContent = version ? `v${version}` : '';
}

function render(state) {
  lastState = state;
  renderVersion(state);
  renderPurpose(state);
  renderAccount(state);
  renderTarget(state);
  renderGeneration(state);
  renderServer(state);
  syncSettingsForm(state);
}

function formatTime(at) {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

function appendLog(line) {
  if (line.level === 'debug') return;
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

function createTextBlock(className, label, text) {
  const block = document.createElement('div');
  block.className = 'console-field';
  const heading = document.createElement('p');
  heading.className = 'console-label';
  heading.textContent = label;
  const pre = document.createElement('pre');
  pre.className = className;
  pre.textContent = text;
  block.append(heading, pre);
  return block;
}

function createConsoleEntry(entry) {
  const item = document.createElement('li');
  item.className = 'console-entry';
  item.dataset.kind = entry.kind || 'notice';
  if (entry.tone === 'ok' || entry.tone === 'warn') item.dataset.tone = entry.tone;

  const head = document.createElement('div');
  head.className = 'console-entry-head';
  const time = document.createElement('time');
  time.dateTime = new Date(entry.at).toISOString();
  time.textContent = formatTime(entry.at);
  const tag = document.createElement('span');
  tag.className = 'console-tag';
  tag.textContent = KIND_LABELS[entry.kind] ?? 'Event';
  const title = document.createElement('span');
  title.className = 'console-title';
  title.textContent = entry.title || KIND_LABELS[entry.kind] || 'Event';
  head.append(time, tag, title);
  item.append(head);

  if (Array.isArray(entry.details) && entry.details.length > 0) {
    const list = document.createElement('dl');
    list.className = 'console-details';
    for (const detail of entry.details) {
      const dt = document.createElement('dt');
      dt.textContent = detail.label;
      const dd = document.createElement('dd');
      dd.textContent = detail.value;
      list.append(dt, dd);
    }
    item.append(list);
  }

  if (entry.prompt) item.append(createTextBlock('console-text', 'Prompt', entry.prompt));
  if (entry.reply) item.append(createTextBlock('console-text', 'Reply', entry.reply));
  if (entry.thinking) {
    const details = document.createElement('details');
    details.className = 'console-thinking';
    const summary = document.createElement('summary');
    summary.textContent = 'Reasoning';
    const pre = document.createElement('pre');
    pre.className = 'console-text';
    pre.textContent = entry.thinking;
    details.append(summary, pre);
    item.append(details);
  }
  if (entry.error) item.append(createTextBlock('console-error', 'Error', entry.error));
  return item;
}

function syncConsoleEmpty() {
  els.emptyConsole.hidden = consoleEntries.length > 0;
}

function appendConsoleEntry(entry) {
  const wasNearBottom = els.consoleList.scrollHeight - els.consoleList.scrollTop - els.consoleList.clientHeight < 40;
  consoleEntries.push(entry);
  els.consoleList.append(createConsoleEntry(entry));
  while (consoleEntries.length > 80) {
    consoleEntries.shift();
    els.consoleList.firstElementChild?.remove();
  }
  syncConsoleEmpty();
  if (wasNearBottom || els.consoleList.children.length === 1) {
    els.consoleList.scrollTop = els.consoleList.scrollHeight;
  }
}

function renderConsoleList(entries) {
  consoleEntries.length = 0;
  els.consoleList.replaceChildren();
  for (const entry of entries ?? []) {
    consoleEntries.push(entry);
    els.consoleList.append(createConsoleEntry(entry));
  }
  syncConsoleEmpty();
  els.consoleList.scrollTop = els.consoleList.scrollHeight;
}

function consoleTranscript() {
  return consoleEntries.map((entry) => {
    const lines = [`[${formatTime(entry.at)}] ${entry.title || KIND_LABELS[entry.kind] || 'Event'}`];
    for (const detail of entry.details ?? []) {
      lines.push(`${detail.label}: ${detail.value}`);
    }
    if (entry.prompt) lines.push('', 'Prompt:', entry.prompt);
    if (entry.reply) lines.push('', 'Reply:', entry.reply);
    if (entry.thinking) lines.push('', 'Reasoning:', entry.thinking);
    if (entry.error) lines.push('', 'Error:', entry.error);
    return lines.join('\n');
  }).join('\n\n---\n\n');
}

function setConsoleStatus(message) {
  els.consoleStatus.textContent = message;
  if (consoleStatusTimer) clearTimeout(consoleStatusTimer);
  consoleStatusTimer = setTimeout(() => {
    els.consoleStatus.textContent = '';
    consoleStatusTimer = null;
  }, 3500);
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

function openSettingsDialog() {
  if (!lastState) return;
  formDirty = false;
  clearSettingsError();
  els.savedNote.textContent = '';
  syncSettingsForm(lastState, true);
  if (!els.settingsDialog.open) els.settingsDialog.showModal();
  els.sendNewChat.focus();
}

function closeSettingsDialog() {
  if (els.settingsDialog.open) els.settingsDialog.close();
}

els.openSettings.addEventListener('click', openSettingsDialog);
els.closeSettings.addEventListener('click', closeSettingsDialog);
els.cancelSettings.addEventListener('click', closeSettingsDialog);
els.settingsDialog.addEventListener('cancel', (event) => {
  if (saving) {
    event.preventDefault();
    return;
  }
  formDirty = false;
});
els.settingsDialog.addEventListener('close', () => {
  formDirty = false;
  clearSettingsError();
  els.savedNote.textContent = '';
  els.openSettings.focus();
});
els.sendNewChat.addEventListener('change', updateRedirectAvailability);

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
    sendNewChat: els.sendNewChat.checked,
    sendWholePrompt: els.sendWholePrompt.checked,
    redirectToNewChat: els.redirectNewChat.checked,
    shortResponses: els.responseLength.value === 'true',
  };
  saving = true;
  els.saveSettings.disabled = true;
  els.cancelSettings.disabled = true;
  els.closeSettings.disabled = true;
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
    els.cancelSettings.disabled = false;
    els.closeSettings.disabled = false;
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

els.copyConsole.addEventListener('click', async () => {
  const transcript = consoleTranscript();
  if (!transcript) {
    setConsoleStatus('Nothing to copy yet.');
    return;
  }
  try {
    await api.copyText(transcript);
    setConsoleStatus(`Copied ${consoleEntries.length} ${consoleEntries.length === 1 ? 'entry' : 'entries'}.`);
  } catch (err) {
    setConsoleStatus(`Could not copy: ${err?.message || 'clipboard failed'}`);
  }
});

els.clearConsole.addEventListener('click', async () => {
  try {
    await api.clearConsole();
    renderConsoleList([]);
    setConsoleStatus('Console cleared.');
  } catch (err) {
    setConsoleStatus(`Could not clear: ${err?.message || 'unknown error'}`);
  }
});

els.endpointUrl.addEventListener('focus', () => els.endpointUrl.select());

els.creditLink.addEventListener('click', async (event) => {
  event.preventDefault();
  try {
    await api.openExternal(els.creditLink.href);
  } catch {
    // The link is a courtesy; nothing in the panel depends on opening it.
  }
});

api.onState(render);
api.onLog(appendLog);
api.onConsoleEntry(appendConsoleEntry);
api.onConsoleClear(() => renderConsoleList([]));

(async function init() {
  try {
    const [state, logs, entries] = await Promise.all([api.getState(), api.getLogs(), api.getConsole()]);
    render(state);
    for (const line of logs ?? []) appendLog(line);
    renderConsoleList(entries ?? []);
  } catch (err) {
    els.accountStatus.textContent = 'Could not load JaniTavern state';
    els.accountDetail.textContent = err?.message || 'The control window could not reach the app.';
  }
})();
