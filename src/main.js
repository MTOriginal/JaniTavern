import { app, BrowserWindow, Menu, ipcMain, session } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SettingsStore } from './config.js';
import { JanitorClient } from './janitor/client.js';
import { Bridge } from './bridge.js';
import { createOpenAiServer } from './server/openai.js';
import { ORIGIN, SUPABASE_ANON_KEY, SUPABASE_STORAGE_KEY, SUPABASE_URL } from './janitor/constants.js';
import { sessionFromCookies, sessionFromJson } from './janitor/session.js';
import { lanUrls } from './network.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PARTITION = 'persist:janitorai';

let settingsStore;
let janitorSession;
let client;
let bridge;
let controlWindow = null;
let janitorWindow = null;
const janitorContents = new Set();
let server = null;
let serverInfo = { running: false, error: null };

let auth = null;
let account = null;
let accountToken = null;
let target = null;
let pendingChatLookup = null;
let logs = [];
let statusTimer = null;
let statusScheduled = null;

function log(level, message) {
  const line = { at: Date.now(), level, message };
  logs.push(line);
  if (logs.length > 300) logs.splice(0, logs.length - 300);
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('log:line', line);
  }
}

function liveJanitorContents() {
  return [...janitorContents].filter((contents) => !contents.isDestroyed());
}

function stateSnapshot() {
  const settings = settingsStore.get();
  return {
    account: auth?.accessToken
      ? { signedIn: true, id: account?.id ?? auth.userId ?? null, name: account?.name ?? '', userName: account?.userName ?? '', avatar: account?.avatar ?? null }
      : { signedIn: false },
    target,
    janitorWindowOpen: liveJanitorContents().length > 0,
    server: {
      running: serverInfo.running,
      error: serverInfo.error,
      host: settings.allowLan ? '0.0.0.0' : '127.0.0.1',
      port: settings.port,
      url: `http://127.0.0.1:${settings.port}/v1`,
      allowLan: Boolean(settings.allowLan),
      lanUrls: settings.allowLan ? lanUrls(settings.port) : [],
    },
    settings: {
      port: settings.port,
      apiKey: settings.apiKey,
      allowLan: Boolean(settings.allowLan),
      syncGenerationSettings: Boolean(settings.syncGenerationSettings),
    },
  };
}

function broadcastState() {
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('state:update', stateSnapshot());
  }
}

let lastBrowserSession = null;
let accountRefreshInFlight = false;

const READ_LOCAL_TOKEN_SCRIPT = `(() => {
  try {
    const base = localStorage.getItem(${JSON.stringify(SUPABASE_STORAGE_KEY)});
    if (base != null) return { ok: true, value: base };
    const first = localStorage.getItem(${JSON.stringify(`${SUPABASE_STORAGE_KEY}.0`)});
    if (first == null) return { ok: true, value: null };
    let combined = first;
    for (let i = 1; i < 16; i += 1) {
      const part = localStorage.getItem(${JSON.stringify(SUPABASE_STORAGE_KEY)} + '.' + i);
      if (part == null) break;
      combined += part;
    }
    return { ok: true, value: combined };
  } catch {
    return { ok: false };
  }
})()`;

const READ_ACTIVE_PERSONA_SCRIPT = `(() => {
  try {
    const anchor =
      document.querySelector('button[aria-label$="Commands"]') ||
      document.querySelector('[data-chat-composer]');
    if (!anchor) return { ok: false };
    const fiberKey = Object.keys(anchor).find((key) => key.startsWith('__reactFiber$'));
    if (!fiberKey) return { ok: false };
    let fiber = anchor[fiberKey];
    for (let depth = 0; fiber && depth < 30; depth += 1, fiber = fiber.return) {
      const store = fiber.memoizedProps?.chatStore;
      if (!store) continue;
      const chatId = store.chatInfo?.chat?.id;
      if (chatId == null) return { ok: false };
      return { ok: true, chatId: String(chatId), personaId: store.composerPersonaId ?? null };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
})()`;

