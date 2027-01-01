import { app, BrowserWindow, Menu, clipboard, ipcMain, session, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SettingsStore, sanitizeSettingsPatch } from './config.js';
import { JanitorClient } from './janitor/client.js';
import { CharacterScanJobs, scanCharacters } from './janitor/characters.js';
import { CharacterCache } from './janitor/character-cache.js';
import { Bridge, BridgeError } from './bridge.js';
import { createOpenAiServer } from './server/openai.js';
import { ORIGIN, SUPABASE_ANON_KEY, SUPABASE_STORAGE_KEY, SUPABASE_URL } from './janitor/constants.js';
import { FREE_CONTEXT_LIMIT, PLUS_CONTEXT_LIMIT, deriveAccountPlan } from './janitor/plan.js';
import { sessionFromCookies, sessionFromJson } from './janitor/session.js';
import { lanUrls } from './network.js';
import { createConsoleStore } from './console.js';
import { buildChatExport, collectTranscriptMessages } from './chat-export.js';
import { redactText } from './lib/redact.js';
import { splitThinkContent, streamThinkContent } from './lib/think.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ID = 'com.mtoriginal.janitavern';
const USER_DATA_FOLDER = 'JaniTavern';
const PARTITION = 'persist:janitorai';
const HELPER_TIMEOUT_MS = 120000;
const PAGE_CHAT_TIMEOUT_MS = 30 * 60 * 1000;
const PAGE_CHAT_POLL_MS = 150;
const EFFECTIVE_REFRESH_MS = 12000;

app.setPath('userData', path.join(app.getPath('appData'), USER_DATA_FOLDER));

function windowIcon() {
  return path.join(__dirname, 'ui', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
}

let settingsStore;
let janitorSession;
let client;
let characterScans = null;
let characterCache = null;
let bridge;
let consoleStore;
let controlWindow = null;
let janitorWindow = null;
const janitorContents = new Set();
let server = null;
let serverInfo = { running: false, error: null };

let auth = null;
let account = null;
let accountToken = null;
let target = null;
let personaSelection = {
  active: false,
  personaId: null,
  chatId: null,
  applied: false,
  appliedChatId: null,
  appliedPersonaId: null,
};
let pendingChatLookup = null;
let pendingChatNavigation = null;
let logs = [];
let statusTimer = null;
let statusScheduled = null;

const EMPTY_ACCOUNT_GENERATION = {
  temperature: null,
  maxNewTokens: null,
  shortResponses: null,
  contextLength: null,
  plan: null,
  source: null,
  checkedAt: null,
  error: null,
};
let effectiveAccount = { ...EMPTY_ACCOUNT_GENERATION };
let effectiveRefreshAt = 0;
let effectiveRefreshInFlight = null;

function log(level, message) {
  const line = { at: Date.now(), level, message: redactText(String(message)) };
  logs.push(line);
  if (logs.length > 300) logs.splice(0, logs.length - 300);
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('log:line', line);
  }
}

function liveJanitorContents() {
  return [...janitorContents].filter((contents) => !contents.isDestroyed());
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function localGenerationSettings(settings) {
  const generation = settings.janitorConfig?.generation_settings ?? {};
  return {
    temperature: numberOrNull(generation.temperature),
    maxNewTokens: numberOrNull(generation.max_new_token),
    shortResponses: settings.shortResponses === true,
  };
}

function stateSnapshot() {
  const settings = settingsStore.get();
  return {
    version: app.getVersion(),
    account: auth?.accessToken
      ? {
          signedIn: true,
          id: account?.id ?? auth.userId ?? null,
          name: account?.name ?? '',
          userName: account?.userName ?? '',
          avatar: account?.avatar ?? null,
          plan: account?.plan ?? null,
          contextLimit: account?.contextLimit ?? null,
        }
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
      sendNewChat: settings.sendNewChat !== false,
      sendWholePrompt: Boolean(settings.sendWholePrompt),
      redirectToNewChat: settings.redirectToNewChat !== false,
      shortResponses: settings.shortResponses === true,
    },
    generation: {
      syncEnabled: Boolean(settings.syncGenerationSettings),
      local: localGenerationSettings(settings),
      account: { ...effectiveAccount },
    },
  };
}

function broadcastState() {
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('state:update', stateSnapshot());
  }
}

function resetGenerationState() {
  effectiveAccount = { ...EMPTY_ACCOUNT_GENERATION };
  effectiveRefreshAt = 0;
  effectiveRefreshInFlight = null;
}

function updateAccountGeneration(generation, source = 'janitorai', { forceBroadcast = false } = {}) {
  if (!generation || typeof generation !== 'object') return;
  const plan = account?.plan ?? null;
  const contextLength = account?.contextLimit ?? numberOrNull(generation.context_length ?? generation.contextLength);
  const shortResponses =
    typeof generation.enable_short_responses === 'boolean'
      ? generation.enable_short_responses
      : typeof generation.shortResponses === 'boolean'
        ? generation.shortResponses
        : null;
  const next = {
    temperature: numberOrNull(generation.temperature),
    maxNewTokens: numberOrNull(generation.max_new_token ?? generation.maxNewTokens),
    shortResponses,
    contextLength,
    plan,
    source,
    checkedAt: Date.now(),
    error: null,
  };
  const changed =
    next.temperature !== effectiveAccount.temperature ||
    next.maxNewTokens !== effectiveAccount.maxNewTokens ||
    next.shortResponses !== effectiveAccount.shortResponses ||
    next.contextLength !== effectiveAccount.contextLength ||
    next.plan !== effectiveAccount.plan ||
    next.source !== effectiveAccount.source ||
    next.error !== effectiveAccount.error;
  effectiveAccount = next;
  if (changed || forceBroadcast) broadcastState();
}

function generationFromApiSettings(apiSettings) {
  const generation = apiSettings?.settings?.generation_settings ?? apiSettings?.legacy_config?.generation_settings;
  return generation && typeof generation === 'object' ? generation : null;
}

function handleEffectiveGeneration(info) {
  if (!info || typeof info !== 'object') return;
  if (info.profile) updateAccountGeneration(info.profile, 'janitorai');
  broadcastState();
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

function findReactStoreScript() {
  return `
    const findStores = () => {
      let userStore = null;
      let chatStore = null;
      const anchors = [
        document.querySelector('[data-chat-composer]'),
        document.querySelector('button[aria-label$="Commands"]'),
        document.querySelector('#root'),
        document.body,
      ].filter(Boolean);
      for (const anchor of anchors) {
        const fiberKey = Object.keys(anchor).find((key) => key.startsWith('__reactFiber$'));
        let fiber = fiberKey ? anchor[fiberKey] : null;
        for (let depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
          const props = fiber.memoizedProps;
          if (!props || typeof props !== 'object') continue;
          if (!userStore && props.userStore && typeof props.userStore === 'object') userStore = props.userStore;
          if (!chatStore && props.chatStore && typeof props.chatStore === 'object') chatStore = props.chatStore;
          if (userStore && chatStore) break;
        }
        if (userStore && chatStore) break;
      }
      return { userStore, chatStore };
    };
  `;
}

function continuationSuffix(fullRaw, baselineRaw) {
  const full = String(fullRaw ?? '');
  const baseline = String(baselineRaw ?? '');
  if (!baseline) return full;
  if (full.startsWith(baseline)) return full.slice(baseline.length);
  const trimEndBaseline = baseline.replace(/\s+$/, '');
  if (trimEndBaseline && full.startsWith(trimEndBaseline)) return full.slice(trimEndBaseline.length);
  const trimmedBaseline = baseline.trim();
  if (trimmedBaseline) {
    const trimmedFullStart = full.trimStart();
    if (trimmedFullStart.startsWith(trimmedBaseline)) {
      const offset = full.length - trimmedFullStart.length;
      return full.slice(offset + trimmedBaseline.length);
    }
    const index = full.indexOf(trimmedBaseline);
    if (index >= 0) return full.slice(index + trimmedBaseline.length);
  }
  let common = 0;
  const limit = Math.min(full.length, baseline.length);
  while (common < limit && full[common] === baseline[common]) common += 1;
  if (common > 0 && common >= Math.min(limit, Math.floor(trimmedBaseline.length * 0.8))) {
    return full.slice(common);
  }
  return null;
}

const READ_PAGE_GENERATION_SCRIPT = `(() => {
  try {
    ${findReactStoreScript()}
    const { userStore } = findStores();
    const generation = userStore?.config?.generation_settings;
    if (!generation) return { ok: false };
    return {
      ok: true,
      temperature: typeof generation.temperature === 'number' ? generation.temperature : null,
      max_new_token: typeof generation.max_new_token === 'number' ? generation.max_new_token : null,
      enable_short_responses: typeof generation.enable_short_responses === 'boolean' ? generation.enable_short_responses : false,
      context_length: typeof generation.context_length === 'number' ? generation.context_length : null,
    };
  } catch {
    return { ok: false };
  }
})()`;

function liveUpdateGenerationScript(patch) {
  return `(async () => {
    const patch = ${JSON.stringify(patch)};
    try {
      ${findReactStoreScript()}
      const { userStore } = findStores();
      if (!userStore || typeof userStore.forceUpdateConfig !== 'function' || !userStore.profile?.id) {
        return { ok: false, reason: 'no-store' };
      }
      const accepted = await userStore.forceUpdateConfig({ generation_settings: patch }, userStore.profile.id);
      const generation = userStore.config?.generation_settings ?? {};
      return {
        ok: Boolean(accepted),
        temperature: typeof generation.temperature === 'number' ? generation.temperature : null,
        maxNewTokens: typeof generation.max_new_token === 'number' ? generation.max_new_token : null,
        shortResponses: generation.enable_short_responses === true,
        contextLength: typeof generation.context_length === 'number' ? generation.context_length : null,
      };
    } catch (error) {
      return { ok: false, reason: String(error?.message || error) };
    }
  })()`;
}

function normalizePersonaSelectionId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text || text === 'profile' || text === 'null' || text === 'undefined') return null;
  return text;
}

function normalizeJanitorPersona(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id == null ? '' : String(raw.id).trim();
  if (!id) return null;
  const name = String(raw.name ?? '').trim() || 'Unnamed persona';
  const appearance = typeof raw.appearance === 'string'
    ? raw.appearance
    : (typeof raw.description === 'string' ? raw.description : '');
  const avatar = typeof raw.avatar === 'string' ? raw.avatar.trim() : '';
  const buildAvatarUrl = (value) => {
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith('/avatars/')) return `https://ella.janitorai.com${value}`;
    return `https://ella.janitorai.com/avatars/${value.replace(/^\/+/, '')}`;
  };
  const avatarUrl = typeof raw.avatarUrl === 'string' && raw.avatarUrl
    ? raw.avatarUrl
    : buildAvatarUrl(avatar);
  return {
    id,
    name,
    description: appearance,
    appearance,
    avatar,
    avatarUrl,
    pronouns: raw.pronouns ?? null,
  };
}

function setOpenPagePersonaScript(personaId, chatId = null) {
  const wantedPersona = normalizePersonaSelectionId(personaId);
  const wantedChat = chatId == null ? null : String(chatId);
  return `(async () => {
    const wantedPersona = ${JSON.stringify(wantedPersona)};
    const wantedChat = ${JSON.stringify(wantedChat)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    ${findReactStoreScript()}
    const normalizeId = (value) => {
      const rawValue = value && typeof value === 'object' ? (value.id ?? value.personaId ?? null) : value;
      if (rawValue === null || rawValue === undefined) return null;
      const text = String(rawValue).trim();
      if (!text || text === 'profile' || text === 'undefined' || text === 'null') return null;
      return text;
    };
    const stores = findStores();
    const chatStore = stores.chatStore;
    if (!chatStore || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const chatId = String(chatStore.chatInfo.chat.id);
    if (wantedChat && chatId !== wantedChat) {
      return { ok: false, code: 'CHAT_MISMATCH', chatId, message: 'The JanitorAI window is showing a different chat.' };
    }
    const readCurrent = () => {
      if ('composerPersonaId' in chatStore) return normalizeId(chatStore.composerPersonaId);
      if (typeof chatStore.composerPersonaId !== 'undefined') return normalizeId(chatStore.composerPersonaId);
      return normalizeId(chatStore.activePersona?.id ?? chatStore.chatInfo?.chat?.persona_id ?? null);
    };
    const initial = readCurrent();
    if (initial === wantedPersona) {
      return { ok: true, chatId, personaId: initial, changed: false };
    }
    const collectPersonas = () => {
      const lists = [
        chatStore.userPersonaStore?.personas,
        stores.userStore?.personas,
        chatStore.personas,
        chatStore.chatInfo?.personas,
        chatStore.sourceSnapshot?.personas,
      ];
      const result = [];
      const seen = new Set();
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const persona of list) {
          if (!persona || typeof persona !== 'object') continue;
          const id = normalizeId(persona.id ?? persona._sourcePersonaId ?? null);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          result.push({ ...persona, id });
        }
      }
      return result;
    };
    const findPersona = (id) => {
      if (!id) return null;
      const activeId = normalizeId(chatStore.activePersona?.id ?? null);
      if (activeId === id && chatStore.activePersona && typeof chatStore.activePersona === 'object') {
        return { ...chatStore.activePersona, id };
      }
      return collectPersonas().find((persona) => persona.id === id) || null;
    };
    let persona = null;
    if (wantedPersona) {
      const deadline = Date.now() + 2000;
      while (!persona && Date.now() < deadline) {
        persona = findPersona(wantedPersona);
        if (!persona) await sleep(80);
      }
      if (!persona) {
        return {
          ok: false,
          code: 'PERSONA_NOT_FOUND',
          chatId,
          message: 'JanitorAI does not have that persona available on the open page. Open JanitorAI once to let its persona list load, then try again.',
        };
      }
    }
    const setter = chatStore.setActivePersona;
    const directSet = (value) => {
      try {
        chatStore.activePersona = value;
        chatStore.choseProfile = value === null;
      } catch {}
    };
    const apply = async () => {
      if (typeof setter === 'function') {
        try {
          await setter.call(chatStore, persona);
          return;
        } catch {}
      }
      directSet(persona);
    };
    await apply();
    for (let i = 0; i < 20; i += 1) {
      if (readCurrent() === wantedPersona) {
        return { ok: true, chatId, personaId: readCurrent(), changed: true };
      }
      if (i === 8) await apply();
      await sleep(50);
    }
    directSet(persona);
    await sleep(100);
    const finalPersona = readCurrent();
    if (finalPersona === wantedPersona) {
      return { ok: true, chatId, personaId: finalPersona, changed: true };
    }
    return {
      ok: false,
      code: 'PERSONA_SET_FAILED',
      chatId,
      currentPersonaId: finalPersona,
      message: 'JanitorAI did not change the composer persona.',
    };
  })()`;
}

async function readOpenPagePersona(chatId = null) {
  const wantedChat = chatId == null ? null : String(chatId);
  for (const contents of liveJanitorContents()) {
    let url;
    try {
      url = new URL(contents.getURL());
    } catch {
      continue;
    }
    if (!url.origin.startsWith(ORIGIN)) continue;
    const match = url.pathname.match(/^\/chats\/([^/]+)\/?$/);
    if (!match) continue;
    const pageChatId = decodeURIComponent(match[1]);
    if (wantedChat && pageChatId !== wantedChat) continue;
    const result = await contents.executeJavaScript(READ_ACTIVE_PERSONA_SCRIPT, false).catch(() => null);
    if (!result?.ok || !result.chatId) continue;
    if (wantedChat && result.chatId !== wantedChat) continue;
    return { resolved: true, chatId: String(result.chatId), personaId: result.personaId ?? null };
  }
  return { resolved: false, chatId: wantedChat, personaId: null };
}

function hasLiveJanitorChatContents(chatId) {
  const wantedChat = String(chatId);
  for (const contents of liveJanitorContents()) {
    try {
      const url = new URL(contents.getURL());
      if (!url.origin.startsWith(ORIGIN)) continue;
      const match = url.pathname.match(/^\/chats\/([^/]+)\/?$/);
      if (match && decodeURIComponent(match[1]) === wantedChat) return true;
    } catch {}
  }
  return false;
}

async function applyPersonaToOpenPages(personaId, chatId = null) {
  const wantedChat = chatId == null ? null : String(chatId);
  const results = [];
  for (const contents of liveJanitorContents()) {
    let url;
    try {
      url = new URL(contents.getURL());
    } catch {
      continue;
    }
    if (!url.origin.startsWith(ORIGIN)) continue;
    const match = url.pathname.match(/^\/chats\/([^/]+)\/?$/);
    if (!match) continue;
    const pageChatId = decodeURIComponent(match[1]);
    if (wantedChat && pageChatId !== wantedChat) continue;
    const result = await contents
      .executeJavaScript(setOpenPagePersonaScript(personaId, pageChatId), false)
      .catch((err) => ({ ok: false, code: 'PAGE_SCRIPT_ERROR', message: String(err?.message || err) }));
    results.push({ pageChatId, result });
    if (result?.ok) return { applied: true, result };
  }
  return { applied: false, result: results[0]?.result ?? null };
}

async function applyPersonaToOpenChatWithRetry(personaId, chatId, timeoutMs = 5000) {
  const wantedChat = chatId == null ? null : String(chatId);
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const outcome = await applyPersonaToOpenPages(personaId, wantedChat).catch(() => ({ applied: false, result: null }));
    last = outcome;
    if (outcome?.applied) return outcome;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return last ?? { applied: false, result: null };
}

async function listJanitorPersonas() {
  const rawPersonas = await client.getPersonas();
  const personas = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawPersonas) ? rawPersonas : []) {
    const persona = normalizeJanitorPersona(raw);
    if (!persona || seen.has(persona.id)) continue;
    seen.add(persona.id);
    personas.push(persona);
  }
  const live = target?.chatId ? await readOpenPagePersona(target.chatId) : { resolved: false, personaId: null };
  const activePersonaId = personaSelection.active
    ? personaSelection.personaId
    : (live?.resolved ? live.personaId : (target?.personaId ?? null));
  return {
    personas,
    activePersonaId: activePersonaId ?? null,
    selectedPersonaId: personaSelection.active ? personaSelection.personaId : null,
  };
}

async function selectJanitorPersona({ personaId = null, chatId = null } = {}) {
  const normalizedPersonaId = normalizePersonaSelectionId(personaId);
  const normalizedChatId = chatId == null || !String(chatId).trim() ? null : String(chatId).trim();
  personaSelection = {
    active: true,
    personaId: normalizedPersonaId,
    chatId: normalizedChatId,
    applied: false,
    appliedChatId: null,
    appliedPersonaId: null,
  };
  if (target && normalizedChatId && String(target.chatId) === normalizedChatId && target.personaId !== normalizedPersonaId) {
    target = { ...target, personaId: normalizedPersonaId };
    broadcastState();
  }
  let applied = false;
  if (normalizedChatId) {
    let outcome = await applyPersonaToOpenPages(normalizedPersonaId, normalizedChatId).catch(() => ({ applied: false }));
    if (!outcome?.applied && hasLiveJanitorChatContents(normalizedChatId)) {
      outcome = await applyPersonaToOpenChatWithRetry(normalizedPersonaId, normalizedChatId, 5000).catch(() => ({ applied: false }));
    }
    applied = Boolean(outcome?.applied);
    if (applied) {
      personaSelection.applied = true;
      personaSelection.appliedChatId = normalizedChatId;
      personaSelection.appliedPersonaId = normalizedPersonaId;
    }
  }
  log(
    'info',
    `Persona ${normalizedPersonaId ? `#${normalizedPersonaId}` : 'profile'} selected from SillyTavern${normalizedChatId ? ` for JanitorAI chat ${normalizedChatId}` : ''}.`,
  );
  return { ok: true, personaId: normalizedPersonaId, chatId: normalizedChatId, applied };
}

async function applyPendingPersonaOverride(chatId) {
  if (!personaSelection.active || !personaSelection.chatId) return false;
  const id = chatId == null ? '' : String(chatId);
  if (!id) return false;
  if (String(personaSelection.chatId) !== id) return false;
  if (personaSelection.applied
    && personaSelection.appliedChatId === id
    && personaSelection.appliedPersonaId === personaSelection.personaId) {
    return true;
  }
  const outcome = await applyPersonaToOpenChatWithRetry(personaSelection.personaId, id).catch(() => ({ applied: false }));
  if (outcome?.applied) {
    personaSelection.applied = true;
    personaSelection.appliedChatId = id;
    personaSelection.appliedPersonaId = personaSelection.personaId;
    if (target?.chatId === id && target.personaId !== personaSelection.personaId) {
      target = { ...target, personaId: personaSelection.personaId };
      broadcastState();
    }
    return true;
  }
  return false;
}