async function resolvePagePersona(pageTarget) {
  for (const contents of liveJanitorContents()) {
    let url;
    try {
      url = new URL(contents.getURL());
    } catch {
      continue;
    }
    if (!url.origin.startsWith(ORIGIN)) continue;
    const match = url.pathname.match(/^\/chats\/([^/]+)\/?$/);
    if (!match || decodeURIComponent(match[1]) !== String(pageTarget.chatId)) continue;
    const result = await contents.executeJavaScript(READ_ACTIVE_PERSONA_SCRIPT, false).catch(() => null);
    if (!result?.ok || result.chatId !== String(pageTarget.chatId)) continue;
    const personaId = result.personaId ?? null;
    if (target?.chatId === pageTarget.chatId && target.personaId !== personaId) {
      target = { ...target, personaId };
    }
    return { resolved: true, personaId };
  }
  return { resolved: false, personaId: pageTarget.personaId ?? null };
}

async function readBrowserSession() {
  try {
    const cookies = await janitorSession.cookies.get({ url: ORIGIN });
    const session = sessionFromCookies(cookies);
    if (session) return { status: 'signedIn', session };
  } catch {
    // Fall through to the page storage check.
  }
  let sawReadablePage = false;
  for (const contents of liveJanitorContents()) {
    if (!contents.getURL().startsWith(ORIGIN)) continue;
    const result = await contents.executeJavaScript(READ_LOCAL_TOKEN_SCRIPT, false).catch(() => null);
    if (!result?.ok) continue;
    sawReadablePage = true;
    const session = sessionFromJson(result.value);
    if (session) return { status: 'signedIn', session };
  }
  // Only call it signed out when a loaded JanitorAI page was actually readable.
  return { status: sawReadablePage ? 'signedOut' : 'unknown' };
}

async function refreshAuthToken() {
  if (!auth?.refreshToken) return null;
  try {
    const res = await janitorSession.fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ refresh_token: auth.refreshToken }),
    });
    if (!res.ok) {
      log('warn', `Supabase token refresh failed (${res.status})`);
      return null;
    }
    const data = await res.json();
    if (!data.access_token) return null;
    auth = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? auth.refreshToken,
      expiresAt: typeof data.expires_at === 'number' ? data.expires_at : Math.floor(Date.now() / 1000) + 3600,
      userId: data.user?.id ?? auth.userId ?? null,
    };
    return auth;
  } catch (err) {
    log('warn', `Supabase token refresh failed: ${err.message}`);
    return null;
  }
}

async function getAuthSession() {
  const browser = await readBrowserSession();
  if (browser.status === 'signedIn') {
    const next = browser.session;
    const changed =
      !lastBrowserSession ||
      lastBrowserSession.accessToken !== next.accessToken ||
      lastBrowserSession.refreshToken !== next.refreshToken;
    if (changed) {
      lastBrowserSession = { accessToken: next.accessToken, refreshToken: next.refreshToken };
      // Do not replace tokens we refreshed in memory with an older browser copy.
      if (!auth || auth.accessToken !== next.accessToken) auth = { ...next };
    }
  } else if (browser.status === 'signedOut') {
    auth = null;
    lastBrowserSession = null;
  }
  const now = Math.floor(Date.now() / 1000);
  if (auth?.accessToken && (auth.expiresAt === 0 || auth.expiresAt - 60 > now)) return auth;
  if (auth?.refreshToken) {
    const refreshed = await refreshAuthToken();
    if (refreshed) return refreshed;
  }
  return auth?.accessToken ? auth : null;
}