async function resolvePagePersona(pageTarget) {
  const targetChatId = pageTarget?.chatId == null ? null : String(pageTarget.chatId);
  const live = targetChatId ? await readOpenPagePersona(targetChatId) : { resolved: false, personaId: null };
  if (personaSelection.active) {
    const overrideChatId = personaSelection.chatId == null ? null : String(personaSelection.chatId);
    const appliesToChat = overrideChatId !== null && targetChatId !== null && overrideChatId === targetChatId;
    if (appliesToChat && live?.resolved) {
      const livePersonaId = live.personaId ?? null;
      const knownApplied = personaSelection.applied
        && personaSelection.appliedChatId === targetChatId
        && personaSelection.appliedPersonaId === personaSelection.personaId;
      if (knownApplied && livePersonaId !== personaSelection.personaId) {
        personaSelection.personaId = livePersonaId;
        personaSelection.appliedPersonaId = livePersonaId;
        if (target?.chatId === targetChatId) target = { ...target, personaId: livePersonaId };
        log('info', `Using the JanitorAI page persona ${livePersonaId ?? 'profile'} for new chats.`);
      } else if (!knownApplied && livePersonaId !== personaSelection.personaId) {
        const outcome = await applyPersonaToOpenPages(personaSelection.personaId, targetChatId).catch(() => ({ applied: false }));
        if (outcome?.applied) {
          personaSelection.applied = true;
          personaSelection.appliedChatId = targetChatId;
          personaSelection.appliedPersonaId = personaSelection.personaId;
        }
      }
    }
    if (appliesToChat && target?.chatId === targetChatId && target.personaId !== personaSelection.personaId) {
      target = { ...target, personaId: personaSelection.personaId };
    }
    return { resolved: true, personaId: personaSelection.personaId, source: 'selection' };
  }
  if (live?.resolved) {
    const livePersonaId = live.personaId ?? null;
    if (target?.chatId === targetChatId && target.personaId !== livePersonaId) {
      target = { ...target, personaId: livePersonaId };
    }
    return { resolved: true, personaId: livePersonaId };
  }
  return { resolved: false, personaId: pageTarget?.personaId ?? null };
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

async function refreshEffectiveAccountSettings(force = false) {
  if (!auth?.accessToken) return null;
  const now = Date.now();
  if (!force && now - effectiveRefreshAt < EFFECTIVE_REFRESH_MS) return effectiveAccount;
  if (effectiveRefreshInFlight) return effectiveRefreshInFlight;
  effectiveRefreshAt = now;
  effectiveRefreshInFlight = (async () => {
    try {
      const apiSettings = await client.getApiSettings();
      let generation = generationFromApiSettings(apiSettings);
      if (!generation) {
        const raw = await client.getProfile();
        const profile = raw && typeof raw === 'object' && raw.id == null && raw.profile ? raw.profile : raw;
        generation = profile?.config?.generation_settings ?? null;
      }
      if (generation) updateAccountGeneration(generation, 'janitorai', { forceBroadcast: force });
    } catch (err) {
      const previousError = effectiveAccount.error;
      const message = err?.message || 'Could not read JanitorAI generation settings.';
      effectiveAccount = { ...effectiveAccount, error: message, checkedAt: Date.now() };
      if (previousError !== message) {
        log('debug', `Could not read JanitorAI generation settings: ${message}`);
        broadcastState();
      }
    } finally {
      effectiveRefreshInFlight = null;
    }
    return effectiveAccount;
  })();
  return effectiveRefreshInFlight;
}

async function syncGenerationSettingsToJanitor({ temperature, maxTokens, shortResponses } = {}) {
  const patch = {};
  if (typeof temperature === 'number' && Number.isFinite(temperature)) patch.temperature = temperature;
  if (typeof maxTokens === 'number' && Number.isInteger(maxTokens)) patch.max_new_token = maxTokens;
  if (typeof shortResponses === 'boolean') patch.enable_short_responses = shortResponses;
  if (Object.keys(patch).length === 0) return null;

  const currentSession = await getAuthSession();
  if (!currentSession?.accessToken) {
    throw new Error('Not signed in to JanitorAI. Sign in through the JanitorAI window, then try Sync now.');
  }

  let liveResult = null;
  for (const contents of liveJanitorContents()) {
    if (!contents.getURL().startsWith(ORIGIN)) continue;
    const result = await withTimeout(
      contents.executeJavaScript(liveUpdateGenerationScript(patch), false),
      8000,
      'The open JanitorAI page did not respond.',
    ).catch((err) => ({
      ok: false,
      reason: err.message,
    }));
    if (result?.ok) {
      liveResult = result;
      break;
    }
  }

  let effectiveGeneration = null;
  let via = 'api';
  if (liveResult) {
    via = 'open-page';
    effectiveGeneration = {
      temperature: liveResult.temperature,
      max_new_token: liveResult.maxNewTokens,
      context_length: liveResult.contextLength,
    };
    if (typeof liveResult.shortResponses === 'boolean') {
      effectiveGeneration.enable_short_responses = liveResult.shortResponses;
    }
    const liveMatchesPatch =
      Number.isFinite(effectiveGeneration.temperature) &&
      Number.isFinite(effectiveGeneration.max_new_token) &&
      (patch.enable_short_responses === undefined ||
        effectiveGeneration.enable_short_responses === patch.enable_short_responses);
    if (!liveMatchesPatch) {
      const apiSettings = await client.getApiSettings().catch(() => null);
      effectiveGeneration = generationFromApiSettings(apiSettings) ?? effectiveGeneration;
    }
  } else {
    const response = await client.updateApiSettings({ generation_settings: patch });
    effectiveGeneration = generationFromApiSettings(response);
    if (!effectiveGeneration) {
      const apiSettings = await client.getApiSettings().catch(() => null);
      effectiveGeneration = generationFromApiSettings(apiSettings);
    }
  }
  if (!effectiveGeneration) {
    throw new Error('JanitorAI accepted the settings change but did not return effective generation settings.');
  }
  effectiveRefreshAt = Date.now();
  updateAccountGeneration(effectiveGeneration, 'janitorai', { forceBroadcast: true });
  return {
    effective: {
      temperature: numberOrNull(effectiveGeneration.temperature),
      maxNewTokens: numberOrNull(effectiveGeneration.max_new_token),
      shortResponses:
        typeof effectiveGeneration.enable_short_responses === 'boolean'
          ? effectiveGeneration.enable_short_responses
          : effectiveAccount.shortResponses,
      contextLength: effectiveAccount.contextLength,
    },
    via,
  };
}

function findHelperContents() {
  const candidates = liveJanitorContents().filter((contents) => {
    try {
      const url = new URL(contents.getURL());
      return url.origin === ORIGIN && /^\/chats\/[^/]+\/?$/.test(url.pathname);
    } catch {
      return false;
    }
  });
  if (candidates.length === 0) return null;
  if (target?.chatId != null) {
    const matching = candidates.find((contents) => {
      try {
        const url = new URL(contents.getURL());
        return decodeURIComponent(url.pathname.split('/')[2] ?? '') === String(target.chatId);
      } catch {
        return false;
      }
    });
    if (matching) return matching;
  }
  return candidates[0];
}

function helperStartScript(label, draft) {
  return `(async () => {
    const label = ${JSON.stringify(label)};
    const draft = ${JSON.stringify(draft)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
    if (!textarea) return { ok: false, code: 'NO_COMPOSER', message: 'The open JanitorAI page has no chat composer. Open a character chat and try again.' };
    const originalValue = textarea.value;
    const setValue = (value) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, value);
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    };
    const restore = () => { try { setValue(originalValue); } catch {} };
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (text) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === text);
    if (findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is already generating in the open chat. Wait for it to finish, then try again.' };
    }
    setValue(draft);
    await sleep(320);
    const findMenu = () => [...document.querySelectorAll('[role="dialog"], [id^="popover-content"]')].find((el) => visible(el) && (el.getAttribute('aria-label') || '').toLowerCase().startsWith('commands'));
    const findCommands = () => document.querySelector('[data-chat-composer] button[aria-label$="Commands"]') || [...document.querySelectorAll('button')].find((b) => /commands$/i.test(b.getAttribute('aria-label') || ''));
    const closeMenu = () => {
      if (!findMenu()) return;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    };
    const target = label.toLowerCase();
    const findItem = () => {
      const menu = findMenu();
      if (!menu) return null;
      const hasLabel = (button) => [...button.querySelectorAll('span')].some((span) => span.childElementCount === 0 && span.textContent.trim().toLowerCase() === target);
      const buttons = [...menu.querySelectorAll('button')];
      return buttons.find(hasLabel) || buttons.find((b) => (b.innerText || '').trim().split('\\n')[0].trim().toLowerCase() === target);
    };
    let menu = findMenu();
    if (!menu) {
      const commands = findCommands();
      if (!commands) { restore(); return { ok: false, code: 'NO_COMMANDS', message: 'Could not find the Commands button on the open JanitorAI page.' }; }
      if (commands.disabled) { restore(); return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' }; }
      commands.click();
      for (let i = 0; i < 25 && !menu; i += 1) { await sleep(80); menu = findMenu(); }
    }
    if (!menu) { restore(); return { ok: false, code: 'NO_MENU', message: 'The JanitorAI Commands menu did not open. Try again once the chat is ready.' }; }
    let item = null;
    for (let attempt = 0; attempt < 4 && !item; attempt += 1) {
      for (let i = 0; i < 15 && !item; i += 1) { item = findItem(); if (!item) await sleep(80); }
      if (item) break;
      closeMenu();
      await sleep(300);
      const commands = findCommands();
      if (!commands || commands.disabled) break;
      commands.click();
      for (let i = 0; i < 20 && !findMenu(); i += 1) await sleep(80);
    }
    if (!item) { restore(); closeMenu(); return { ok: false, code: 'NO_ACTION', message: 'The open JanitorAI Commands menu does not offer "' + label + '".' }; }
    if (item.disabled) { restore(); return { ok: false, code: 'BUSY', message: 'JanitorAI is busy or this helper is unavailable in the open chat.' }; }
    item.click();
    return { ok: true, originalValue };
  })()`;
}

const HELPER_STATUS_SCRIPT = `(() => {
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const buttons = [...document.querySelectorAll('button')].filter(visible);
  const keep = buttons.some((b) => (b.innerText || '').trim() === 'Keep');
  const stop = buttons.some((b) => (b.innerText || '').trim() === 'Stop');
  const alerts = [...document.querySelectorAll('[role="alert"], [class*="toast"]')]
    .filter(visible)
    .map((el) => (el.innerText || '').trim())
    .filter(Boolean)
    .slice(0, 2);
  const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
  return { ok: true, keep, stop, valueLength: textarea ? textarea.value.length : -1, alerts };
})()`;

const HELPER_KEEP_SCRIPT = `(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const visible = (el) => !!el && el.getClientRects().length > 0;
  const findKeep = () => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === 'Keep');
  let keep = findKeep();
  if (!keep) return { ok: false, code: 'NO_KEEP', message: 'The Keep button disappeared before the result could be saved.' };
  keep.click();
  for (let i = 0; i < 12 && findKeep(); i += 1) await sleep(120);
  if (findKeep()) {
    keep = findKeep();
    keep.click();
    for (let i = 0; i < 12 && findKeep(); i += 1) await sleep(120);
  }
  const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
  let userStore = null;
  let chatStore = null;
  ${findReactStoreScript()}
  const stores = findStores();
  userStore = stores.userStore;
  chatStore = stores.chatStore;
  const generation = userStore?.config?.generation_settings ?? null;
  const profile = userStore?.profile ?? null;
  const entitlements = Array.isArray(profile?.entitlements) ? profile.entitlements : [];
  const subscription = profile?.subscription ?? {};
  const hasPlus =
    entitlements.includes('premium_chat') ||
    subscription?.active === true ||
    subscription?.in_grace_period === true;
  const contextLimit = hasPlus ? ${PLUS_CONTEXT_LIMIT} : ${FREE_CONTEXT_LIMIT};
  const chatInfo = chatStore?.chatInfo?.chat ?? null;
  return {
    ok: true,
    text: textarea ? textarea.value : '',
    keepVisible: Boolean(findKeep()),
    chatId: chatInfo?.id != null ? String(chatInfo.id) : null,
    personaName: chatStore?.activePersona?.name ?? null,
    generation: generation ? {
      temperature: typeof generation.temperature === 'number' ? generation.temperature : null,
      maxNewTokens: typeof generation.max_new_token === 'number' ? generation.max_new_token : null,
      shortResponses: generation.enable_short_responses === true,
      contextLength: contextLimit,
    } : null,
  };
})()`;

function helperCancelScript(originalValue) {
  return `(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (text) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === text);
    const stop = findButton('Stop');
    if (stop) { try { stop.click(); } catch {} await sleep(350); }
    const discard = findButton('Discard');
    if (discard) { try { discard.click(); } catch {} await sleep(200); }
    const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
    if (textarea) {
      const originalValue = ${JSON.stringify(originalValue)};
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, originalValue);
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: originalValue }));
    }
    return { ok: true };
  })()`;
}

function pageChatStartScript(prompt) {
  return `(async () => {
    const prompt = ${JSON.stringify(prompt)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (text) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === text);
    const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
    const composer = textarea?.closest('[data-chat-composer]') || document.querySelector('[data-chat-composer]');
    if (!textarea || !composer) {
      return { ok: false, code: 'NO_COMPOSER', message: 'The open JanitorAI page has no chat composer. Open a character chat and try again.' };
    }
    ${findReactStoreScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    const findSend = () => {
      const buttons = [...composer.querySelectorAll('button')].filter(visible);
      return buttons.find((b) => String(b.className || '').includes('sendButton'))
        || buttons.find((b) => /^send$/i.test((b.getAttribute('aria-label') || '').trim()));
    };
    let sendButton = findSend();
    if (!sendButton) {
      return { ok: false, code: 'NO_SEND', message: 'Could not find the Send button on the open JanitorAI page.' };
    }
    const originalValue = textarea.value;
    const setValue = (value) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, value);
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    };
    setValue(prompt);
    for (let i = 0; i < 60; i += 1) {
      sendButton = findSend();
      const inputReady = !chatStore.inputStore || chatStore.inputStore.isEmpty === false;
      if (sendButton && !sendButton.disabled && inputReady) break;
      if (i === 0) textarea.focus();
      await sleep(50);
    }
    sendButton = findSend();
    const inputReady = !chatStore.inputStore || chatStore.inputStore.isEmpty === false;
    if (!sendButton || sendButton.disabled || !inputReady) {
      try { setValue(originalValue); } catch {}
      return { ok: false, code: 'SEND_DISABLED', message: 'JanitorAI did not accept the prompt in the chat composer. Wait for the chat to finish loading, then try again.' };
    }
    const messages = chatStore.messagesStore?.messages;
    const baselineCount = Array.isArray(messages) ? messages.length : 0;
    const chatId = chatStore.chatInfo?.chat?.id;
    sendButton.click();
    return { ok: true, action: 'send', mode: 'new', originalValue, baselineCount, chatId: chatId == null ? null : String(chatId) };
  })()`;
}

function pageChatRegenerateScript() {
  return `(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (text) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === text);
    const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
    const composer = textarea?.closest('[data-chat-composer]') || document.querySelector('[data-chat-composer]');
    if (!textarea || !composer) {
      return { ok: false, code: 'NO_COMPOSER', message: 'The open JanitorAI page has no chat composer. Open a character chat and try again.' };
    }
    ${findReactStoreScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    const footerButtons = () =>
      [...document.querySelectorAll('button[class*="footerActionButton"]')].filter((b) => visible(b) && !b.disabled);
    const messagesStore = chatStore.messagesStore;
    const currentMessages = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
    const lastEntry = currentMessages.at(-1);
    const lastGroupIsBot = Array.isArray(lastEntry)
      ? lastEntry.some((message) => message && message.is_bot)
      : Boolean(lastEntry && lastEntry.is_bot);
    const findRegenerate = () => {
      const labelled = footerButtons().find((b) =>
        /regenerat|re-generat/i.test(((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim()),
      );
      if (labelled) return labelled;
      if (lastGroupIsBot) return null;
      const actionGroups = [...document.querySelectorAll('[class*="messageFooterActions"]')]
        .map((group) => [...group.querySelectorAll('button[class*="footerActionButton"]')].filter((b) => visible(b) && !b.disabled))
        .filter((buttons) => buttons.length >= 1);
      const actionGroup = actionGroups.at(-1) || null;
      return actionGroup ? actionGroup[0] : null;
    };
    const findNextAlternative = () =>
      [...document.querySelectorAll('button[class*="botChoiceButton"]')].find((b) => {
        const className = String(b.className || '');
        return visible(b) && !b.disabled && /(^|[_\\s-])right([_\\s-]|$)/.test(className);
      }) || null;
    const getLastGroup = () => {
      const current = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
      const last = current.at(-1);
      return Array.isArray(last) ? last : last ? [last] : [];
    };
    let button = findRegenerate();
    let mode = 'new';
    if (!button) {
      mode = 'alternative';
      for (let i = 0; i < 50; i += 1) {
        const group = getLastGroup();
        const rawIndex = messagesStore?.lastMessageIndex;
        const index = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
        if (index >= group.length - 1) break;
        const next = findNextAlternative();
        if (!next) break;
        next.click();
        await sleep(80);
      }
      button = findNextAlternative();
    }
    if (!button) {
      return { ok: false, code: 'NO_REGENERATE', message: 'Could not find the Regenerate or Next reply button on the open JanitorAI page. Wait for the chat to finish loading, then try again.' };
    }
    const messages = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
    const lastGroup = messages.at(-1);
    const baselineLastCount = Array.isArray(lastGroup) ? lastGroup.length : lastGroup ? 1 : 0;
    const baselineCount = messages.length;
    const chatId = chatStore.chatInfo?.chat?.id;
    button.click();
    return {
      ok: true,
      action: 'regenerate',
      mode,
      baselineCount,
      baselineLastCount,
      chatId: chatId == null ? null : String(chatId),
    };
  })()`;
}

function pageChatContinueScript() {
  return `(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (text) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === text);
    const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
    const composer = textarea?.closest('[data-chat-composer]') || document.querySelector('[data-chat-composer]');
    if (!textarea || !composer) {
      return { ok: false, code: 'NO_COMPOSER', message: 'The open JanitorAI page has no chat composer. Open a character chat and try again.' };
    }
    ${findReactStoreScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    const messagesStore = chatStore?.messagesStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || messagesStore?.isMessageProcessing || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    const messages = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
    const lastEntry = messages.at(-1);
    const group = Array.isArray(lastEntry) ? lastEntry : lastEntry ? [lastEntry] : [];
    const rawIndex = messagesStore?.lastMessageIndex;
    const activeIndex = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < group.length ? rawIndex : 0;
    let lastBot = group[activeIndex];
    if (!lastBot || !lastBot.is_bot) {
      lastBot = group.find((message) => message && message.is_bot && message.is_main !== false)
        || group.find((message) => message && message.is_bot)
        || null;
    }
    if (!lastBot || typeof lastBot.message !== 'string') {
      return { ok: false, code: 'NO_CONTINUE', message: 'There is no JanitorAI reply in the latest message to continue.' };
    }
    const wrappers = [...document.querySelectorAll('[class*="messageDisplayWrapper"]')].filter(visible);
    const wrapper = wrappers.at(-1) || null;
    const actionAreas = wrapper ? [...wrapper.querySelectorAll('[class*="messageFooterActions"]')] : [];
    const actionButtons = actionAreas.flatMap((area) =>
      [...area.querySelectorAll('button[class*="controlPanelButton"]')].filter((b) => visible(b) && !b.disabled),
    );
    const buttonLabel = (b) => String((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '')).trim();
    const continueButton = actionButtons.find((b) => /continue/i.test(buttonLabel(b)))
      || actionButtons.find((b) => !/delete/i.test(buttonLabel(b)))
      || null;
    let method = 'button';
    if (!continueButton) {
      method = 'store';
      if (typeof messagesStore?.canBeContinued === 'function' && !messagesStore.canBeContinued(lastBot)) {
        return { ok: false, code: 'NO_CONTINUE', message: 'JanitorAI cannot continue this reply. Wait for the latest reply to finish, then try again.' };
      }
      if (typeof messagesStore?.continueMessage !== 'function') {
        return { ok: false, code: 'NO_CONTINUE', message: 'Could not find the Continue button on the latest JanitorAI reply. Wait for the chat to finish loading, then try again.' };
      }
    }
    const chatId = chatStore.chatInfo?.chat?.id;
    const baseline = {
      ok: true,
      action: 'continue',
      mode: 'continue',
      method,
      baselineCount: messages.length,
      baselineLastCount: group.length,
      baselineMessageId: lastBot.id ?? null,
      baselineText: lastBot.message,
      chatId: chatId == null ? null : String(chatId),
    };
    if (continueButton) {
      continueButton.click();
    } else {
      Promise.resolve(messagesStore.continueMessage(lastBot, false)).catch(() => {});
    }
    return baseline;
  })()`;
}

function pageChatStatusScript(baseline) {
  const info = typeof baseline === 'number' ? { baselineCount: baseline } : baseline ?? {};
  const count = Number.isInteger(info.baselineCount) && info.baselineCount >= 0 ? info.baselineCount : 0;
  const mode = info.mode === 'alternative' ? 'alternative' : info.mode === 'continue' ? 'continue' : 'new';
  const lastCount = Number.isInteger(info.baselineLastCount) && info.baselineLastCount >= 0 ? info.baselineLastCount : 0;
  const continueMessageId = info.baselineMessageId ?? null;
  return `(() => {
    try {
      const visible = (el) => !!el && el.getClientRects().length > 0;
      ${findReactStoreScript()}
      const { userStore, chatStore } = findStores();
      if (!chatStore) return { ok: false, code: 'NO_CHAT_STORE', message: 'Could not read the open JanitorAI chat.' };
      const messagesStore = chatStore.messagesStore;
      const messages = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
      const input = chatStore.inputStore;
      const generationStore = chatStore.generationStore;
      const domStop = [...document.querySelectorAll('button')].some(
        (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
      );
      const busy = Boolean(generationStore?.isGenerationProcessing || generationStore?.isBusy || input?.showStopButton || domStop);
      let newMessage = null;
      for (const entry of messages.slice(${count})) {
        const candidates = Array.isArray(entry) ? entry : [entry];
        for (const message of candidates) {
          if (!message || !message.is_bot) continue;
          if (typeof message.message !== 'string' || !message.message) continue;
          const isMain = message.is_main !== false;
          const currentMain = Boolean(newMessage) && newMessage.is_main !== false;
          if (!newMessage || isMain === currentMain || isMain) newMessage = message;
        }
      }
      let alternativeMessage = null;
      const lastGroup = messages.at(-1);
      const lastGroupLength = Array.isArray(lastGroup) ? lastGroup.length : lastGroup ? 1 : 0;
      const rawLastIndex = messagesStore?.lastMessageIndex;
      const currentLastIndex = Number.isInteger(rawLastIndex) && rawLastIndex >= 0 ? rawLastIndex : 0;
      if (${JSON.stringify(mode)} === 'alternative' && lastGroup && lastGroupLength > ${lastCount}) {
        const entry = Array.isArray(lastGroup) ? lastGroup[Math.min(currentLastIndex, lastGroup.length - 1)] : lastGroup;
        if (entry && entry.is_bot && typeof entry.message === 'string' && entry.message) alternativeMessage = entry;
      }
      let continueMessage = null;
      if (${JSON.stringify(mode)} === 'continue') {
        const wantedId = ${JSON.stringify(continueMessageId)};
        const allMessages = [];
        for (const entry of messages) {
          const list = Array.isArray(entry) ? entry : [entry];
          for (const message of list) {
            if (message) allMessages.push(message);
          }
        }
        if (wantedId != null) continueMessage = allMessages.find((message) => message.id === wantedId) || null;
        if (!continueMessage) {
          const last = messages.at(-1);
          const list = Array.isArray(last) ? last : last ? [last] : [];
          const rawIdx = messagesStore?.lastMessageIndex;
          const idx = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < list.length ? rawIdx : 0;
          continueMessage = (list[idx] && list[idx].is_bot ? list[idx] : list.find((message) => message && message.is_bot)) || null;
        }
        if (continueMessage && typeof continueMessage.message !== 'string') continueMessage = null;
      }
      const replyMessage = ${JSON.stringify(mode)} === 'continue' ? continueMessage : ${JSON.stringify(mode)} === 'alternative' ? alternativeMessage : newMessage;
      const alerts = [...document.querySelectorAll('[role="alert"], [class*="toast"]')]
        .filter(visible)
        .map((el) => (el.innerText || '').trim())
        .filter(Boolean)
        .slice(0, 2);
      const generation = userStore?.config?.generation_settings ?? null;
      const profile = userStore?.profile ?? null;
      const entitlements = Array.isArray(profile?.entitlements) ? profile.entitlements : [];
      const subscription = profile?.subscription ?? {};
      const status = typeof subscription?.status === 'string' ? subscription.status.toLowerCase() : '';
      const hasPlus =
        entitlements.includes('premium_chat') ||
        subscription?.active === true ||
        subscription?.in_grace_period === true ||
        ['active', 'grace', 'grace_period', 'trialing'].includes(status);
      const contextLimit = hasPlus ? ${PLUS_CONTEXT_LIMIT} : ${FREE_CONTEXT_LIMIT};
      const characterButton = document.querySelector('[data-chat-header] button[aria-label="Show character description"]');
      return {
        ok: true,
        chatId: chatStore.chatInfo?.chat?.id == null ? null : String(chatStore.chatInfo.chat.id),
        characterId: chatStore.chatInfo?.chat?.character_id ?? null,
        characterName: chatStore.chatInfo?.character?.name || (characterButton?.innerText || '').trim() || null,
        personaId: chatStore.activePersona?.id ?? chatStore.chatInfo?.chat?.persona_id ?? null,
        personaName: chatStore.activePersona?.name ?? null,
        busy,
        newMessage: newMessage ? { id: newMessage.id ?? null, isMain: newMessage.is_main !== false, message: newMessage.message } : null,
        alternativeMessage: alternativeMessage ? { id: alternativeMessage.id ?? null, isMain: alternativeMessage.is_main !== false, message: alternativeMessage.message } : null,
        replyMessage: replyMessage ? { id: replyMessage.id ?? null, isMain: replyMessage.is_main !== false, message: replyMessage.message } : null,
        alerts,
        replyCutOff: generationStore?.lastReplyCutOff?.reason ?? null,
        generation: generation ? {
          temperature: typeof generation.temperature === 'number' ? generation.temperature : null,
          maxNewTokens: typeof generation.max_new_token === 'number' ? generation.max_new_token : null,
          shortResponses: generation.enable_short_responses === true,
          contextLength: contextLimit,
        } : null,
      };
    } catch (error) {
      return { ok: false, code: 'PAGE_CHAT_STATUS_FAILED', message: String(error?.message || error) };
    }
  })()`;
}

function pageChatCancelScript() {
  return `(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findStop = () => [...document.querySelectorAll('button')].find(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    const stop = findStop();
    if (stop) {
      try { stop.click(); } catch {}
      await sleep(250);
    }
    return { ok: true };
  })()`;
}

function pageEditScript(text, { originalText = null, swipeId = null } = {}) {
  const editedText = JSON.stringify(text);
  const preferred = JSON.stringify({
    originalText: typeof originalText === 'string' ? originalText : null,
    swipeId: Number.isInteger(swipeId) ? swipeId : null,
  });
  return `(async () => {
    const text = ${editedText};
    const preferred = ${preferred};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (label) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === label);
    const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
    const composer = textarea?.closest('[data-chat-composer]') || document.querySelector('[data-chat-composer]');
    if (!textarea || !composer) {
      return { ok: false, code: 'NO_COMPOSER', message: 'The open JanitorAI page has no chat composer. Open a character chat and try again.' };
    }
    ${findReactStoreScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    const messagesStore = chatStore?.messagesStore ?? null;
    const editorStore = chatStore?.messageEditorStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || messagesStore?.isMessageProcessing || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    if (editorStore?.isOpen) {
      return { ok: false, code: 'EDITOR_OPEN', message: 'Close the open JanitorAI message editor before using Live Edit.' };
    }
    const messages = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
    const lastEntry = messages.at(-1);
    const group = Array.isArray(lastEntry) ? lastEntry : lastEntry ? [lastEntry] : [];
    const rawIndex = messagesStore?.lastMessageIndex;
    const activeIndex = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < group.length ? rawIndex : 0;
    const normalizeText = (value) => String(value ?? '')
      .normalize('NFKC')
      .replace(/\\r\\n?/g, '\\n')
      .replace(/[\\u200B-\\u200D\\uFEFF]/g, '')
      .replace(/\\s+/g, ' ')
      .trim();
    const preferredOriginal = typeof preferred.originalText === 'string' && preferred.originalText.length > 0
      ? preferred.originalText
      : null;
    let targetIndex = -1;
    if (preferredOriginal !== null) {
      const activeMessage = group[activeIndex];
      const activeText = activeMessage?.is_bot && typeof activeMessage.message === 'string' ? activeMessage.message : null;
      if (activeText === preferredOriginal) {
        targetIndex = activeIndex;
      } else {
        targetIndex = group.findIndex(
          (message) => message && message.is_bot && typeof message.message === 'string' && message.message === preferredOriginal,
        );
      }
      if (targetIndex < 0) {
        const wanted = normalizeText(preferredOriginal);
        if (activeText !== null && normalizeText(activeText) === wanted) {
          targetIndex = activeIndex;
        } else {
          targetIndex = group.findIndex(
            (message) => message && message.is_bot && typeof message.message === 'string' && normalizeText(message.message) === wanted,
          );
        }
      }
      if (targetIndex < 0) {
        return { ok: false, code: 'SWIPE_NOT_FOUND', message: 'Could not find the JanitorAI reply alternative that matches this SillyTavern swipe. Sync the swipes or edit a swipe that exists in JanitorAI.' };
      }
    } else if (
      Number.isInteger(preferred.swipeId) &&
      preferred.swipeId >= 0 &&
      preferred.swipeId < group.length &&
      group[preferred.swipeId]?.is_bot
    ) {
      targetIndex = preferred.swipeId;
    } else {
      const activeTarget = group[activeIndex];
      if (activeTarget && activeTarget.is_bot) {
        targetIndex = group.indexOf(activeTarget);
      }
      if (targetIndex < 0) {
        targetIndex = group.findIndex((message) => message && message.is_bot && message.is_main !== false);
      }
      if (targetIndex < 0) {
        targetIndex = group.findIndex((message) => message && message.is_bot);
      }
    }
    let target = targetIndex >= 0 ? group[targetIndex] : null;
    if (!target || typeof target.message !== 'string') {
      return { ok: false, code: 'NO_MESSAGE', message: 'There is no JanitorAI reply in the latest message to edit.' };
    }
    if (targetIndex !== activeIndex) {
      const classesOf = (button) => [button, button?.parentElement, button?.parentElement?.parentElement]
        .map((el) => String(el?.className || ''));
      const hasToken = (button, token) => {
        const pattern = token === 'left' ? /(^|[_\\s-])left([_\\s-]|$)/ : /(^|[_\\s-])right([_\\s-]|$)/;
        return classesOf(button).some((name) => pattern.test(name));
      };
      const arrowLabel = (button) => String((button?.getAttribute('aria-label') || '') + ' ' + (button?.getAttribute('title') || '')).trim();
      const pickArrow = (buttons, direction) => direction === 'left'
        ? buttons.find((candidate) => hasToken(candidate, 'left') || (!hasToken(candidate, 'right') && /prev/i.test(arrowLabel(candidate))))
          || buttons.find((candidate) => /prev/i.test(arrowLabel(candidate)))
          || buttons.find((candidate) => !hasToken(candidate, 'right'))
        : buttons.find((candidate) => hasToken(candidate, 'right'))
          || buttons.find((candidate) => /next/i.test(arrowLabel(candidate)));
      const isDisabledArrow = (button) => !button || button.disabled || button.getAttribute('aria-disabled') === 'true';
      const readArrows = () => {
        const wrappersNow = [...document.querySelectorAll('[class*="messageDisplayWrapper"]')].filter(visible);
        const lastWrapper = wrappersNow.at(-1) || null;
        const wrapperContainers = lastWrapper
          ? [...lastWrapper.querySelectorAll('[class*="botChoicesContainer"]')].filter(visible)
          : [];
        const container = wrapperContainers.at(-1)
          || [...document.querySelectorAll('[class*="botChoicesContainer"]')].filter(visible).at(-1)
          || null;
        return container ? [...container.querySelectorAll('button[class*="botChoiceButton"]')].filter(visible) : [];
      };
      const readIndex = (fallback) => {
        const raw = messagesStore?.lastMessageIndex;
        return Number.isInteger(raw) && raw >= 0 && raw < group.length ? raw : fallback;
      };
      let current = activeIndex;
      for (let step = 0; step < group.length * 3 + 4; step += 1) {
        current = readIndex(current);
        if (current === targetIndex) break;
        const direction = targetIndex > current ? 'right' : 'left';
        const arrow = pickArrow(readArrows(), direction);
        if (isDisabledArrow(arrow)) break;
        arrow.click();
        for (let wait = 0; wait < 40; wait += 1) {
          await sleep(50);
          const next = readIndex(current);
          if (next !== current) {
            current = next;
            break;
          }
        }
      }
      if (current !== targetIndex) {
        return { ok: false, code: 'SWIPE_NAVIGATION_FAILED', message: 'JanitorAI did not switch to the reply alternative being edited. Wait for the chat to load, then try again.' };
      }
      await sleep(100);
      target = group[targetIndex] || target;
    }
    if (typeof messagesStore?.canEditMessage === 'function' && !messagesStore.canEditMessage(target)) {
      return { ok: false, code: 'NOT_EDITABLE', message: 'JanitorAI cannot edit the latest reply in this chat right now.' };
    }
    const chatId = chatStore.chatInfo?.chat?.id;
    const chatIdString = chatId == null ? null : String(chatId);
    const previousText = target.message;
    const wrappers = [...document.querySelectorAll('[class*="messageDisplayWrapper"]')].filter(visible);
    const lastWrapper = wrappers.at(-1) || null;
    // JanitorAI renders reply alternatives side by side inside one botChoicesSlider.
    const slider = lastWrapper?.closest('[class*="botChoicesSlider"]') || null;
    const sliderItems = slider
      ? [...slider.children].filter((el) => el.matches?.('[class*="messageDisplayWrapper"]'))
      : [];
    const wrapper = targetIndex >= 0 && targetIndex < sliderItems.length
      ? sliderItems[targetIndex]
      : lastWrapper;
    const controls = wrapper?.querySelector('[class*="messageControls"]') || null;
    const controlButtons = controls
      ? [...controls.querySelectorAll('button[class*="controlPanelButton"]')].filter((b) => visible(b) && !b.disabled)
      : [];
    const buttonLabel = (b) => String((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '')).trim();
    const editButton = controlButtons.find((b) => /edit/i.test(buttonLabel(b)))
      || controlButtons.find((b) => !/delete/i.test(buttonLabel(b)))
      || null;
    let method = 'store';
    if (editButton) {
      method = 'button';
      editButton.click();
    } else {
      if (!editorStore || typeof editorStore.open !== 'function') {
        return { ok: false, code: 'NO_EDIT_BUTTON', message: 'Could not find the Edit button on the latest JanitorAI reply. Wait for the chat to finish loading, then try again.' };
      }
      const opened = editorStore.open(target, target.message, 0, null);
      if (opened === false) {
        return { ok: false, code: 'NO_EDITOR', message: 'JanitorAI did not open the message editor. Wait for the chat to finish loading, then try again.' };
      }
    }
    const findEditorTextarea = () => {
      const fields = [...document.querySelectorAll('[class*="editor"] textarea, textarea[class*="_input_"]')]
        .filter((el) => visible(el) && !el.closest('[data-chat-composer]'));
      return fields[0] || null;
    };
    let editorTextarea = null;
    let storeReady = false;
    for (let i = 0; i < 60; i += 1) {
      editorTextarea = findEditorTextarea();
      storeReady = !editorStore || (editorStore.isOpen && editorStore.messageId != null && String(editorStore.messageId) === String(target.id));
      if (editorTextarea && storeReady) break;
      await sleep(50);
    }
    if (!editorTextarea || !storeReady) {
      return { ok: false, code: 'NO_EDITOR', message: 'JanitorAI did not open the message editor. Wait for the chat to finish loading, then try again.' };
    }
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (typeof valueSetter !== 'function') {
      return { ok: false, code: 'NO_EDITOR', message: 'Could not update the JanitorAI editor text.' };
    }
    editorTextarea.focus();
    valueSetter.call(editorTextarea, text);
    try {
      editorTextarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    } catch {
      editorTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const findSaveButton = () => {
      const buttons = [...document.querySelectorAll('button')].filter((b) => visible(b) && !b.disabled);
      const headerSave = buttons.find((b) => String(b.className || '').includes('headerSave'));
      if (headerSave) return headerSave;
      const bottomSave = buttons.find((b) => {
        const name = String(b.className || '');
        if (name.includes('headerSave')) return false;
        return Boolean(b.closest('[class*="buttons"]')) && /save/i.test(name);
      });
      if (bottomSave) return bottomSave;
      return buttons.find((b) => /save/i.test(buttonLabel(b)) && !/cancel/i.test(buttonLabel(b))) || null;
    };
    let saveButton = null;
    for (let i = 0; i < 60; i += 1) {
      saveButton = findSaveButton();
      if (saveButton) break;
      await sleep(50);
    }
    if (!saveButton) {
      return { ok: false, code: 'NO_SAVE_BUTTON', message: 'JanitorAI did not enable the Save button in the message editor. Check the edited text and try again.' };
    }
    saveButton.click();
    const deadline = Date.now() + 20000;
    let saved = false;
    while (Date.now() < deadline) {
      await sleep(100);
      const openStore = Boolean(editorStore && editorStore.isOpen && editorStore.messageId != null && String(editorStore.messageId) === String(target.id));
      const openDom = Boolean(findEditorTextarea());
      if (editorStore) {
        if (!openStore && !editorStore.isSaving) {
          saved = true;
          break;
        }
      } else if (!openDom) {
        saved = true;
        break;
      }
    }
    if (!saved) {
      return { ok: false, code: 'EDIT_SAVE_FAILED', message: 'JanitorAI did not finish saving the edited message. Check the JanitorAI window and try again.' };
    }
    let currentTarget = target;
    if (typeof messagesStore?.findMessageById === 'function' && target.id != null) {
      currentTarget = messagesStore.findMessageById(target.id) || target;
    }
    const finalText = typeof currentTarget.message === 'string' ? currentTarget.message : previousText;
    return {
      ok: true,
      chatId: chatIdString,
      messageId: target.id ?? null,
      alternativeIndex: targetIndex,
      method,
      changed: finalText !== previousText,
      text: finalText,
      previousText,
    };
  })()`;
}

function pageMessageTargetHelpersScript() {
  return `
    const normalizeTargetText = (value) => String(value ?? '')
      .normalize('NFKC')
      .replace(/\\r\\n?/g, '\\n')
      .replace(/[\\u200B-\\u200D\\uFEFF]/g, '')
      .replace(/\\s+/g, ' ')
      .trim();
    const collectFlatMessages = (store) => {
      const list = [];
      const entries = Array.isArray(store?.messages) ? store.messages : [];
      for (const entry of entries) {
        if (Array.isArray(entry)) {
          for (let index = 0; index < entry.length; index += 1) {
            const message = entry[index];
            if (message && typeof message === 'object') list.push({ message, group: entry, groupIndex: index });
          }
        } else if (entry && typeof entry === 'object') {
          list.push({ message: entry, group: [entry], groupIndex: 0 });
        }
      }
      return list;
    };
    const targetRoleMatches = (message, role) => {
      if (role === 'user') return message?.is_bot === false;
      if (role === 'assistant') return message?.is_bot === true;
      return true;
    };
    const resolveMessageTarget = (flat, target) => {
      const messageId = target.messageId != null && String(target.messageId).trim() ? String(target.messageId).trim() : null;
      const role = target.role === 'user' || target.role === 'assistant' ? target.role : null;
      const originalText = typeof target.originalText === 'string' && target.originalText.length > 0 ? target.originalText : null;
      if (messageId) {
        const found = flat.find((entry) => entry.message?.id != null && String(entry.message.id) === messageId);
        if (!found) return { ok: false, code: 'MESSAGE_NOT_FOUND', message: 'That synced message no longer exists in the open JanitorAI chat. Sync the chat again.' };
        if (!targetRoleMatches(found.message, role)) return { ok: false, code: 'MESSAGE_MISMATCH', message: 'The synced JanitorAI message role no longer matches this SillyTavern message. Sync the chat again.' };
        if (originalText !== null) {
          const currentText = typeof found.message.message === 'string' ? found.message.message : '';
          if (normalizeTargetText(currentText) !== normalizeTargetText(originalText)) {
            return { ok: false, code: 'MESSAGE_MISMATCH', message: 'The synced JanitorAI message no longer matches this SillyTavern message. Sync the chat again.' };
          }
        }
        return { ok: true, ...found, role };
      }
      if (originalText !== null) {
        const wanted = normalizeTargetText(originalText);
        const matches = flat.filter((entry) => targetRoleMatches(entry.message, role)
          && typeof entry.message.message === 'string'
          && normalizeTargetText(entry.message.message) === wanted);
        if (matches.length === 0) return { ok: false, code: 'MESSAGE_NOT_FOUND', message: 'Could not find the synced message in the open JanitorAI chat. Sync the chat again.' };
        return { ok: true, ...matches[matches.length - 1], role };
      }
      return { ok: false, code: 'INVALID_MESSAGE_TARGET', message: 'A synced JanitorAI message id or text is required.' };
    };
    const findMessageDisplayWrapper = (messageId) => {
      if (messageId === null || messageId === undefined) return null;
      const wanted = String(messageId);
      const wrappers = [...document.querySelectorAll('[class*="messageDisplayWrapper"]')];
      for (const wrapper of wrappers) {
        const key = Object.keys(wrapper).find((name) => name.startsWith('__reactFiber$'));
        let fiber = key ? wrapper[key] : null;
        for (let depth = 0; fiber && depth < 10; depth += 1, fiber = fiber.return) {
          const message = fiber.memoizedProps?.message;
          if (message && message.id != null && String(message.id) === wanted) return wrapper;
        }
      }
      return null;
    };
    const messageButtonLabel = (button) => String((button?.getAttribute('aria-label') || '') + ' ' + (button?.getAttribute('title') || '')).trim();
    const nextAnimationFrame = () => new Promise((resolve) => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
      else setTimeout(resolve, 16);
    });
    const waitForMessageDisplayWrapper = async (messageId, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      let wrapper = findMessageDisplayWrapper(messageId);
      while (!wrapper && Date.now() < deadline) {
        await sleep(80);
        wrapper = findMessageDisplayWrapper(messageId);
      }
      return wrapper;
    };
    const getMessageScrollContainer = (wrapper) => {
      let node = wrapper?.parentElement ?? null;
      while (node && node !== document.body && node !== document.documentElement) {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
        const overflowY = String(style?.overflowY || '');
        if (/(auto|scroll|overlay)/.test(overflowY) && node.scrollHeight > node.clientHeight + 1) return node;
        node = node.parentElement;
      }
      return null;
    };
    const bringMessageIntoView = async (wrapper, targetMessageId = null) => {
      if (!wrapper) return false;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = (targetMessageId !== null && targetMessageId !== undefined)
          ? (findMessageDisplayWrapper(targetMessageId) || wrapper)
          : wrapper;
        let rect = current.getBoundingClientRect();
        let container = getMessageScrollContainer(current);
        const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
        if (container) {
          const containerRect = container.getBoundingClientRect();
          const outsideContainer = rect.top < containerRect.top || rect.bottom > containerRect.bottom;
          if (outsideContainer) {
            const delta = (rect.top - containerRect.top) - (containerRect.height - rect.height) / 2;
            try {
              container.scrollTop = Math.max(0, container.scrollTop + delta);
            } catch {}
          }
        }
        try {
          current.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        } catch {
          try { current.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch {}
        }
        await nextAnimationFrame();
        await nextAnimationFrame();
        await sleep(120);
        const after = (targetMessageId !== null && targetMessageId !== undefined)
          ? (findMessageDisplayWrapper(targetMessageId) || current)
          : current;
        rect = after.getBoundingClientRect();
        container = getMessageScrollContainer(after);
        const height = window.innerHeight || document.documentElement?.clientHeight || 0;
        const visibleInViewport = rect.height > 0 && rect.bottom > 0 && rect.top < height;
        if (!container) {
          if (visibleInViewport) return true;
        } else {
          const containerRect = container.getBoundingClientRect();
          const visibleInContainer = rect.bottom > containerRect.top && rect.top < containerRect.bottom;
          if (visibleInViewport && visibleInContainer) return true;
        }
      }
      return true;
    };
    const hoverMessageElement = async (element) => {
      if (!element) return;
      const rect = element.getBoundingClientRect();
      const clientX = rect.left + Math.max(1, rect.width / 2);
      const clientY = rect.top + Math.max(1, Math.min(rect.height / 2, 24));
      const events = [
        ['pointerover', true],
        ['pointerenter', false],
        ['mouseover', true],
        ['mouseenter', false],
        ['mousemove', true],
      ];
      for (const [type, bubbles] of events) {
        try {
          if (type.startsWith('pointer') && typeof PointerEvent === 'function') {
            element.dispatchEvent(new PointerEvent(type, { bubbles, clientX, clientY, pointerType: 'mouse', view: window }));
          } else {
            element.dispatchEvent(new MouseEvent(type, { bubbles, clientX, clientY, view: window }));
          }
        } catch {}
      }
      await sleep(160);
    };
  `;
}

function pageTargetEditScript(text, { chatId = null, messageId = null, role = null, originalText = null } = {}) {
  const editedText = JSON.stringify(text);
  const preferred = JSON.stringify({
    chatId: chatId == null ? null : String(chatId),
    messageId: messageId == null ? null : String(messageId),
    role: role === 'user' || role === 'assistant' ? role : null,
    originalText: typeof originalText === 'string' ? originalText : null,
  });
  return `(async () => {
    const text = ${editedText};
    const preferred = ${preferred};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (label) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === label);
    const textarea = document.querySelector('[data-chat-composer] textarea') || document.querySelector('textarea');
    const composer = textarea?.closest('[data-chat-composer]') || document.querySelector('[data-chat-composer]');
    if (!textarea || !composer) {
      return { ok: false, code: 'NO_COMPOSER', message: 'The open JanitorAI page has no chat composer. Open a character chat and try again.' };
    }
    ${findReactStoreScript()}
    ${pageMessageTargetHelpersScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    const messagesStore = chatStore?.messagesStore ?? null;
    const editorStore = chatStore?.messageEditorStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const chatIdString = String(chatStore.chatInfo.chat.id);
    if (preferred.chatId && chatIdString !== String(preferred.chatId)) {
      return { ok: false, code: 'CHAT_MISMATCH', message: 'The JaniTavern window is showing JanitorAI chat ' + chatIdString + ', not the synced chat ' + preferred.chatId + '. Open the synced chat and try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || messagesStore?.isMessageProcessing || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    if (editorStore?.isOpen) {
      return { ok: false, code: 'EDITOR_OPEN', message: 'Close the open JanitorAI message editor before using Live Edit.' };
    }
    const flat = collectFlatMessages(messagesStore);
    const resolved = resolveMessageTarget(flat, preferred);
    if (!resolved.ok) return resolved;
    const target = resolved.message;
    if (typeof messagesStore?.canEditMessage === 'function' && !messagesStore.canEditMessage(target)) {
      return { ok: false, code: 'NOT_EDITABLE', message: 'JanitorAI cannot edit this message in this chat right now.' };
    }
    const previousText = typeof target.message === 'string' ? target.message : '';
    const wrapper = findMessageDisplayWrapper(target.id);
    if (wrapper && typeof wrapper.scrollIntoView === 'function') {
      try { wrapper.scrollIntoView({ block: 'center' }); } catch {}
      await sleep(80);
    }
    const controls = wrapper?.querySelector('[class*="messageControls"]') || null;
    const controlButtons = controls
      ? [...controls.querySelectorAll('button[class*="controlPanelButton"]')].filter((b) => visible(b) && !b.disabled)
      : [];
    const editButton = controlButtons.find((b) => /edit/i.test(messageButtonLabel(b))) || null;
    let method = 'store';
    if (editButton) {
      method = 'button';
      editButton.click();
    } else {
      if (!editorStore || typeof editorStore.open !== 'function') {
        return { ok: false, code: 'NO_EDIT_BUTTON', message: 'Could not find the Edit button on the matching JanitorAI message. Scroll to it in the JanitorAI window and try again.' };
      }
      const opened = editorStore.open(target, target.message, 0, null);
      if (opened === false) {
        return { ok: false, code: 'NO_EDITOR', message: 'JanitorAI did not open the message editor. Wait for the chat to finish loading, then try again.' };
      }
    }
    const findEditorTextarea = () => {
      const fields = [...document.querySelectorAll('[class*="editor"] textarea, textarea[class*="_input_"]')]
        .filter((el) => visible(el) && !el.closest('[data-chat-composer]'));
      return fields[0] || null;
    };
    let editorTextarea = null;
    let storeReady = false;
    for (let i = 0; i < 60; i += 1) {
      editorTextarea = findEditorTextarea();
      storeReady = !editorStore || (editorStore.isOpen && editorStore.messageId != null && String(editorStore.messageId) === String(target.id));
      if (editorTextarea && storeReady) break;
      await sleep(50);
    }
    if (!editorTextarea || !storeReady) {
      return { ok: false, code: 'NO_EDITOR', message: 'JanitorAI did not open the message editor for the synced message. Wait for the chat to finish loading, then try again.' };
    }
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (typeof valueSetter !== 'function') {
      return { ok: false, code: 'NO_EDITOR', message: 'Could not update the JanitorAI editor text.' };
    }
    editorTextarea.focus();
    valueSetter.call(editorTextarea, text);
    try {
      editorTextarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    } catch {
      editorTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const findSaveButton = () => {
      const buttons = [...document.querySelectorAll('button')].filter((b) => visible(b) && !b.disabled);
      const headerSave = buttons.find((b) => String(b.className || '').includes('headerSave'));
      if (headerSave) return headerSave;
      const bottomSave = buttons.find((b) => {
        const name = String(b.className || '');
        if (name.includes('headerSave')) return false;
        return Boolean(b.closest('[class*="buttons"]')) && /save/i.test(name);
      });
      if (bottomSave) return bottomSave;
      return buttons.find((b) => /save/i.test(messageButtonLabel(b)) && !/cancel/i.test(messageButtonLabel(b))) || null;
    };
    let saveButton = null;
    for (let i = 0; i < 60; i += 1) {
      saveButton = findSaveButton();
      if (saveButton) break;
      await sleep(50);
    }
    if (!saveButton) {
      return { ok: false, code: 'NO_SAVE_BUTTON', message: 'JanitorAI did not enable the Save button in the message editor. Check the edited text and try again.' };
    }
    saveButton.click();
    const deadline = Date.now() + 20000;
    let saved = false;
    while (Date.now() < deadline) {
      await sleep(100);
      const openStore = Boolean(editorStore && editorStore.isOpen && editorStore.messageId != null && String(editorStore.messageId) === String(target.id));
      const openDom = Boolean(findEditorTextarea());
      if (editorStore) {
        if (!openStore && !editorStore.isSaving) {
          saved = true;
          break;
        }
      } else if (!openDom) {
        saved = true;
        break;
      }
    }
    if (!saved) {
      return { ok: false, code: 'EDIT_SAVE_FAILED', message: 'JanitorAI did not finish saving the edited message. Check the JanitorAI window and try again.' };
    }
    let currentTarget = target;
    if (typeof messagesStore?.findMessageById === 'function' && target.id != null) {
      currentTarget = messagesStore.findMessageById(target.id) || target;
    }
    const finalText = typeof currentTarget.message === 'string' ? currentTarget.message : previousText;
    return {
      ok: true,
      chatId: chatIdString,
      messageId: target.id ?? null,
      role: target.is_bot ? 'assistant' : 'user',
      alternativeIndex: resolved.group.length > 1 ? resolved.groupIndex : null,
      method,
      changed: finalText !== previousText,
      text: finalText,
      previousText,
    };
  })()`;
}

function pageDeleteMessageScript({ chatId = null, messageId = null, role = null, originalText = null } = {}) {
  const preferred = JSON.stringify({
    chatId: chatId == null ? null : String(chatId),
    messageId: messageId == null ? null : String(messageId),
    role: role === 'user' || role === 'assistant' ? role : null,
    originalText: typeof originalText === 'string' ? originalText : null,
  });
  return `(async () => {
    const preferred = ${preferred};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (label) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === label);
    ${findReactStoreScript()}
    ${pageMessageTargetHelpersScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    const messagesStore = chatStore?.messagesStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const chatIdString = String(chatStore.chatInfo.chat.id);
    if (preferred.chatId && chatIdString !== String(preferred.chatId)) {
      return { ok: false, code: 'CHAT_MISMATCH', message: 'The JaniTavern window is showing JanitorAI chat ' + chatIdString + ', not the synced chat ' + preferred.chatId + '. Open the synced chat and try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || messagesStore?.isMessageProcessing || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    if (chatStore.messageEditorStore?.isOpen) {
      return { ok: false, code: 'EDITOR_OPEN', message: 'Close the open JanitorAI message editor before using Live Delete.' };
    }
    const flat = collectFlatMessages(messagesStore);
    const resolved = resolveMessageTarget(flat, preferred);
    if (!resolved.ok) return resolved;
    const target = resolved.message;
    if (target.is_bot !== false) {
      return { ok: false, code: 'NOT_USER_MESSAGE', message: 'Live Delete only works on JanitorAI user messages.' };
    }
    let wrapper = await waitForMessageDisplayWrapper(target.id);
    if (!wrapper) {
      return { ok: false, code: 'MESSAGE_NOT_RENDERED', message: 'Could not find the synced message on the JanitorAI page. Scroll to it in the JanitorAI window and try again.' };
    }
    await bringMessageIntoView(wrapper, target.id);
    await hoverMessageElement(wrapper);
    let deleteButton = null;
    const controlsDeadline = Date.now() + 4000;
    while (!deleteButton && Date.now() < controlsDeadline) {
      wrapper = findMessageDisplayWrapper(target.id) || wrapper;
      await bringMessageIntoView(wrapper, target.id);
      await hoverMessageElement(wrapper);
      const controls = wrapper.querySelector('[class*="messageControls"]') || wrapper;
      deleteButton = [...controls.querySelectorAll('button')].find((b) => visible(b) && !b.disabled && /delete/i.test(messageButtonLabel(b))) || null;
      if (!deleteButton) await sleep(100);
    }
    if (!deleteButton) {
      return { ok: false, code: 'NO_DELETE_CONTROL', message: 'Could not find the Delete button on the synced JanitorAI user message. Scroll to it in the JanitorAI window and try again.' };
    }
    const beforeCount = flat.length;
    deleteButton.click();
    let modal = null;
    for (let i = 0; i < 80; i += 1) {
      const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog')].filter(visible);
      modal = dialogs.find((dialog) => /delete this message|delete message/i.test(dialog.innerText || '')
        && [...dialog.querySelectorAll('button')].some((button) => (button.innerText || '').trim() === 'Delete')) || null;
      if (modal) break;
      await sleep(50);
    }
    if (!modal) {
      const remaining = collectFlatMessages(messagesStore).some((entry) => entry.message?.id != null && String(entry.message.id) === String(target.id));
      if (!remaining) {
        return { ok: true, chatId: chatIdString, messageId: target.id ?? null, role: 'user', removedCount: beforeCount - collectFlatMessages(messagesStore).length, remainingCount: collectFlatMessages(messagesStore).length };
      }
      return { ok: false, code: 'NO_DELETE_CONFIRM', message: 'JanitorAI did not show the Delete confirmation. Check the JanitorAI window and try again.' };
    }
    const confirmButton = [...modal.querySelectorAll('button')].find((button) => visible(button) && !button.disabled && (button.innerText || '').trim() === 'Delete');
    if (!confirmButton) {
      return { ok: false, code: 'NO_DELETE_CONFIRM', message: 'Could not find the Delete confirmation button on the JanitorAI page.' };
    }
    confirmButton.click();
    let remaining = collectFlatMessages(messagesStore);
    let stillPresent = true;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      await sleep(100);
      remaining = collectFlatMessages(messagesStore);
      stillPresent = remaining.some((entry) => entry.message?.id != null && String(entry.message.id) === String(target.id));
      if (!stillPresent && !findMessageDisplayWrapper(target.id)) break;
    }
    if (stillPresent) {
      return { ok: false, code: 'DELETE_FAILED', message: 'JanitorAI did not finish deleting the message. Check the JanitorAI window and try again.' };
    }
    return {
      ok: true,
      chatId: chatIdString,
      messageId: target.id ?? null,
      role: 'user',
      removedCount: Math.max(1, beforeCount - remaining.length),
      remainingCount: remaining.length,
    };
  })()`;
}

function pageForkMessageScript({ chatId = null, messageId = null, role = null, originalText = null } = {}) {
  const preferred = JSON.stringify({
    chatId: chatId == null ? null : String(chatId),
    messageId: messageId == null ? null : String(messageId),
    role: role === 'user' || role === 'assistant' ? role : null,
    originalText: typeof originalText === 'string' ? originalText : null,
  });
  return `(async () => {
    const preferred = ${preferred};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (label) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === label);
    ${findReactStoreScript()}
    ${pageMessageTargetHelpersScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    const messagesStore = chatStore?.messagesStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const chatIdString = String(chatStore.chatInfo.chat.id);
    if (preferred.chatId && chatIdString !== String(preferred.chatId)) {
      return { ok: false, code: 'CHAT_MISMATCH', message: 'The JaniTavern window is showing JanitorAI chat ' + chatIdString + ', not the synced chat ' + preferred.chatId + '. Open the synced chat and try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || messagesStore?.isMessageProcessing || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    if (chatStore.messageEditorStore?.isOpen) {
      return { ok: false, code: 'EDITOR_OPEN', message: 'Close the open JanitorAI message editor before using Live Fork.' };
    }
    const flat = collectFlatMessages(messagesStore);
    const resolved = resolveMessageTarget(flat, preferred);
    if (!resolved.ok) return resolved;
    const target = resolved.message;
    let wrapper = await waitForMessageDisplayWrapper(target.id);
    if (!wrapper) {
      return { ok: false, code: 'MESSAGE_NOT_RENDERED', message: 'Could not find the synced message on the JanitorAI page. Scroll to it in the JanitorAI window and try again.' };
    }
    await bringMessageIntoView(wrapper, target.id);
    await hoverMessageElement(wrapper);
    let moreButton = null;
    const moreDeadline = Date.now() + 4000;
    while (!moreButton && Date.now() < moreDeadline) {
      wrapper = findMessageDisplayWrapper(target.id) || wrapper;
      await bringMessageIntoView(wrapper, target.id);
      await hoverMessageElement(wrapper);
      moreButton = [...wrapper.querySelectorAll('button')].find((b) => visible(b) && !b.disabled && /more/i.test(messageButtonLabel(b))) || null;
      if (!moreButton) await sleep(100);
    }
    if (!moreButton) {
      return { ok: false, code: 'NO_MORE_CONTROL', message: 'Could not find the message actions menu on the synced JanitorAI message. Scroll to it in the JanitorAI window and try again.' };
    }
    moreButton.click();
    let forkButton = null;
    for (let i = 0; i < 80; i += 1) {
      forkButton = [...document.querySelectorAll('button, [role="menuitem"]')].find((item) => visible(item)
        && !item.disabled
        && (item.innerText || '').replace(/\\s+/g, ' ').trim() === 'Fork into new chat');
      if (forkButton) break;
      await sleep(50);
    }
    if (!forkButton) {
      return { ok: false, code: 'NO_FORK_ACTION', message: 'Could not find "Fork into new chat" in the JanitorAI message menu. Check the JanitorAI window and try again.' };
    }
    forkButton.click();
    return {
      ok: true,
      chatId: chatIdString,
      messageId: target.id ?? null,
      role: target.is_bot ? 'assistant' : 'user',
    };
  })()`;
}

function pageSwipeNavigationScript(direction) {
  const targetDirection = direction === 'next' ? 'next' : 'previous';
  return `(async () => {
    const direction = ${JSON.stringify(targetDirection)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const visible = (el) => !!el && el.getClientRects().length > 0;
    const findButton = (text) => [...document.querySelectorAll('button')].find((b) => visible(b) && (b.innerText || '').trim() === text);
    ${findReactStoreScript()}
    const stores = findStores();
    const chatStore = stores.chatStore;
    const generation = chatStore?.generationStore ?? null;
    const input = chatStore?.inputStore ?? null;
    const messagesStore = chatStore?.messagesStore ?? null;
    if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) {
      return { ok: false, code: 'NO_CHAT', message: 'The JanitorAI chat is not ready yet. Wait for it to finish loading, then try again.' };
    }
    const stopVisible = [...document.querySelectorAll('button')].some(
      (b) => visible(b) && (String(b.className || '').includes('stopButton') || (b.innerText || '').trim() === 'Stop'),
    );
    if (generation?.isGenerationProcessing || generation?.isBusy || input?.showStopButton || messagesStore?.isMessageProcessing || stopVisible || findButton('Keep') || findButton('Stop')) {
      return { ok: false, code: 'BUSY', message: 'JanitorAI is busy in the open chat. Wait for the current action to finish, then try again.' };
    }
    if (chatStore.messageEditorStore?.isOpen) {
      return { ok: false, code: 'EDITOR_OPEN', message: 'Close the open JanitorAI message editor before changing swipes.' };
    }
    const messages = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
    const classesOf = (button) => [button, button?.parentElement, button?.parentElement?.parentElement]
      .map((el) => String(el?.className || ''));
    const hasToken = (button, token) => {
      const pattern = token === 'left' ? /(^|[_\\s-])left([_\\s-]|$)/ : /(^|[_\\s-])right([_\\s-]|$)/;
      return classesOf(button).some((name) => pattern.test(name));
    };
    const label = (button) => String((button?.getAttribute('aria-label') || '') + ' ' + (button?.getAttribute('title') || '')).trim();
    const pickArrow = (buttons) => direction === 'previous'
      ? buttons.find((candidate) => hasToken(candidate, 'left') || (!hasToken(candidate, 'right') && /prev/i.test(label(candidate))))
        || buttons.find((candidate) => /prev/i.test(label(candidate)))
        || buttons.find((candidate) => !hasToken(candidate, 'right'))
      : buttons.find((candidate) => hasToken(candidate, 'right'))
        || buttons.find((candidate) => /next/i.test(label(candidate)));
    const isDisabled = (button) => !button || button.disabled || button.getAttribute('aria-disabled') === 'true';
    const chatId = chatStore.chatInfo?.chat?.id;

    const firstMessages = Array.isArray(chatStore.chatInfo?.character?.first_messages)
      ? chatStore.chatInfo.character.first_messages.filter((item) => typeof item === 'string' && item.trim())
      : [];
    const firstMessage = messages.length === 1 && !Array.isArray(messages[0]) && messages[0]?.is_bot ? messages[0] : null;
    if (firstMessage && firstMessages.length > 1) {
      const messageText = typeof firstMessage.message === 'string' ? firstMessage.message : '';
      const byText = firstMessages.indexOf(messageText);
      const rawSelected = Number(messagesStore?.selectedFirstMessageIndex);
      const currentIndex = byText >= 0
        ? byText
        : Number.isInteger(rawSelected) && rawSelected >= 0 && rawSelected < firstMessages.length
          ? rawSelected
          : 0;
      const targetIndex = currentIndex + (direction === 'next' ? 1 : -1);
      if (targetIndex < 0) {
        return { ok: false, code: 'NO_PREVIOUS_SWIPE', message: 'JanitorAI is already on the first greeting alternative.' };
      }
      if (targetIndex >= firstMessages.length) {
        return { ok: false, code: 'NO_NEXT_SWIPE', message: 'JanitorAI is already on the last greeting alternative.' };
      }
      const readContainer = () => {
        const wrappers = [...document.querySelectorAll('[class*="messageDisplayWrapper"]')].filter(visible);
        const firstWrapper = wrappers[0] || null;
        const wrapperContainers = firstWrapper
          ? [...firstWrapper.querySelectorAll('[class*="botChoicesContainer"]')].filter(visible)
          : [];
        const container = wrapperContainers.find((el) => el.querySelector('[class*="messageCounter"]'))
          || wrapperContainers[0]
          || [...document.querySelectorAll('[class*="botChoicesContainer"]')].filter(visible).find((el) => el.querySelector('[class*="messageCounter"]'))
          || null;
        if (!container) return { container: null, buttons: [] };
        const buttons = [...container.querySelectorAll('button[class*="botChoiceButton"]')].filter(visible);
        return { container, buttons };
      };
      const initialDom = readContainer();
      const button = pickArrow(initialDom.buttons);
      if (!button || isDisabled(button)) {
        return { ok: false, code: 'NO_SWIPE_CONTROLS', message: 'Could not find an enabled ' + direction + ' greeting arrow on the open JanitorAI page. Wait for the chat to finish loading, then try again.' };
      }
      const readGreetingIndex = () => {
        const entries = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
        const entry = entries[0];
        const text = Array.isArray(entry) ? entry[0]?.message : entry?.message;
        if (typeof text === 'string') {
          const indexByText = firstMessages.indexOf(text);
          if (indexByText >= 0) return indexByText;
        }
        const selected = Number(messagesStore?.selectedFirstMessageIndex);
        if (Number.isInteger(selected) && selected >= 0) return selected;
        return currentIndex;
      };
      button.click();
      let index = currentIndex;
      let sawTarget = false;
      let sawDisabled = false;
      let targetSince = 0;
      let stable = 0;
      let failed = false;
      for (let i = 0; i < 160; i += 1) {
        await sleep(50);
        index = readGreetingIndex();
        const dom = readContainer();
        const busy = dom.buttons.some(isDisabled);
        if (index === targetIndex) {
          sawTarget = true;
          if (!targetSince) targetSince = Date.now();
          if (busy) sawDisabled = true;
          if (!busy && (sawDisabled || Date.now() - targetSince >= 300)) {
            stable += 1;
            if (stable >= 2) break;
          } else {
            stable = 0;
          }
        } else {
          stable = 0;
          if (sawTarget && !busy) {
            failed = true;
            break;
          }
        }
      }
      if (failed || index !== targetIndex || stable < 2) {
        return { ok: false, code: 'SWIPE_NAVIGATION_FAILED', message: 'JanitorAI did not switch to the ' + direction + ' greeting alternative. Check the JanitorAI window and try again.' };
      }
      return {
        ok: true,
        action: 'navigate-swipe',
        kind: 'greeting',
        direction,
        previousIndex: currentIndex,
        index,
        total: firstMessages.length,
        chatId: chatId == null ? null : String(chatId),
      };
    }

    const lastEntry = messages.at(-1);
    const group = Array.isArray(lastEntry) ? lastEntry : lastEntry ? [lastEntry] : [];
    if (group.length === 0 || !group.some((message) => message && message.is_bot)) {
      return { ok: false, code: 'NO_SWIPE', message: 'There is no JanitorAI reply in the latest message to switch swipes.' };
    }
    const rawIndex = messagesStore?.lastMessageIndex;
    const currentIndex = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < group.length ? rawIndex : 0;
    const targetIndex = currentIndex + (direction === 'next' ? 1 : -1);
    if (targetIndex < 0) {
      return { ok: false, code: 'NO_PREVIOUS_SWIPE', message: 'JanitorAI is already on the first reply alternative.' };
    }
    if (targetIndex >= group.length) {
      return { ok: false, code: 'NO_NEXT_SWIPE', message: 'JanitorAI is already on the last reply alternative.' };
    }
    const wrappers = [...document.querySelectorAll('[class*="messageDisplayWrapper"]')].filter(visible);
    const lastWrapper = wrappers.at(-1) || null;
    const wrapperContainers = lastWrapper
      ? [...lastWrapper.querySelectorAll('[class*="botChoicesContainer"]')].filter(visible)
      : [];
    const container = wrapperContainers.at(-1)
      || [...document.querySelectorAll('[class*="botChoicesContainer"]')].filter(visible).at(-1)
      || null;
    const buttons = container
      ? [...container.querySelectorAll('button[class*="botChoiceButton"]')].filter(visible)
      : [];
    const button = pickArrow(buttons);
    if (!button || isDisabled(button)) {
      return { ok: false, code: 'NO_SWIPE_CONTROLS', message: 'Could not find an enabled ' + direction + ' reply arrow on the open JanitorAI page. Wait for the chat to finish loading, then try again.' };
    }
    button.click();
    let index = currentIndex;
    for (let i = 0; i < 40; i += 1) {
      await sleep(50);
      const raw = messagesStore?.lastMessageIndex;
      index = Number.isInteger(raw) && raw >= 0 ? raw : currentIndex;
      if (index === targetIndex) break;
    }
    if (index !== targetIndex) {
      return { ok: false, code: 'SWIPE_NAVIGATION_FAILED', message: 'JanitorAI did not switch to the ' + direction + ' reply alternative. Check the JanitorAI window and try again.' };
    }
    return {
      ok: true,
      action: 'navigate-swipe',
      kind: 'reply',
      direction,
      previousIndex: currentIndex,
      index,
      total: group.length,
      chatId: chatId == null ? null : String(chatId),
    };
  })()`;
}

function pageActiveSwipeScript() {
  return `(() => {
    try {
      ${findReactStoreScript()}
      const stores = findStores();
      const chatStore = stores.chatStore;
      if (!chatStore || !chatStore.isChatReady || chatStore.chatInfo?.chat?.id == null) return { ok: false };
      const messagesStore = chatStore.messagesStore ?? null;
      const messages = Array.isArray(messagesStore?.messages) ? messagesStore.messages : [];
      const lastEntry = messages.at(-1);
      const group = Array.isArray(lastEntry) ? lastEntry : lastEntry ? [lastEntry] : [];
      const rawIndex = messagesStore?.lastMessageIndex;
      const activeIndex = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < group.length ? rawIndex : null;
      const activeId = activeIndex != null && group[activeIndex]?.id != null ? group[activeIndex].id : null;
      const firstMessages = Array.isArray(chatStore.chatInfo?.character?.first_messages)
        ? chatStore.chatInfo.character.first_messages.filter((item) => typeof item === 'string' && item.trim())
        : [];
      let greetingIndex = null;
      if (messages.length === 1 && firstMessages.length > 1) {
        const first = messages[0];
        const text = !Array.isArray(first) && first?.is_bot && typeof first.message === 'string' ? first.message : null;
        if (text !== null) {
          const byText = firstMessages.indexOf(text);
          if (byText >= 0) greetingIndex = byText;
        }
        if (greetingIndex === null) {
          const selected = Number(messagesStore?.selectedFirstMessageIndex);
          if (Number.isInteger(selected) && selected >= 0 && selected < firstMessages.length) greetingIndex = selected;
        }
      }
      return {
        ok: true,
        chatId: String(chatStore.chatInfo.chat.id),
        activeIndex,
        activeId,
        greetingIndex,
      };
    } catch {
      return { ok: false };
    }
  })()`;
}

async function readOpenChatSwipeState(expectedChatId = null) {
  const contents = findHelperContents();
  if (!contents) return null;
  const result = await contents.executeJavaScript(pageActiveSwipeScript(), false).catch(() => null);
  if (!result?.ok) return null;
  if (expectedChatId != null && result.chatId != null && String(result.chatId) !== String(expectedChatId)) {
    return null;
  }
  return {
    chatId: result.chatId == null ? null : String(result.chatId),
    activeIndex: Number.isInteger(result.activeIndex) ? result.activeIndex : null,
    activeId: result.activeId ?? null,
    greetingIndex: Number.isInteger(result.greetingIndex) ? result.greetingIndex : null,
  };
}

function pageChatGeneration(status) {
  if (!status?.generation) return null;
  return {
    temperature: status.generation.temperature,
    maxNewTokens: status.generation.maxNewTokens,
    shortResponses: status.generation.shortResponses === true,
    contextLength: status.generation.contextLength,
    profile: null,
    sources: {
      temperature: 'janitorai-page',
      maxNewTokens: 'janitorai-page',
      shortResponses: 'janitorai-page',
      contextLength: 'janitorai-page',
    },
    requestOverrides: null,
  };
}

async function waitForPendingChatNavigation() {
  if (!pendingChatNavigation) return;
  await withTimeout(pendingChatNavigation, 10000, 'JanitorAI chat page did not finish loading.').catch((err) => {
    log('debug', `Continuing before JanitorAI chat navigation finished: ${err.message}`);
  });
}

async function runPageChat({ prompt, signal, onDelta, regenerate = false, continue: continueReply = false, onStarted } = {}) {
  const isContinue = Boolean(continueReply) && !regenerate;
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (!text && !regenerate && !isContinue) throw new BridgeError('The request has no user prompt.', { code: 'EMPTY_PROMPT', status: 400 });
  await waitForPendingChatNavigation();
  const contents = findHelperContents();
  if (!contents) {
    throw new BridgeError(
      isContinue
        ? 'Open a character chat in the JanitorAI window before continuing a reply in the open chat.'
        : regenerate
          ? 'Open a character chat in the JanitorAI window before regenerating a reply in the open chat.'
          : 'Open a character chat in the JanitorAI window before sending a prompt in the open chat.',
      { code: 'NO_JANI_PAGE', status: 409 },
    );
  }

  const startScript = isContinue
    ? pageChatContinueScript()
    : regenerate
      ? pageChatRegenerateScript()
      : pageChatStartScript(text);
  const started = await contents
    .executeJavaScript(startScript, false)
    .catch((err) => ({ ok: false, code: 'PAGE_SCRIPT_ERROR', message: `Could not control the JanitorAI page: ${err.message}` }));
  if (!started?.ok) {
    throw new BridgeError(
      started?.message
        || (isContinue
          ? 'Could not continue the last reply in the open JanitorAI chat.'
          : regenerate
            ? 'Could not regenerate the last reply in the open JanitorAI chat.'
            : 'Could not send the prompt in the open JanitorAI chat.'),
      {
        code: started?.code ?? 'PAGE_CHAT_START_FAILED',
        status: ['BUSY', 'NO_REGENERATE', 'NO_CONTINUE'].includes(started?.code) ? 409 : 502,
      },
    );
  }
  if (typeof onStarted === 'function') {
    try { onStarted(); } catch {}
  }

  const startedAt = Date.now();
  let cancelled = false;
  const cancel = async () => {
    if (cancelled || contents.isDestroyed()) return;
    cancelled = true;
    await contents.executeJavaScript(pageChatCancelScript(), false).catch(() => {});
  };

  try {
    const baselineContinuation = isContinue ? String(started.baselineText ?? '') : '';
    let sawActivity = false;
    let sawBusy = false;
    let idleSince = null;
    let candidateRaw = null;
    let candidateSince = null;
    let lastAlert = null;
    let completed = null;
    let completedContinuation = null;
    let emitted = '';
    const forwardVisible = (next) => {
      if (!next) return;
      if (next.length <= emitted.length || !next.startsWith(emitted)) return;
      const delta = next.slice(emitted.length);
      emitted = next;
      if (typeof onDelta === 'function') {
        try { onDelta(delta); } catch {}
      }
    };
    for (;;) {
      if (signal?.aborted) {
        const aborted = new Error('Aborted');
        aborted.name = 'AbortError';
        throw aborted;
      }
      if (contents.isDestroyed()) {
        throw new BridgeError(
          isContinue
            ? 'The JanitorAI window closed while the continuation was running.'
            : 'The JanitorAI window closed while the prompt was running.',
          { code: 'PAGE_CLOSED', status: 409 },
        );
      }
      if (Date.now() - startedAt > PAGE_CHAT_TIMEOUT_MS) {
        throw new BridgeError(
          `JanitorAI did not finish the ${isContinue ? 'continuation' : 'reply'} within ${Math.round(PAGE_CHAT_TIMEOUT_MS / 60000)} minutes.`,
          { code: 'PAGE_CHAT_TIMEOUT', status: 504 },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, PAGE_CHAT_POLL_MS));
      if (signal?.aborted || contents.isDestroyed()) continue;

      const status = await contents
        .executeJavaScript(pageChatStatusScript({
          baselineCount: started.baselineCount,
          mode: started.mode,
          baselineLastCount: started.baselineLastCount,
          baselineText: started.baselineText,
          baselineMessageId: started.baselineMessageId,
        }), false)
        .catch((err) => ({ ok: false, message: err.message }));
      if (!status?.ok) {
        if (contents.isDestroyed()) continue;
        throw new BridgeError(
          `Could not read the JanitorAI chat while the ${isContinue ? 'continuation' : 'prompt'} was running: ${status?.message ?? 'unknown error'}`,
          { code: status?.code ?? 'PAGE_CHAT_STATUS_FAILED', status: 502 },
        );
      }
      if (started.chatId && status.chatId && status.chatId !== started.chatId) {
        throw new BridgeError('The JanitorAI window moved to another chat while the prompt was running.', {
          code: 'PAGE_CHAT_NAVIGATED',
          status: 409,
        });
      }
      if (status.alerts?.length) lastAlert = status.alerts[0];

      if (isContinue) {
        const suffix = continuationSuffix(status.replyMessage?.message ?? '', baselineContinuation);
        if (suffix != null && suffix.length > 0) {
          sawActivity = true;
          if (status.busy) {
            sawBusy = true;
            idleSince = null;
          }
          if (suffix !== candidateRaw) {
            candidateRaw = suffix;
            candidateSince = Date.now();
            forwardVisible(streamThinkContent(suffix));
          }
          if (!status.busy && candidateSince != null && Date.now() - candidateSince >= 400) {
            completed = status;
            completedContinuation = suffix;
            break;
          }
          continue;
        }

        if (status.busy) {
          sawBusy = true;
          sawActivity = true;
          idleSince = null;
          candidateRaw = null;
          candidateSince = null;
          continue;
        }

        if (sawBusy || sawActivity || candidateRaw != null) {
          if (idleSince == null) idleSince = Date.now();
          else if (Date.now() - idleSince >= 1500) {
            const alert = status.alerts?.[0] ?? lastAlert;
            throw new BridgeError(
              alert ? `JanitorAI error: ${alert}` : 'JanitorAI stopped the continuation without returning new text.',
              { code: alert ? 'PAGE_CHAT_ERROR' : 'PAGE_CHAT_FAILED', status: 502 },
            );
          }
        } else if (Date.now() - startedAt > 6000) {
          throw new BridgeError(
            'JanitorAI did not start continuing the reply in the open chat. Check the JanitorAI window.',
            { code: 'PAGE_CHAT_NOT_STARTED', status: 502 },
          );
        }
        continue;
      }

      if (status.replyMessage?.message) {
        sawActivity = true;
        if (status.busy) {
          sawBusy = true;
          idleSince = null;
        }
        if (status.replyMessage.message !== candidateRaw) {
          candidateRaw = status.replyMessage.message;
          candidateSince = Date.now();
          forwardVisible(streamThinkContent(candidateRaw));
        }
        if (!status.busy && candidateSince != null && Date.now() - candidateSince >= 400) {
          completed = status;
          break;
        }
        continue;
      }

      if (status.busy) {
        sawBusy = true;
        sawActivity = true;
        idleSince = null;
        candidateRaw = null;
        candidateSince = null;
        continue;
      }

      if (sawBusy || sawActivity) {
        if (idleSince == null) idleSince = Date.now();
        else if (Date.now() - idleSince >= 1500) {
          const alert = status.alerts?.[0] ?? lastAlert;
          throw new BridgeError(
            alert ? `JanitorAI error: ${alert}` : 'JanitorAI stopped the reply without returning text.',
            { code: alert ? 'PAGE_CHAT_ERROR' : 'PAGE_CHAT_FAILED', status: 502 },
          );
        }
      } else if (Date.now() - startedAt > 6000) {
        throw new BridgeError(
          regenerate
            ? 'JanitorAI did not start regenerating the reply in the open chat. Check the JanitorAI window.'
            : 'JanitorAI did not start the prompt in the open chat. Check the JanitorAI window.',
          { code: 'PAGE_CHAT_NOT_STARTED', status: 502 },
        );
      }
    }

    const replyRaw = isContinue ? (completedContinuation ?? '') : completed.replyMessage.message;
    const { content, thinking } = splitThinkContent(replyRaw);
    forwardVisible(content);
    const finalContent = content || emitted;
    if (!finalContent) {
      throw new BridgeError(
        isContinue ? 'JanitorAI finished the continuation but no new text was added.' : 'JanitorAI finished the reply but the message was empty.',
        { code: isContinue ? 'EMPTY_PAGE_CONTINUATION' : 'EMPTY_PAGE_REPLY', status: 502 },
      );
    }
    if (completed.chatId && target?.chatId !== completed.chatId) {
      target = {
        chatId: completed.chatId,
        characterId: completed.characterId ?? target?.characterId ?? null,
        characterName: completed.characterName || target?.characterName || '',
        personaId: completed.personaId ?? target?.personaId ?? null,
        size: null,
        detectedAt: Date.now(),
      };
      broadcastState();
    }
    return {
      content: finalContent,
      thinking,
      finishReason: completed.replyCutOff === 'length' ? 'length' : 'stop',
      chatId: completed.chatId ?? target?.chatId ?? null,
      characterName: completed.characterName || target?.characterName || '',
      personaName: completed.personaName ?? null,
      generation: pageChatGeneration(completed),
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    await cancel();
    throw err;
  }
}

async function runPageEdit({ text, originalText = null, swipeId = null, chatId = null, messageId = null, role = null, signal } = {}) {
  const editedText = typeof text === 'string' ? text : '';
  if (!editedText.trim()) throw new BridgeError('Provide edited message text.', { code: 'EMPTY_EDIT', status: 400 });
  if (signal?.aborted) {
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }
  await waitForPendingChatNavigation();
  if (signal?.aborted) {
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }
  const contents = findHelperContents();
  if (!contents) {
    throw new BridgeError(
      'Open a character chat in the JanitorAI window before editing a message in the open chat.',
      { code: 'NO_JANI_PAGE', status: 409 },
    );
  }
  const startedAt = Date.now();
  const targeted = chatId != null || messageId != null || role != null;
  const script = targeted
    ? pageTargetEditScript(editedText, { chatId, messageId, role, originalText })
    : pageEditScript(editedText, { originalText, swipeId });
  const result = await contents
    .executeJavaScript(script, false)
    .catch((err) => ({ ok: false, code: 'PAGE_SCRIPT_ERROR', message: `Could not control the JanitorAI page: ${err.message}` }));
  if (!result?.ok) {
    throw new BridgeError(
      result?.message || 'Could not edit the matching message in the open JanitorAI chat.',
      {
        code: result?.code ?? 'PAGE_EDIT_FAILED',
        status: [
          'BUSY',
          'EDITOR_OPEN',
          'NOT_EDITABLE',
          'NO_MESSAGE',
          'SWIPE_NOT_FOUND',
          'SWIPE_NAVIGATION_FAILED',
          'CHAT_MISMATCH',
          'MESSAGE_NOT_FOUND',
          'MESSAGE_MISMATCH',
          'INVALID_MESSAGE_TARGET',
          'NO_EDIT_BUTTON',
        ].includes(result?.code) ? 409 : 502,
      },
    );
  }
  return {
    text: typeof result.text === 'string' ? result.text : editedText,
    changed: result.changed === true,
    chatId: result.chatId ?? null,
    messageId: result.messageId ?? null,
    role: result.role === 'user' || result.role === 'assistant' ? result.role : null,
    alternativeIndex: Number.isInteger(result.alternativeIndex) ? result.alternativeIndex : null,
    durationMs: Date.now() - startedAt,
  };
}

function normalizePageMessageTarget({ chatId = null, messageId = null, role = null, originalText = null } = {}) {
  return {
    chatId: chatId != null && String(chatId).trim() ? String(chatId).trim() : null,
    messageId: messageId != null && String(messageId).trim() ? String(messageId).trim() : null,
    role: role === 'user' || role === 'assistant' ? role : null,
    originalText: typeof originalText === 'string' ? originalText : null,
  };
}

async function preparePageMessageAction({ chatId = null, messageId = null, role = null, originalText = null, signal } = {}) {
  if (signal?.aborted) {
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }
  await waitForPendingChatNavigation();
  if (signal?.aborted) {
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }
  const contents = findHelperContents();
  if (!contents) {
    throw new BridgeError(
      'Open a character chat in the JanitorAI window before using live message actions.',
      { code: 'NO_JANI_PAGE', status: 409 },
    );
  }
  const target = normalizePageMessageTarget({ chatId, messageId, role, originalText });
  return { contents, target };
}

async function runPageDelete({ chatId = null, messageId = null, role = null, originalText = null, signal } = {}) {
  const { contents, target } = await preparePageMessageAction({ chatId, messageId, role, originalText, signal });
  if (!target.messageId && !target.originalText) {
    throw new BridgeError('A synced JanitorAI message target is required.', { code: 'INVALID_MESSAGE_TARGET', status: 400 });
  }
  const startedAt = Date.now();
  const result = await contents
    .executeJavaScript(pageDeleteMessageScript(target), false)
    .catch((err) => ({ ok: false, code: 'PAGE_SCRIPT_ERROR', message: `Could not control the JanitorAI page: ${err.message}` }));
  if (!result?.ok) {
    throw new BridgeError(
      result?.message || 'Could not delete the synced message in the open JanitorAI chat.',
      {
        code: result?.code ?? 'PAGE_DELETE_FAILED',
        status: [
          'BUSY',
          'EDITOR_OPEN',
          'CHAT_MISMATCH',
          'MESSAGE_NOT_FOUND',
          'MESSAGE_MISMATCH',
          'INVALID_MESSAGE_TARGET',
          'NOT_USER_MESSAGE',
          'MESSAGE_NOT_RENDERED',
          'NO_DELETE_CONTROL',
          'NO_DELETE_CONFIRM',
          'DELETE_FAILED',
        ].includes(result?.code) ? 409 : 502,
      },
    );
  }
  return {
    chatId: result.chatId ?? target.chatId ?? null,
    messageId: result.messageId ?? target.messageId ?? null,
    role: 'user',
    removedCount: Number.isInteger(result.removedCount) ? result.removedCount : 0,
    remainingCount: Number.isInteger(result.remainingCount) ? result.remainingCount : null,
    durationMs: Date.now() - startedAt,
  };
}

async function runPageFork({ chatId = null, messageId = null, role = null, originalText = null, signal } = {}) {
  const { contents, target } = await preparePageMessageAction({ chatId, messageId, role, originalText, signal });
  if (!target.messageId && !target.originalText) {
    throw new BridgeError('A synced JanitorAI message target is required.', { code: 'INVALID_MESSAGE_TARGET', status: 400 });
  }
  const startedAt = Date.now();
  const result = await contents
    .executeJavaScript(pageForkMessageScript(target), false)
    .catch((err) => ({ ok: false, code: 'PAGE_SCRIPT_ERROR', message: `Could not control the JanitorAI page: ${err.message}` }));
  if (!result?.ok) {
    throw new BridgeError(
      result?.message || 'Could not fork the synced message into a new JanitorAI chat.',
      {
        code: result?.code ?? 'PAGE_FORK_FAILED',
        status: [
          'BUSY',
          'EDITOR_OPEN',
          'CHAT_MISMATCH',
          'MESSAGE_NOT_FOUND',
          'MESSAGE_MISMATCH',
          'INVALID_MESSAGE_TARGET',
          'MESSAGE_NOT_RENDERED',
          'NO_MORE_CONTROL',
          'NO_FORK_ACTION',
        ].includes(result?.code) ? 409 : 502,
      },
    );
  }
  const beforeChatId = result.chatId == null ? null : String(result.chatId);
  let newChatId = null;
  if (!contents.isDestroyed()) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !contents.isDestroyed()) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (contents.isDestroyed()) break;
      try {
        const currentUrl = new URL(contents.getURL());
        const match = currentUrl.pathname.match(/^\/chats\/([^/]+)\/?$/);
        if (match) {
          const currentChatId = decodeURIComponent(match[1]);
          if (currentChatId && currentChatId !== beforeChatId) {
            newChatId = currentChatId;
            break;
          }
        }
      } catch {
        // Keep waiting while the JanitorAI page finishes navigating.
      }
    }
  }
  return {
    chatId: beforeChatId,
    newChatId,
    messageId: result.messageId ?? target.messageId ?? null,
    role: result.role === 'user' || result.role === 'assistant' ? result.role : null,
    durationMs: Date.now() - startedAt,
  };
}

async function runPageSwipeNav({ direction, signal } = {}) {
  const normalized = direction === 'next' || direction === 'previous' ? direction : null;
  if (!normalized) {
    throw new BridgeError('Choose "previous" or "next" to change swipes in the open chat.', {
      code: 'INVALID_DIRECTION',
      status: 400,
    });
  }
  if (signal?.aborted) {
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }
  await waitForPendingChatNavigation();
  if (signal?.aborted) {
    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }
  const contents = findHelperContents();
  if (!contents) {
    throw new BridgeError(
      'Open a character chat in the JanitorAI window before changing swipes in the open chat.',
      { code: 'NO_JANI_PAGE', status: 409 },
    );
  }
  const startedAt = Date.now();
  const result = await contents
    .executeJavaScript(pageSwipeNavigationScript(normalized), false)
    .catch((err) => ({ ok: false, code: 'PAGE_SCRIPT_ERROR', message: `Could not control the JanitorAI page: ${err.message}` }));
  if (!result?.ok) {
    const clientCodes = [
      'BUSY',
      'EDITOR_OPEN',
      'NO_SWIPE',
      'NO_PREVIOUS_SWIPE',
      'NO_NEXT_SWIPE',
      'NO_SWIPE_CONTROLS',
      'SWIPE_NAVIGATION_FAILED',
    ];
    throw new BridgeError(
      result?.message || `Could not switch to the ${normalized} reply alternative in the open JanitorAI chat.`,
      {
        code: result?.code ?? 'PAGE_SWIPE_NAVIGATION_FAILED',
        status: clientCodes.includes(result?.code) ? 409 : 502,
      },
    );
  }
  return {
    direction: normalized,
    kind: result.kind === 'greeting' ? 'greeting' : 'reply',
    previousIndex: Number.isInteger(result.previousIndex) ? result.previousIndex : null,
    index: Number.isInteger(result.index) ? result.index : null,
    total: Number.isInteger(result.total) ? result.total : null,
    chatId: result.chatId == null ? null : String(result.chatId),
    durationMs: Date.now() - startedAt,
  };
}