async function refreshAccount() {
  if (accountRefreshInFlight) return;
  accountRefreshInFlight = true;
  try {
    const current = await getAuthSession();
    if (!current?.accessToken) {
      if (account || target) {
        account = null;
        accountToken = null;
        target = null;
        log('info', 'Signed out of JanitorAI.');
        broadcastState();
      }
      return;
    }
    if (account && accountToken === current.accessToken) return;
    const raw = await client.getProfile();
    const profile = raw && typeof raw === 'object' && raw.id == null && raw.profile ? raw.profile : raw;
    if (!profile?.id) throw new Error('Profile response has no id');
    account = {
      id: profile.id,
      name: profile.name ?? '',
      userName: profile.user_name ?? '',
      avatar: profile.avatar ?? null,
    };
    accountToken = current.accessToken;
    log('info', `Signed in to JanitorAI as ${account.name || account.userName || account.id}.`);
    for (const contents of liveJanitorContents()) {
      await onJanitorNavigate(contents.getURL());
    }
    broadcastState();
  } catch (err) {
    log('debug', `Account check: ${err.message}`);
  } finally {
    accountRefreshInFlight = false;
  }
}

function scheduleStatusCheck(delay = 700) {
  if (statusScheduled) clearTimeout(statusScheduled);
  statusScheduled = setTimeout(() => {
    statusScheduled = null;
    refreshAccount();
  }, delay);
}

async function onJanitorNavigate(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return;
  }
  const match = url.pathname.match(/^\/chats\/([^/]+)\/?$/);
  if (!match) return;
  const chatId = decodeURIComponent(match[1]);
  if (!chatId || chatId.startsWith('preview_')) return;
  if (target?.chatId === chatId && target.characterId) return;
  if (pendingChatLookup === chatId) return;
  pendingChatLookup = chatId;
  try {
    const view = await client.getChat(chatId);
    const chat = view?.chat;
    if (!chat?.character_id) return;
    target = {
      chatId: String(chat.id ?? chatId),
      characterId: chat.character_id,
      characterName: view?.character?.name ?? '',
      personaId: chat.persona_id ?? null,
      size: view?.chatMessages?.length ?? 0,
      detectedAt: Date.now(),
    };
    log('info', `Active chat: ${target.characterName || 'JanitorAI character'} (chat ${target.chatId}).`);
    broadcastState();
  } catch (err) {
    log('warn', `Could not read chat ${chatId}: ${err.message}`);
  } finally {
    if (pendingChatLookup === chatId) pendingChatLookup = null;
  }
}

function createJanitorWindow() {
  if (janitorWindow && !janitorWindow.isDestroyed()) {
    if (janitorWindow.isMinimized()) janitorWindow.restore();
    janitorWindow.show();
    janitorWindow.focus();
    return;
  }
  janitorWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    title: 'JanitorAI',
    autoHideMenuBar: true,
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const wc = janitorWindow.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    return { action: 'deny' };
  });
  janitorWindow.on('closed', () => {
    janitorWindow = null;
    broadcastState();
  });
  janitorWindow.loadURL(`${ORIGIN}/`);
  broadcastState();
}

// Tracks every JanitorAI window (main window and popups) for session reads and route changes.
function trackJanitorContents(contents) {
  if (contents.session !== janitorSession) return;
  janitorContents.add(contents);
  const handleUrl = (url) => {
    onJanitorNavigate(url);
    scheduleStatusCheck();
  };
  contents.on('did-navigate', (_event, url) => handleUrl(url));
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) handleUrl(url);
  });
  contents.on('did-finish-load', () => {
    onJanitorNavigate(contents.getURL());
    scheduleStatusCheck(300);
  });
  contents.once('destroyed', () => {
    janitorContents.delete(contents);
    broadcastState();
  });
  broadcastState();
}

function createControlWindow() {
  controlWindow = new BrowserWindow({
    width: 480,
    height: 760,
    minWidth: 380,
    minHeight: 560,
    title: 'JaniTavern',
    autoHideMenuBar: true,
    backgroundColor: '#f4efe6',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controlWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));
  controlWindow.on('closed', () => {
    controlWindow = null;
  });
}