async function runPageHelper({ action, draft, signal } = {}) {
  if (action !== 'enhance' && action !== 'write') {
    throw new BridgeError('Unknown prompt helper action.', { code: 'INVALID_HELPER_ACTION', status: 400 });
  }
  if (typeof draft !== 'string' || !draft.trim()) {
    throw new BridgeError('Write some text in the SillyTavern message box first.', { code: 'EMPTY_DRAFT', status: 400 });
  }
  const label = action === 'enhance' ? 'Enhance my draft' : 'Write something for me';
  await waitForPendingChatNavigation();
  const contents = findHelperContents();
  if (!contents) {
    throw new BridgeError(
      'Open a character chat in the JanitorAI window before using this helper.',
      { code: 'NO_JANI_PAGE', status: 409 },
    );
  }
  const started = await contents
    .executeJavaScript(helperStartScript(label, draft), false)
    .catch((err) => ({ ok: false, code: 'PAGE_SCRIPT_ERROR', message: `Could not control the JanitorAI page: ${err.message}` }));
  if (!started?.ok) {
    throw new BridgeError(started?.message || 'Could not start the JanitorAI helper.', {
      code: started?.code ?? 'HELPER_START_FAILED',
      status: started?.code === 'BUSY' ? 409 : 502,
    });
  }

  const startedAt = Date.now();
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned || contents.isDestroyed()) return;
    cleaned = true;
    await contents
      .executeJavaScript(helperCancelScript(started.originalValue ?? draft), false)
      .catch(() => {});
  };

  try {
    let sawStop = false;
    let quietSince = null;
    for (;;) {
      if (signal?.aborted) {
        const aborted = new Error('Aborted');
        aborted.name = 'AbortError';
        throw aborted;
      }
      if (contents.isDestroyed()) {
        throw new BridgeError('The JanitorAI window closed while the helper was running.', { code: 'PAGE_CLOSED', status: 409 });
      }
      if (Date.now() - startedAt > HELPER_TIMEOUT_MS) {
        throw new BridgeError(
          `JanitorAI did not finish the helper within ${Math.round(HELPER_TIMEOUT_MS / 1000)} seconds.`,
          { code: 'HELPER_TIMEOUT', status: 504 },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (signal?.aborted || contents.isDestroyed()) continue;

      const status = await contents.executeJavaScript(HELPER_STATUS_SCRIPT, false).catch((err) => ({
        ok: false,
        message: err.message,
      }));
      if (!status?.ok) {
        if (contents.isDestroyed()) continue;
        throw new BridgeError(
          `Could not read the JanitorAI page while the helper was running: ${status?.message ?? 'unknown error'}`,
          { code: 'HELPER_STATUS_FAILED', status: 502 },
        );
      }
      if (status.keep) {
        const kept = await contents.executeJavaScript(HELPER_KEEP_SCRIPT, false).catch((err) => ({
          ok: false,
          code: 'KEEP_FAILED',
          message: err.message,
        }));
        if (!kept?.ok) {
          throw new BridgeError(kept?.message || 'Could not click Keep on the JanitorAI helper result.', {
            code: kept?.code ?? 'KEEP_FAILED',
            status: 502,
          });
        }
        if (kept.keepVisible) {
          throw new BridgeError('The Keep button did not close after clicking it. Check the JanitorAI window.', {
            code: 'KEEP_NOT_REGISTERED',
            status: 502,
          });
        }
        const text = String(kept.text ?? '').trim();
        if (!text) {
          throw new BridgeError('JanitorAI finished the helper but the message was empty.', {
            code: 'EMPTY_HELPER_RESULT',
            status: 502,
          });
        }
        return {
          text,
          action,
          chatId: kept.chatId ?? target?.chatId ?? null,
          characterName: target?.characterName ?? '',
          personaName: kept.personaName ?? null,
          generation: kept.generation ?? null,
          durationMs: Date.now() - startedAt,
        };
      }
      if (status.stop) {
        sawStop = true;
        quietSince = null;
      } else if (sawStop) {
        if (quietSince == null) {
          quietSince = Date.now();
        } else if (Date.now() - quietSince > 1200) {
          const alert = status.alerts?.[0];
          throw new BridgeError(
            alert ? `JanitorAI helper failed: ${alert}` : 'JanitorAI stopped the helper without returning a result.',
            { code: alert ? 'HELPER_ERROR' : 'HELPER_FAILED', status: 502 },
          );
        }
      } else if (Date.now() - startedAt > 1500 && status.alerts?.length) {
        throw new BridgeError(`JanitorAI helper failed: ${status.alerts[0]}`, { code: 'HELPER_ERROR', status: 502 });
      }
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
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
        resetGenerationState();
        log('info', 'Signed out of JanitorAI.');
        broadcastState();
      }
      return;
    }
    if (account && accountToken === current.accessToken) return;
    const raw = await client.getProfile();
    const profile = raw && typeof raw === 'object' && raw.id == null && raw.profile ? raw.profile : raw;
    if (!profile?.id) throw new Error('Profile response has no id');
    const plan = deriveAccountPlan(profile);
    account = {
      id: profile.id,
      name: profile.name ?? '',
      userName: profile.user_name ?? '',
      avatar: profile.avatar ?? null,
      plan: plan.id,
      contextLimit: plan.contextLimit,
    };
    accountToken = current.accessToken;
    if (profile.config?.generation_settings) {
      updateAccountGeneration(profile.config.generation_settings, 'janitorai', { forceBroadcast: false });
    }
    const handle = account.userName ? `@${account.userName}` : account.name || account.id;
    log('info', `Signed in to JanitorAI as ${handle} (${plan.name} plan, ${plan.contextLimit}-token context).`);
    for (const contents of liveJanitorContents()) {
      await onJanitorNavigate(contents.getURL());
    }
    await refreshEffectiveAccountSettings(true);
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
  if (target?.chatId === chatId && target.characterId) {
    applyPendingPersonaOverride(chatId).catch((err) => log('warn', `Could not sync the persona for JanitorAI chat ${chatId}: ${err.message}`));
    return;
  }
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
    applyPendingPersonaOverride(target.chatId).catch((err) => log('warn', `Could not sync the persona for JanitorAI chat ${target.chatId}: ${err.message}`));
  } catch (err) {
    log('warn', `Could not read chat ${chatId}: ${err.message}`);
  } finally {
    if (pendingChatLookup === chatId) pendingChatLookup = null;
  }
}

function janitorPageContents() {
  if (janitorWindow && !janitorWindow.isDestroyed()) {
    const contents = janitorWindow.webContents;
    if (!contents.isDestroyed()) return contents;
  }
  return liveJanitorContents().find((contents) => {
    try {
      return new URL(contents.getURL()).origin === ORIGIN;
    } catch {
      return false;
    }
  }) ?? null;
}

function navigateJanitorToChat(chatId) {
  const contents = janitorPageContents();
  if (!contents) return null;
  const url = `${ORIGIN}/chats/${encodeURIComponent(String(chatId))}`;
  log('info', `Showing new JanitorAI chat ${chatId} in the JanitorAI window.`);
  const navigation = contents.loadURL(url).catch((err) => {
    if (err?.code === 'ERR_ABORTED' || err?.errno === -3) return;
    log('warn', `Could not open JanitorAI chat ${chatId}: ${err.message || err}`);
  }).finally(() => {
    if (pendingChatNavigation === navigation) pendingChatNavigation = null;
  });
  pendingChatNavigation = navigation;
  return navigation;
}

async function createNewJanitorChat() {
  const current = target;
  if (!current?.characterId) {
    throw new BridgeError(
      'Open a character chat in the JanitorAI window before opening a new chat.',
      { code: 'NO_TARGET', status: 409 },
    );
  }
  const livePersona = await resolvePagePersona(current).catch(() => ({
    resolved: false,
    personaId: current.personaId ?? null,
  }));
  const selectedPersonaId = livePersona?.resolved ? livePersona.personaId : current.personaId ?? null;
  const personaIdForNewChat =
    selectedPersonaId && selectedPersonaId !== 'profile' ? selectedPersonaId : undefined;
  const created = await client.createChat(current.characterId, { personaId: personaIdForNewChat });
  const chatId = created?.id ?? created?.chat?.id;
  if (chatId == null) {
    throw new BridgeError('JanitorAI did not return a chat id for the new chat.', {
      code: 'CHAT_NOT_CREATED',
      status: 502,
    });
  }

  let characterName = current.characterName || '';
  let personaId = personaIdForNewChat ?? null;
  let size = 0;
  try {
    const view = await client.getChat(chatId);
    characterName = view?.character?.name ?? characterName;
    personaId = view?.chat?.persona_id ?? personaId;
    size = Array.isArray(view?.chatMessages) ? view.chatMessages.length : 0;
  } catch (err) {
    log('warn', `Could not read new JanitorAI chat ${chatId}: ${err.message}`);
  }

  target = {
    chatId: String(chatId),
    characterId: created?.character_id ?? current.characterId,
    characterName,
    personaId,
    size,
    detectedAt: Date.now(),
  };
  broadcastState();
  log('info', `Opened new JanitorAI chat ${chatId} for ${characterName || 'JanitorAI character'}.`);
  navigateJanitorToChat(chatId);
  return {
    chatId: String(chatId),
    characterId: target.characterId,
    characterName,
    personaId,
  };
}