async function startServer() {
  await stopServer();
  const { port, allowLan } = settingsStore.get();
  const host = allowLan ? '0.0.0.0' : '127.0.0.1';
  const candidate = createOpenAiServer({
    bridge,
    getSettings: () => settingsStore.get(),
    updateSettings: (patch) => {
      const next = settingsStore.update(patch);
      broadcastState();
      return next;
    },
    onLog: log,
  });
  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      candidate.once('error', onError);
      candidate.listen(port, host, () => {
        candidate.off('error', onError);
        resolve();
      });
    });
    candidate.on('error', (err) => log('error', `Local server error: ${err.message}`));
    server = candidate;
    serverInfo = { running: true, error: null };
    log(
      'info',
      allowLan
        ? `OpenAI-compatible endpoint ready on port ${port}, reachable from your local network.`
        : `OpenAI-compatible endpoint ready at http://127.0.0.1:${port}/v1`,
    );
  } catch (err) {
    serverInfo = {
      running: false,
      error: err.code === 'EADDRINUSE' ? `Port ${port} is already in use by another program.` : err.message,
    };
    log('error', `Could not start the local server on 127.0.0.1:${port}: ${serverInfo.error}`);
  }
  broadcastState();
}

async function stopServer() {
  if (!server) return;
  const current = server;
  server = null;
  await new Promise((resolve) => {
    current.close(() => resolve());
    setTimeout(resolve, 1500).unref?.();
  });
}

function sanitizeSettingsPatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (typeof patch.apiKey === 'string') out.apiKey = patch.apiKey.trim();
  if (Number.isInteger(patch.port) && patch.port >= 1024 && patch.port <= 65535) out.port = patch.port;
  if (typeof patch.allowLan === 'boolean') out.allowLan = patch.allowLan;
  if (typeof patch.syncGenerationSettings === 'boolean') out.syncGenerationSettings = patch.syncGenerationSettings;
  return out;
}

function registerIpc() {
  ipcMain.handle('app:get-state', () => stateSnapshot());
  ipcMain.handle('app:get-logs', () => logs);
  ipcMain.handle('app:open-janitor', () => {
    createJanitorWindow();
    return true;
  });
  ipcMain.handle('app:clear-session', async () => {
    auth = null;
    account = null;
    accountToken = null;
    target = null;
    pendingChatLookup = null;
    lastBrowserSession = null;
    try {
      await janitorSession.clearStorageData();
    } catch (err) {
      log('warn', `Could not clear session data: ${err.message}`);
    }
    if (janitorWindow && !janitorWindow.isDestroyed()) {
      janitorWindow.loadURL(`${ORIGIN}/`);
    }
    log('info', 'Cleared saved JanitorAI session data.');
    broadcastState();
    return stateSnapshot();
  });
  ipcMain.handle('settings:update', async (_event, patch) => {
    const before = settingsStore.get();
    const next = settingsStore.update(sanitizeSettingsPatch(patch));
    if (next.port !== before.port || next.allowLan !== before.allowLan) {
      await startServer();
    } else {
      broadcastState();
    }
    return stateSnapshot();
  });
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  settingsStore = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'));
  janitorSession = session.fromPartition(PARTITION);
  app.on('web-contents-created', (_event, contents) => trackJanitorContents(contents));
  client = new JanitorClient({
    fetch: (url, init) => janitorSession.fetch(url, init),
    getSession: getAuthSession,
    onLog: log,
  });
  bridge = new Bridge({
    client,
    getTarget: () => target,
    getConfig: () => settingsStore.get(),
    resolvePersona: resolvePagePersona,
    onLog: log,
  });
  registerIpc();
  createControlWindow();
  createJanitorWindow();
  await startServer();
  statusTimer = setInterval(() => {
    if (liveJanitorContents().length > 0) refreshAccount();
  }, 3000);

  app.on('activate', () => {
    if (!controlWindow) createControlWindow();
  });
});

app.on('before-quit', () => {
  if (statusTimer) clearInterval(statusTimer);
  stopServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