async function exportCurrentJanitorChat() {
  const chatId = target?.chatId;
  if (!chatId) {
    throw new BridgeError(
      'Open a character chat in the JanitorAI window before importing it into SillyTavern.',
      { code: 'NO_TARGET', status: 409 },
    );
  }
  const view = await client.getChat(chatId);
  if (!view?.chat) {
    throw new BridgeError('JanitorAI did not return the current chat.', { code: 'CHAT_NOT_FOUND', status: 404 });
  }
  const activeSwipe = await readOpenChatSwipeState(chatId);
  return buildChatExport(view, { chatId, activeSwipe });
}

function normalizeJanitorChatListEntry(raw, fallbackCharacterId = null) {
  if (!raw || typeof raw !== 'object') return null;
  const nested = raw.chat && typeof raw.chat === 'object' ? raw.chat : null;
  const idValue = raw.id ?? nested?.id;
  if (idValue == null || !String(idValue).trim()) return null;
  const countValue = raw.chat_count ?? raw.message_count ?? raw.messageCount ?? nested?.chat_count;
  const count = Number.isFinite(Number(countValue)) ? Number(countValue) : null;
  const summary = raw.summary ?? raw.name ?? raw.title ?? nested?.summary ?? '';
  const preview = raw.last_message_preview ?? raw.lastMessagePreview ?? '';
  const updatedAt = raw.updated_at ?? raw.updatedAt ?? nested?.updated_at ?? null;
  const createdAt = raw.created_at ?? raw.createdAt ?? nested?.created_at ?? null;
  return {
    id: String(idValue),
    characterId: String(raw.character_id ?? raw.characterId ?? nested?.character_id ?? fallbackCharacterId ?? ''),
    characterName: String(raw.character_name ?? raw.characterName ?? raw.character?.name ?? ''),
    summary: typeof summary === 'string' ? summary : '',
    lastMessagePreview: typeof preview === 'string' ? preview : '',
    messageCount: count,
    isPublic: Boolean(raw.is_public ?? raw.isPublic ?? nested?.is_public),
    updatedAt: typeof updatedAt === 'string' ? updatedAt : null,
    createdAt: typeof createdAt === 'string' ? createdAt : null,
    personaId: raw.persona_id ?? raw.personaId ?? nested?.persona_id ?? null,
  };
}

async function getJanitorChatTranscript({ chatId } = {}) {
  const resolvedId = chatId != null && String(chatId).trim() ? String(chatId).trim() : target?.chatId;
  if (!resolvedId) {
    throw new BridgeError(
      'Open a character chat in the JanitorAI window before syncing messages.',
      { code: 'NO_TARGET', status: 409 },
    );
  }
  const view = await client.getChat(resolvedId);
  if (!view?.chat) {
    throw new BridgeError('JanitorAI did not return that chat.', { code: 'CHAT_NOT_FOUND', status: 404 });
  }
  const activeSwipe = await readOpenChatSwipeState(resolvedId);
  const chat = view.chat;
  const characterId = chat.character_id ?? view.character?.id ?? target?.characterId ?? null;
  return {
    chatId: String(chat.id ?? resolvedId),
    characterId: characterId == null ? null : String(characterId),
    characterName: String(view.character?.name || chat.character_name || target?.characterName || ''),
    summary: typeof chat.summary === 'string' ? chat.summary : '',
    isPublic: Boolean(chat.is_public),
    personaId: chat.persona_id ?? null,
    updatedAt: typeof chat.updated_at === 'string' ? chat.updated_at : null,
    messages: collectTranscriptMessages(view, { activeSwipe }),
  };
}

async function listJanitorCharacterChats({ characterId } = {}) {
  const id = characterId == null ? '' : String(characterId).trim();
  if (!id) {
    throw new BridgeError('A JanitorAI character id is required to list chats.', {
      code: 'INVALID_CHARACTER_ID',
      status: 400,
    });
  }
  const chats = [];
  const seen = new Set();
  let total = null;
  const pageSize = 30;
  const maxPages = 50;
  for (let page = 1; page <= maxPages; page += 1) {
    const payload = await client.listCharacterChats(id, { page, pageSize, sortDirection: 'desc' });
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.chats) ? payload.chats : [];
    if (payload && !Array.isArray(payload)) {
      const reported = Number(payload.totalChats);
      if (Number.isFinite(reported) && reported >= 0) total = reported;
    }
    for (const raw of list) {
      const chat = normalizeJanitorChatListEntry(raw, id);
      if (!chat || seen.has(chat.id)) continue;
      seen.add(chat.id);
      chats.push(chat);
    }
    const hasMore = payload && !Array.isArray(payload) ? Boolean(payload.hasMore) : false;
    if (!hasMore || list.length === 0) break;
  }
  return {
    characterId: id,
    total: total ?? chats.length,
    chats,
  };
}

async function openJanitorCharacterChat({ characterId, characterName = '', chatId = null } = {}) {
  const id = characterId == null ? '' : String(characterId).trim();
  if (!id) {
    throw new BridgeError('The current SillyTavern character is not linked to a JanitorAI character.', {
      code: 'INVALID_CHARACTER_ID',
      status: 400,
    });
  }
  let resolvedChatId = chatId != null && String(chatId).trim() ? String(chatId).trim() : null;
  let chatMeta = null;
  let created = false;
  if (!resolvedChatId) {
    const listed = await listJanitorCharacterChats({ characterId: id });
    const chats = Array.isArray(listed?.chats) ? listed.chats.slice() : [];
    if (chats.length === 0) {
      const livePersona = target?.chatId ? await resolvePagePersona(target).catch(() => ({
        resolved: false,
        personaId: target?.personaId ?? null,
      })) : { resolved: false, personaId: null };
      const selectedPersonaId = livePersona?.resolved ? livePersona.personaId : target?.personaId ?? null;
      const personaIdForNewChat =
        selectedPersonaId && selectedPersonaId !== 'profile' ? selectedPersonaId : undefined;
      const createdChat = await client.createChat(id, { personaId: personaIdForNewChat });
      const newChatId = createdChat?.id ?? createdChat?.chat?.id;
      if (newChatId == null) {
        throw new BridgeError('JanitorAI did not return a chat id for the new chat.', {
          code: 'CHAT_NOT_CREATED',
          status: 502,
        });
      }
      resolvedChatId = String(newChatId);
      created = true;
      chatMeta = {
        id: resolvedChatId,
        characterId: id,
        characterName: characterName || target?.characterName || '',
        summary: typeof createdChat?.summary === 'string' ? createdChat.summary : '',
        personaId: createdChat?.persona_id ?? personaIdForNewChat ?? null,
        updatedAt: createdChat?.updated_at ?? createdChat?.created_at ?? null,
      };
    } else {
      const timestampOf = (chat) => {
        for (const value of [chat?.updatedAt, chat?.createdAt]) {
          const parsed = Date.parse(value || '');
          if (Number.isFinite(parsed)) return parsed;
        }
        return 0;
      };
      if (chats.some((chat) => timestampOf(chat) > 0)) {
        chats.sort((a, b) => timestampOf(b) - timestampOf(a));
      }
      const latest = chats[0];
      resolvedChatId = String(latest.id);
      chatMeta = latest;
    }
  }

  let view = null;
  try {
    view = await client.getChat(resolvedChatId);
  } catch (err) {
    log('warn', `Could not read JanitorAI chat ${resolvedChatId}: ${err.message}`);
    if (created) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      view = await client.getChat(resolvedChatId).catch((retryErr) => {
        log('warn', `Could not read new JanitorAI chat ${resolvedChatId}: ${retryErr.message}`);
        return null;
      });
    }
  }
  if (!view?.chat) {
    throw new BridgeError('JanitorAI did not return that chat.', { code: 'CHAT_NOT_FOUND', status: 404 });
  }
  const actualChatId = String(view.chat.id ?? resolvedChatId);
  const viewCharacterId = view.chat.character_id ?? view.character?.id ?? id;
  if (viewCharacterId != null && String(viewCharacterId) !== id) {
    throw new BridgeError('That JanitorAI chat belongs to a different character.', {
      code: 'CHARACTER_MISMATCH',
      status: 409,
    });
  }
  const resolvedCharacterName = view.character?.name || chatMeta?.characterName || characterName || target?.characterName || '';
  target = {
    chatId: actualChatId,
    characterId: viewCharacterId ?? id,
    characterName: resolvedCharacterName,
    personaId: view.chat.persona_id ?? chatMeta?.personaId ?? null,
    size: Array.isArray(view.chatMessages) ? view.chatMessages.length : null,
    detectedAt: Date.now(),
  };
  broadcastState();
  if (!janitorPageContents()) {
    createJanitorWindow();
  } else if (janitorWindow && !janitorWindow.isDestroyed()) {
    if (janitorWindow.isMinimized()) janitorWindow.restore();
    janitorWindow.show();
    janitorWindow.focus();
  }
  const navigation = navigateJanitorToChat(actualChatId);
  if (navigation) {
    await withTimeout(navigation, 20000, 'JanitorAI chat page did not finish loading.').catch((err) => {
      log('warn', `Continuing while JanitorAI chat ${actualChatId} loads: ${err.message}`);
    });
  }
  await applyPendingPersonaOverride(actualChatId).catch((err) => {
    log('warn', `Could not sync the persona for JanitorAI chat ${actualChatId}: ${err.message}`);
  });
  return {
    chatId: actualChatId,
    characterId: viewCharacterId == null ? id : String(viewCharacterId),
    characterName: resolvedCharacterName,
    summary: typeof view.chat.summary === 'string' ? view.chat.summary : (chatMeta?.summary || ''),
    updatedAt: view.chat.updated_at ?? chatMeta?.updatedAt ?? null,
    created,
  };
}

function handleReplySaved(info) {
  if (!info?.chatId) return;
  const chatId = String(info.chatId);
  if (settingsStore.get().redirectToNewChat === false) {
    log('info', `New JanitorAI chat ${chatId} is ready; the JanitorAI window stays on the open chat.`);
    return;
  }
  target = {
    chatId,
    characterId: info.characterId ?? target?.characterId ?? null,
    characterName: info.characterName || target?.characterName || '',
    personaId: info.personaId ?? target?.personaId ?? null,
    size: Number.isInteger(info.messageCount) ? info.messageCount : null,
    detectedAt: Date.now(),
  };
  broadcastState();
  navigateJanitorToChat(chatId);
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
    icon: windowIcon(),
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
    // Keep new-tab links in the JanitorAI window so chat target tracking stays accurate.
    let targetUrl = null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') targetUrl = parsed.toString();
    } catch {
      targetUrl = null;
    }
    if (targetUrl) {
      setImmediate(() => {
        if (!janitorWindow || janitorWindow.isDestroyed()) return;
        const contents = janitorWindow.webContents;
        if (contents.isDestroyed()) return;
        contents.loadURL(targetUrl).catch((err) => {
          if (err?.code === 'ERR_ABORTED' || err?.errno === -3) return;
          log('warn', `Could not open link in the JanitorAI window: ${err.message || err}`);
        });
      });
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

// Tracks every JanitorAI window and its contents for session reads and route changes.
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
    width: 560,
    height: 820,
    minWidth: 400,
    minHeight: 600,
    title: 'JaniTavern',
    icon: windowIcon(),
    autoHideMenuBar: true,
    backgroundColor: '#f3ede2',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controlWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  controlWindow.webContents.on('will-navigate', (event) => event.preventDefault());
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
    onConsole: (entry) => consoleStore?.add(entry),
    onEffective: handleEffectiveGeneration,
    syncGenerationSettings: syncGenerationSettingsToJanitor,
    runHelper: runPageHelper,
    runPageChat,
    runPageEdit,
    runPageDelete,
    runPageFork,
    runPageSwipeNav,
    runNewChat: createNewJanitorChat,
    openCharacterChat: openJanitorCharacterChat,
    exportCurrentChat: exportCurrentJanitorChat,
    getChatTranscript: getJanitorChatTranscript,
    listJanitorChats: listJanitorCharacterChats,
    startCharacterScan: (options) => characterScans.start(options),
    getCharacterScan: (jobId) => characterScans.get(jobId),
    getCharacterCache: () => characterCache?.summary() ?? { count: 0, updatedAt: null, characters: [] },
    getEffectiveSettings: () => ({ ...effectiveAccount }),
    listPersonas: listJanitorPersonas,
    selectPersona: selectJanitorPersona,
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

function registerIpc() {
  ipcMain.handle('app:get-state', () => stateSnapshot());
  ipcMain.handle('app:get-logs', () => logs);
  ipcMain.handle('console:get', () => consoleStore?.list() ?? []);
  ipcMain.handle('console:clear', () => {
    consoleStore?.clear();
    if (controlWindow && !controlWindow.isDestroyed()) {
      controlWindow.webContents.send('console:clear');
    }
    return true;
  });
  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text ?? ''));
    return true;
  });
  ipcMain.handle('app:open-external', async (_event, url) => {
    if (typeof url !== 'string') return false;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || !parsed.pathname.startsWith('/MTOriginal')) {
      return false;
    }
    await shell.openExternal(parsed.toString());
    return true;
  });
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
    resetGenerationState();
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
    if (next.shortResponses !== before.shortResponses) {
      const enabled = next.shortResponses === true;
      void syncGenerationSettingsToJanitor({ shortResponses: enabled })
        .then(() => {
          log('info', `Response length synced to JanitorAI: ${enabled ? 'Shorter' : 'Standard'}.`);
        })
        .catch((err) => {
          const message = err?.message || String(err);
          if (/not signed in/i.test(message)) {
            log('info', `Response length saved locally; JanitorAI sync skipped: ${message}`);
          } else {
            log('warn', `Response length saved, but JanitorAI sync failed: ${message}`);
          }
        });
    }
    return stateSnapshot();
  });
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
  Menu.setApplicationMenu(null);
  settingsStore = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'));
  janitorSession = session.fromPartition(PARTITION);
  consoleStore = createConsoleStore({
    limit: 80,
    onEntry: (entry) => {
      if (controlWindow && !controlWindow.isDestroyed()) {
        controlWindow.webContents.send('console:entry', entry);
      }
    },
  });
  app.on('web-contents-created', (_event, contents) => trackJanitorContents(contents));
  client = new JanitorClient({
    fetch: (url, init) => janitorSession.fetch(url, init),
    getSession: getAuthSession,
    onLog: log,
  });
  characterCache = new CharacterCache(path.join(app.getPath('userData'), 'character-cache.json'));
  characterScans = new CharacterScanJobs({
    scan: (options) => scanCharacters(client, { ...options, cache: characterCache }),
    onFinish: (job) => {
      if (job.status === 'done') {
        const result = job.result ?? {};
        const found = Number(result.found) || 0;
        const read = Number(result.read) || 0;
        const failed = Number(result.failed) || 0;
        const skipped = Number(result.skipped) || 0;
        const mode = result.mode === 'quick' ? 'Quick' : 'Full';
        const sourceCounts = Object.values(result.sources ?? {})
          .map((source) => `${source.label ?? 'Source'}: ${Number(source.found) || 0}`)
          .join(', ');
        log('info', `Character scan finished (${mode.toLowerCase()}): found ${found}, read ${read}, could not read ${failed}, skipped ${skipped}.`);
        consoleStore?.add({
          kind: 'characters',
          tone: failed > 0 ? 'warn' : 'ok',
          title: 'JanitorAI characters scanned',
          details: [
            { label: 'Mode', value: `${mode} scan` },
            { label: 'Found', value: String(found) },
            { label: 'Read', value: String(read) },
            { label: 'Could not read', value: String(failed) },
            { label: 'Previously synced skipped', value: String(skipped) },
            ...(sourceCounts ? [{ label: 'Sources', value: sourceCounts }] : []),
            { label: 'Source', value: 'Character Management in JaniTavern Extra' },
          ],
        });
      } else {
        const message = job.error || 'Character scan failed.';
        log('error', `Character scan failed: ${message}`);
        consoleStore?.add({
          kind: 'error',
          title: 'Character scan failed',
          error: message,
          details: [{ label: 'Source', value: 'Character Management in JaniTavern Extra' }],
        });
      }
    },
  });
  bridge = new Bridge({
    client,
    getTarget: () => target,
    getConfig: () => settingsStore.get(),
    resolvePersona: resolvePagePersona,
    onLog: log,
    onReplySaved: handleReplySaved,
  });
  registerIpc();
  createControlWindow();
  createJanitorWindow();
  await startServer();
  statusTimer = setInterval(() => {
    if (liveJanitorContents().length > 0) {
      refreshAccount();
      if (auth?.accessToken) refreshEffectiveAccountSettings();
    }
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
