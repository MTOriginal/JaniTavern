import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { SerialQueue } from '../lib/queue.js';
import { JanitorError } from '../janitor/client.js';
import { BridgeError } from '../bridge.js';

const MODEL_ID = 'janitorai';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const REGENERATE_ARM_TTL_MS = 60_000;
const CONTINUE_ARM_TTL_MS = 60_000;
const APP_SETTING_KEYS = ['sendNewChat', 'sendWholePrompt', 'redirectToNewChat', 'shortResponses'];
const CONNECTION_SETTING_KEYS = ['apiKey', 'port', 'allowLan', 'syncGenerationSettings'];

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendApiError(res, status, message, { type = 'invalid_request_error', code } = {}) {
  sendJson(res, status, { error: { message, type, ...(code ? { code } : {}) } });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BridgeError('Request body is too large.', { status: 413, code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new BridgeError('Request body is not valid JSON.', { status: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && part.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

function extractPrompt(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    const text = contentToText(message.content).trim();
    if (text) return text;
  }
  return '';
}

function buildWholePrompt(messages) {
  const blocks = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const text = contentToText(message.content).trim();
    if (!text) continue;
    const rawRole = typeof message.role === 'string' ? message.role.trim() : '';
    const role = rawRole ? rawRole.charAt(0).toUpperCase() + rawRole.slice(1) : 'Message';
    const name = typeof message.name === 'string' && message.name.trim() ? `: ${message.name.trim()}` : '';
    blocks.push(`[${role}${name}]\n${text}`);
  }
  return blocks.join('\n\n');
}

function consumeRegenerateArm(state, now = Date.now()) {
  if (!state) return false;
  const armedAt = Number(state.regenerateArmedAt) || 0;
  state.regenerateArmedAt = 0;
  return armedAt > 0 && now - armedAt <= REGENERATE_ARM_TTL_MS;
}

function consumeContinueArm(state, now = Date.now()) {
  if (!state) return false;
  const armedAt = Number(state.continueArmedAt) || 0;
  state.continueArmedAt = 0;
  return armedAt > 0 && now - armedAt <= CONTINUE_ARM_TTL_MS;
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function* splitForStream(text, targetSize = 48) {
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= targetSize) {
      yield rest;
      return;
    }
    let cut = rest.lastIndexOf(' ', targetSize);
    const newline = rest.lastIndexOf('\n', targetSize);
    if (newline >= 8) cut = newline + 1;
    else if (cut < targetSize * 0.4) cut = targetSize;
    yield rest.slice(0, cut);
    rest = rest.slice(cut);
  }
}

function writeEvent(res, data) {
  if (res.writableEnded) return;
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function publicErrorPayload(err) {
  if (err instanceof JanitorError) {
    const prefix = err.status === 401 || err.status === 403 ? 'JanitorAI session was rejected' : 'JanitorAI error';
    return { message: `${prefix}: ${err.message}`, type: 'janitor_error', code: err.code ?? 'JANITOR_ERROR' };
  }
  if (err instanceof BridgeError) {
    return { message: err.message, type: 'bridge_error', code: err.code };
  }
  return { message: err?.message || 'Unexpected JaniTavern error', type: 'server_error', code: 'INTERNAL_ERROR' };
}

function errorStatus(err) {
  if (err instanceof BridgeError && err.status) return err.status;
  if (err instanceof JanitorError) {
    if (err.status === 401 || err.status === 403) return 401;
    if (err.status === 429) return 429;
  }
  return 502;
}

function isLoopbackRemote(req) {
  const address = req.socket.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function hasLocalOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const hostname = new URL(origin).hostname;
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

function checkExtensionAccess(req, settings) {
  if (isLoopbackRemote(req) && hasLocalOrigin(req)) return null;
  if (!settings.allowLan) {
    return {
      status: 403,
      code: 'LOCAL_ONLY',
      message:
        'Remote access is off. Turn on "Allow connections from other devices on my local network" in JaniTavern to use this from another device.',
    };
  }
  if (settings.apiKey && !isAuthorized(req, settings.apiKey)) {
    return {
      status: 401,
      code: 'invalid_api_key',
      message: 'Invalid or missing API key. Enter the JaniTavern API key in JaniTavern Extra.',
    };
  }
  return null;
}

function formatSetting(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'unset';
}

function formatDuration(ms) {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

function formatResponseLength(value) {
  if (typeof value !== 'boolean') return 'unset';
  return value ? 'Shorter' : 'Standard';
}

function formatRequested(temperature, maxTokens, shortResponses) {
  const parts = [];
  if (temperature !== undefined && temperature !== null) parts.push(`temperature ${temperature}`);
  if (maxTokens !== undefined && maxTokens !== null) parts.push(`max tokens ${maxTokens}`);
  if (typeof shortResponses === 'boolean') parts.push(`response length ${formatResponseLength(shortResponses)}`);
  return parts.length ? parts.join(', ') : 'none';
}

function formatEffective(effective) {
  return `temperature ${formatSetting(effective?.temperature)}, max tokens ${formatSetting(effective?.maxNewTokens)}, response length ${formatResponseLength(effective?.shortResponses)}`;
}

function summarizeRoles(messages) {
  const counts = new Map();
  for (const message of messages ?? []) {
    const role = typeof message?.role === 'string' ? message.role : 'unknown';
    counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([role, count]) => `${role} ${count}`);
  return `${messages?.length ?? 0} messages (${parts.join(', ')})`;
}

function sourceLabel(source) {
  switch (source) {
    case 'janitorai-profile':
      return 'JanitorAI profile';
    case 'janitorai-plan':
      return 'JanitorAI plan';
    case 'janitorai-page':
      return 'open JanitorAI page';
    case 'sillytavern-sync':
      return 'SillyTavern sync';
    case 'sillytavern-request':
      return 'SillyTavern request';
    case 'janitavern-setting':
      return 'JaniTavern setting';
    case 'defaults':
      return 'JaniTavern default';
    default:
      return 'unknown';
  }
}

function generationDetails(generation) {
  if (!generation) return [];
  const details = [
    { label: 'Effective temperature', value: `${formatSetting(generation.temperature)} (${sourceLabel(generation.sources?.temperature)})` },
    { label: 'Effective max tokens', value: `${formatSetting(generation.maxNewTokens)} (${sourceLabel(generation.sources?.maxNewTokens)})` },
    {
      label: 'Effective response length',
      value: `${formatResponseLength(generation.shortResponses)} (${sourceLabel(generation.sources?.shortResponses)})`,
    },
    { label: 'Context limit', value: formatSetting(generation.contextLength) },
  ];
  if (
    generation.profile &&
    (generation.sources?.temperature !== 'janitorai-profile' ||
      generation.sources?.maxNewTokens !== 'janitorai-profile' ||
      generation.sources?.shortResponses !== 'janitorai-profile')
  ) {
    details.push({
      label: 'JanitorAI profile',
      value: `temperature ${formatSetting(generation.profile.temperature)}, max tokens ${formatSetting(generation.profile.maxNewTokens)}, response length ${formatResponseLength(generation.profile.shortResponses)}`,
    });
  }
  if (
    generation.requestOverrides &&
    (generation.requestOverrides.temperature != null || generation.requestOverrides.maxNewTokens != null)
  ) {
    details.push({
      label: 'SillyTavern request settings',
      value: formatRequested(generation.requestOverrides.temperature, generation.requestOverrides.maxNewTokens),
    });
  }
  return details;
}

function pickEffective(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.temperature == null && raw.maxNewTokens == null && typeof raw.shortResponses !== 'boolean') return null;
  return {
    temperature: typeof raw.temperature === 'number' ? raw.temperature : null,
    maxNewTokens: typeof raw.maxNewTokens === 'number' ? raw.maxNewTokens : null,
    shortResponses: typeof raw.shortResponses === 'boolean' ? raw.shortResponses : null,
    contextLength: typeof raw.contextLength === 'number' ? raw.contextLength : null,
    source: raw.source === 'janitorai' ? 'janitorai' : raw.source ?? 'janitorai',
  };
}

function appSettingsPayload(settings) {
  return {
    ok: true,
    settings: {
      sendNewChat: settings.sendNewChat !== false,
      sendWholePrompt: settings.sendWholePrompt === true,
      redirectToNewChat: settings.redirectToNewChat !== false,
      shortResponses: settings.shortResponses === true,
    },
  };
}

function describeAppSettings(settings) {
  const values = appSettingsPayload(settings).settings;
  return [
    `new chat ${values.sendNewChat ? 'on' : 'off'}`,
    `whole prompt ${values.sendWholePrompt ? 'on' : 'off'}`,
    `switch window ${values.redirectToNewChat ? 'on' : 'off'}`,
    `response length ${formatResponseLength(values.shortResponses)}`,
  ].join(', ');
}

function generationSettingsPayload(settings, { effective = null } = {}) {
  const generation = settings.janitorConfig?.generation_settings ?? {};
  const localTemperature = typeof generation.temperature === 'number' ? generation.temperature : null;
  const localMaxNewTokens = typeof generation.max_new_token === 'number' ? generation.max_new_token : null;
  const localShortResponses =
    typeof settings.shortResponses === 'boolean'
      ? settings.shortResponses
      : generation.enable_short_responses === true;
  const localContext = typeof generation.context_length === 'number' ? generation.context_length : null;
  const resolved = effective
    ? {
        temperature: typeof effective.temperature === 'number' ? effective.temperature : null,
        maxNewTokens: typeof effective.maxNewTokens === 'number' ? effective.maxNewTokens : null,
        shortResponses: typeof effective.shortResponses === 'boolean' ? effective.shortResponses : null,
        contextLength: typeof effective.contextLength === 'number' ? effective.contextLength : null,
        source: effective.source ?? 'local',
      }
    : {
        temperature: localTemperature,
        maxNewTokens: localMaxNewTokens,
        shortResponses: localShortResponses,
        contextLength: localContext,
        source: 'local',
      };
  return {
    ok: true,
    syncGenerationSettings: Boolean(settings.syncGenerationSettings),
    temperature: localTemperature,
    maxNewTokens: localMaxNewTokens,
    shortResponses: localShortResponses,
    effective: resolved,
  };
}

function recordEffectiveFromResult(result, channel, onEffective) {
  const generation = result?.generation;
  if (!generation) return;
  onEffective({
    channel,
    temperature: generation.temperature,
    maxNewTokens: generation.maxNewTokens,
    shortResponses: typeof generation.shortResponses === 'boolean' ? generation.shortResponses : null,
    contextLength: generation.contextLength,
    profile: generation.profile ?? null,
    sources: generation.sources ?? null,
    requestOverrides: generation.requestOverrides ?? null,
  });
}

export function createOpenAiServer({
  bridge,
  getSettings,
  updateSettings = null,
  queue = new SerialQueue(),
  onLog = () => {},
  onConsole = () => {},
  onEffective = () => {},
  syncGenerationSettings = null,
  runHelper = null,
  runPageChat = null,
  runPageEdit = null,
  runPageDelete = null,
  runPageFork = null,
  runPageSwipeNav = null,
  runNewChat = null,
  openCharacterChat = null,
  exportCurrentChat = null,
  getChatTranscript = null,
  listJanitorChats = null,
  startCharacterScan = null,
  getCharacterScan = null,
  getCharacterCache = null,
  getEffectiveSettings = null,
  listPersonas = null,
  selectPersona = null,
}) {
  const openChatState = { regenerateArmedAt: 0, continueArmedAt: 0 };
  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, api-key');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, model: MODEL_ID, queued: queue.pending });
        return;
      }

      if (url.pathname === '/jani/app-settings') {
        const current = getSettings();
        const denied = checkExtensionAccess(req, current);
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method === 'GET') {
          sendJson(res, 200, appSettingsPayload(current));
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/app-settings.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_SETTINGS' });
          return;
        }
        const keys = Object.keys(body);
        const protectedKeys = keys.filter((key) => CONNECTION_SETTING_KEYS.includes(key));
        if (protectedKeys.length > 0) {
          sendApiError(
            res,
            400,
            `Connection settings (${protectedKeys.join(', ')}) can only be changed in JaniTavern's own Settings.`,
            { code: 'PROTECTED_SETTING' },
          );
          return;
        }
        const unknownKeys = keys.filter((key) => !APP_SETTING_KEYS.includes(key));
        if (unknownKeys.length > 0) {
          sendApiError(res, 400, `Unknown app setting: ${unknownKeys.join(', ')}.`, { code: 'INVALID_SETTINGS' });
          return;
        }
        if (keys.length === 0) {
          sendApiError(res, 400, 'Provide at least one app setting to update.', { code: 'INVALID_SETTINGS' });
          return;
        }
        const patch = {};
        for (const key of keys) {
          if (typeof body[key] !== 'boolean') {
            sendApiError(res, 400, `\`${key}\` must be true or false.`, { code: 'INVALID_SETTINGS' });
            return;
          }
          patch[key] = body[key];
        }
        if (typeof updateSettings !== 'function') {
          sendApiError(res, 503, 'Settings updates are not available.', { code: 'SETTINGS_UNAVAILABLE' });
          return;
        }
        const previousShortResponses = current.shortResponses === true;
        const next = updateSettings(patch);
        const shortResponsesChanged =
          typeof patch.shortResponses === 'boolean' && next.shortResponses !== previousShortResponses;
        if (shortResponsesChanged && typeof syncGenerationSettings === 'function') {
          try {
            await syncGenerationSettings({ shortResponses: next.shortResponses === true });
            onLog('info', `Response length synced to JanitorAI: ${next.shortResponses ? 'Shorter' : 'Standard'}.`);
          } catch (err) {
            const message = err?.message || String(err);
            if (/not signed in/i.test(message)) {
              onLog('info', `Response length saved locally; JanitorAI sync skipped: ${message}`);
            } else {
              onLog('warn', `Response length saved, but JanitorAI sync failed: ${message}`);
            }
          }
        }
        onLog('info', `App settings updated from SillyTavern: ${describeAppSettings(next)}.`);
        onConsole({
          kind: 'settings',
          tone: 'ok',
          title: 'App settings updated from SillyTavern',
          details: [
            { label: 'New chat per prompt', value: next.sendNewChat !== false ? 'On' : 'Off' },
            { label: 'Whole SillyTavern prompt', value: next.sendWholePrompt === true ? 'On' : 'Off' },
            { label: 'Switch window to new chat', value: next.redirectToNewChat !== false ? 'On' : 'Off' },
            { label: 'Response length', value: next.shortResponses === true ? 'Shorter' : 'Standard' },
          ],
        });
        sendJson(res, 200, appSettingsPayload(next));
        return;
      }

      if (url.pathname === '/jani/generation-settings') {
        const current = getSettings();
        const denied = checkExtensionAccess(req, current);
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method === 'GET') {
          sendJson(res, 200, generationSettingsPayload(current, { effective: pickEffective(getEffectiveSettings?.()) }));
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/generation-settings.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (body.shortResponses !== undefined && typeof body.shortResponses !== 'boolean') {
          sendApiError(res, 400, '`shortResponses` must be true or false.', { code: 'INVALID_SETTINGS' });
          return;
        }
        const temperature = typeof body.temperature === 'number' && Number.isFinite(body.temperature) ? body.temperature : undefined;
        const maxTokens = typeof body.maxTokens === 'number' && Number.isInteger(body.maxTokens) ? body.maxTokens : undefined;
        const shortResponses = typeof body.shortResponses === 'boolean' ? body.shortResponses : undefined;
        if (temperature === undefined && maxTokens === undefined && shortResponses === undefined) {
          sendApiError(res, 400, 'Provide a numeric temperature, a whole-number maxTokens, or a boolean shortResponses.', {
            code: 'INVALID_SETTINGS',
          });
          return;
        }
        if (temperature !== undefined && (temperature < 0 || temperature > 2)) {
          sendApiError(res, 400, 'temperature must be between 0 and 2.', { code: 'INVALID_SETTINGS' });
          return;
        }
        if (maxTokens !== undefined && (maxTokens < 1 || maxTokens > 200000)) {
          sendApiError(res, 400, 'maxTokens must be between 1 and 200000.', { code: 'INVALID_SETTINGS' });
          return;
        }
        if (typeof updateSettings !== 'function') {
          sendApiError(res, 503, 'Settings updates are not available.', { code: 'SETTINGS_UNAVAILABLE' });
          return;
        }
        const next = updateSettings({
          syncGenerationSettings: true,
          ...(shortResponses !== undefined ? { shortResponses } : {}),
          janitorConfig: {
            generation_settings: {
              ...(temperature !== undefined ? { temperature } : {}),
              ...(maxTokens !== undefined ? { max_new_token: maxTokens } : {}),
              ...(shortResponses !== undefined ? { enable_short_responses: shortResponses } : {}),
            },
          },
        });

        let effective = null;
        let synced = false;
        let via = null;
        if (typeof syncGenerationSettings === 'function') {
          try {
            const syncArgs = {};
            if (temperature !== undefined) syncArgs.temperature = temperature;
            if (maxTokens !== undefined) syncArgs.maxTokens = maxTokens;
            if (shortResponses !== undefined) syncArgs.shortResponses = shortResponses;
            const result = await syncGenerationSettings(syncArgs);
            if (result?.effective) {
              const syncedEffective = result.effective;
              effective = {
                ...syncedEffective,
                shortResponses:
                  typeof syncedEffective.shortResponses === 'boolean'
                    ? syncedEffective.shortResponses
                    : shortResponses ?? next.shortResponses === true,
                source: 'janitorai',
              };
              synced = true;
              via = result.via ?? null;
            }
          } catch (err) {
            onLog('error', `Could not apply generation settings to JanitorAI: ${err.message}`);
            onConsole({
              kind: 'error',
              title: 'Generation settings sync failed',
              error: err.message,
              details: [
                { label: 'SillyTavern requested', value: formatRequested(temperature, maxTokens, shortResponses) },
                { label: 'Saved in JaniTavern', value: formatEffective(generationSettingsPayload(next).effective) },
                {
                  label: 'Effect',
                  value: 'Chat requests through JaniTavern still use the saved values. JanitorAI page helpers keep the account values until sync succeeds.',
                },
              ],
            });
            const payload = generationSettingsPayload(next, {
              effective: pickEffective(getEffectiveSettings?.()),
            });
            sendJson(res, 502, {
              ...payload,
              ok: false,
              error: {
                message: `JaniTavern saved your values for chat requests, but could not apply them to your JanitorAI account: ${err.message}`,
                type: 'janitor_sync_error',
                code: 'JANITOR_SYNC_FAILED',
              },
            });
            return;
          }
        }
        if (!effective) {
          const saved = next.janitorConfig?.generation_settings ?? {};
          effective = {
            temperature: temperature ?? (typeof saved.temperature === 'number' ? saved.temperature : null),
            maxNewTokens: maxTokens ?? (typeof saved.max_new_token === 'number' ? saved.max_new_token : null),
            shortResponses:
              shortResponses ??
              (typeof next.shortResponses === 'boolean'
                ? next.shortResponses
                : saved.enable_short_responses === true),
            contextLength: typeof saved.context_length === 'number' ? saved.context_length : null,
            source: 'local',
          };
        }
        onLog(
          'info',
          `Generation settings from SillyTavern: ${formatEffective(effective)}${synced ? ` (applied to JanitorAI${via === 'open-page' ? ' open page' : ' account'})` : ' (stored locally)'}.`,
        );
        onConsole({
          kind: 'settings',
          tone: synced ? 'ok' : 'neutral',
          title: synced ? 'Generation settings synced to JanitorAI' : 'Generation settings saved locally',
          details: [
            { label: 'SillyTavern requested', value: formatRequested(temperature, maxTokens, shortResponses) },
            { label: synced ? 'JanitorAI effective' : 'JaniTavern effective', value: formatEffective(effective) },
            {
              label: synced ? 'Applied via' : 'Note',
              value: synced
                ? via === 'open-page'
                  ? 'open JanitorAI page'
                  : 'JanitorAI account API'
                : 'JanitorAI was not changed; values apply to JaniTavern requests only.',
            },
          ],
        });
        sendJson(res, 200, generationSettingsPayload(next, { effective }));
        return;
      }

      if (url.pathname === '/jani/regenerate') {
        const current = getSettings();
        const denied = checkExtensionAccess(req, current);
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/regenerate.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (body.cancel === true) {
          const hadArmed = openChatState.regenerateArmedAt > 0;
          openChatState.regenerateArmedAt = 0;
          if (hadArmed) onLog('info', 'Cancelled the pending open-chat swipe.');
          sendJson(res, 200, { ok: true, armed: false, cancelled: hadArmed });
          return;
        }
        if (typeof runPageChat !== 'function') {
          sendApiError(res, 503, 'Open-chat mode is not available. Restart JaniTavern before swiping in the open chat.', {
            code: 'PAGE_CHAT_UNAVAILABLE',
          });
          return;
        }
        if (current.sendNewChat !== false) {
          sendApiError(res, 409, 'Turn off "Start a new JanitorAI chat for every prompt" in JaniTavern Settings or JaniTavern Extra\'s JaniTavern settings to swipe the open JanitorAI chat.', {
            code: 'OPEN_CHAT_DISABLED',
          });
          return;
        }
        openChatState.regenerateArmedAt = Date.now();
        openChatState.continueArmedAt = 0;
        onLog('info', 'Next open-chat SillyTavern request will swipe the last JanitorAI reply.');
        sendJson(res, 200, { ok: true, armed: true, expiresInMs: REGENERATE_ARM_TTL_MS });
        return;
      }

      if (url.pathname === '/jani/continue') {
        const current = getSettings();
        const denied = checkExtensionAccess(req, current);
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/continue.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (body.cancel === true) {
          const hadArmed = openChatState.continueArmedAt > 0;
          openChatState.continueArmedAt = 0;
          if (hadArmed) onLog('info', 'Cancelled the pending open-chat continue.');
          sendJson(res, 200, { ok: true, armed: false, cancelled: hadArmed });
          return;
        }
        if (typeof runPageChat !== 'function') {
          sendApiError(res, 503, 'Open-chat mode is not available. Restart JaniTavern before continuing in the open chat.', {
            code: 'PAGE_CHAT_UNAVAILABLE',
          });
          return;
        }
        if (current.sendNewChat !== false) {
          sendApiError(res, 409, 'Turn off "Start a new JanitorAI chat for every prompt" in JaniTavern Settings or JaniTavern Extra\'s JaniTavern settings to continue the open JanitorAI chat.', {
            code: 'OPEN_CHAT_DISABLED',
          });
          return;
        }
        openChatState.continueArmedAt = Date.now();
        openChatState.regenerateArmedAt = 0;
        onLog('info', 'Next open-chat SillyTavern request will continue the last JanitorAI reply.');
        sendJson(res, 200, { ok: true, armed: true, expiresInMs: CONTINUE_ARM_TTL_MS });
        return;
      }

      if (url.pathname === '/jani/edit') {
        const current = getSettings();
        const denied = checkExtensionAccess(req, current);
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/edit.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_EDIT' });
          return;
        }
        const text = typeof body.text === 'string' ? body.text : '';
        if (!text.trim()) {
          sendApiError(res, 400, 'Provide the edited message text in `text`.', { code: 'EMPTY_EDIT' });
          return;
        }
        const originalText = typeof body.originalText === 'string' ? body.originalText : null;
        const swipeId = Number.isInteger(body.swipeId) && body.swipeId >= 0 ? body.swipeId : null;
        const target = parseMessageTargetBody(body);
        if (target.error) {
          sendApiError(res, 400, target.error, { code: 'INVALID_MESSAGE_TARGET' });
          return;
        }
        if (typeof runPageEdit !== 'function') {
          sendApiError(res, 503, 'Open-chat editing is not available. Restart JaniTavern before editing the open chat.', {
            code: 'PAGE_EDIT_UNAVAILABLE',
          });
          return;
        }
        if (current.sendNewChat !== false) {
          sendApiError(res, 409, 'Turn off "Start a new JanitorAI chat for every prompt" in JaniTavern Settings or JaniTavern Extra\'s JaniTavern settings to edit the open JanitorAI chat.', {
            code: 'OPEN_CHAT_DISABLED',
          });
          return;
        }
        await handleEdit(req, res, {
          text,
          originalText,
          swipeId,
          chatId: target.chatId,
          messageId: target.messageId,
          role: target.role,
          runPageEdit,
          queue,
          onLog,
          onConsole,
        });
        return;
      }

      if (url.pathname === '/jani/delete' || url.pathname === '/jani/fork') {
        const isDelete = url.pathname === '/jani/delete';
        const actionLabel = isDelete ? 'Live Delete' : 'Live Fork';
        const current = getSettings();
        const denied = checkExtensionAccess(req, current);
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for ${url.pathname}.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_MESSAGE_ACTION' });
          return;
        }
        const target = parseMessageTargetBody(body);
        if (target.error) {
          sendApiError(res, 400, target.error, { code: 'INVALID_MESSAGE_TARGET' });
          return;
        }
        if (!target.messageId && !target.originalText) {
          sendApiError(res, 400, 'Provide the synced `messageId` or `originalText`.', { code: 'INVALID_MESSAGE_TARGET' });
          return;
        }
        if (isDelete && target.role && target.role !== 'user') {
          sendApiError(res, 400, 'Live Delete only works on user messages.', { code: 'NOT_USER_MESSAGE' });
          return;
        }
        const runner = isDelete ? runPageDelete : runPageFork;
        if (typeof runner !== 'function') {
          sendApiError(res, 503, `${actionLabel} is not available. Restart JaniTavern before using ${actionLabel}.`, {
            code: isDelete ? 'PAGE_DELETE_UNAVAILABLE' : 'PAGE_FORK_UNAVAILABLE',
          });
          return;
        }
        if (current.sendNewChat !== false) {
          sendApiError(res, 409, `Turn off "Start a new JanitorAI chat for every prompt" in JaniTavern Settings or JaniTavern Extra's JaniTavern settings to use ${actionLabel} in the open JanitorAI chat.`, {
            code: 'OPEN_CHAT_DISABLED',
          });
          return;
        }
        if (isDelete) {
          await handleMessageDelete(req, res, { target, runPageDelete, queue, onLog, onConsole });
        } else {
          await handleMessageFork(req, res, { target, runPageFork, queue, onLog, onConsole });
        }
        return;
      }

      if (url.pathname === '/jani/swipe') {
        const current = getSettings();
        const denied = checkExtensionAccess(req, current);
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/swipe.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_SWIPE' });
          return;
        }
        const direction = body.direction === 'previous' || body.direction === 'next' ? body.direction : null;
        if (!direction) {
          sendApiError(res, 400, '`direction` must be "previous" or "next".', { code: 'INVALID_DIRECTION' });
          return;
        }
        if (typeof runPageSwipeNav !== 'function') {
          sendApiError(res, 503, 'Swipe navigation is not available. Restart JaniTavern before changing swipes in the open chat.', {
            code: 'SWIPE_NAV_UNAVAILABLE',
          });
          return;
        }
        if (current.sendNewChat !== false) {
          sendApiError(res, 409, 'Turn off "Start a new JanitorAI chat for every prompt" in JaniTavern Settings or JaniTavern Extra\'s JaniTavern settings to move between swipes in the open JanitorAI chat.', {
            code: 'OPEN_CHAT_DISABLED',
          });
          return;
        }
        await handleSwipeNavigation(req, res, { direction, runPageSwipeNav, queue, onLog, onConsole });
        return;
      }

      if (url.pathname === '/jani/personas') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'GET') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/personas.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof listPersonas !== 'function') {
          sendApiError(res, 503, 'Persona sync is not available. Restart JaniTavern before using Persona Management.', {
            code: 'PERSONA_SYNC_UNAVAILABLE',
          });
          return;
        }
        try {
          const result = await listPersonas();
          sendJson(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Persona sync failed: ${payload.message}`);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/personas/select') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/personas/select.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof selectPersona !== 'function') {
          sendApiError(res, 503, 'Persona selection is not available. Restart JaniTavern before using Persona Management.', {
            code: 'PERSONA_SYNC_UNAVAILABLE',
          });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const payload = publicErrorPayload(err);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_PERSONA_REQUEST' });
          return;
        }
        const hasPersonaId = body.personaId !== undefined && body.personaId !== null;
        if (hasPersonaId && typeof body.personaId !== 'string' && typeof body.personaId !== 'number') {
          sendApiError(res, 400, 'personaId must be a string or null.', { code: 'INVALID_PERSONA_ID' });
          return;
        }
        if (body.chatId !== undefined && body.chatId !== null && (typeof body.chatId !== 'string' || !body.chatId.trim())) {
          sendApiError(res, 400, 'chatId must be a non-empty string when provided.', { code: 'INVALID_CHAT_ID' });
          return;
        }
        try {
          const result = await selectPersona({
            personaId: body.personaId ?? null,
            chatId: body.chatId ?? null,
          });
          sendJson(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Persona selection failed: ${payload.message}`);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/new-chat') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/new-chat.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof runNewChat !== 'function') {
          sendApiError(res, 503, 'Opening a new chat is not available. Restart JaniTavern before using Open New Chat.', {
            code: 'NEW_CHAT_UNAVAILABLE',
          });
          return;
        }
        try {
          const result = await runNewChat();
          const payload = {
            ok: true,
            chatId: result?.chatId == null ? null : String(result.chatId),
            characterId: result?.characterId ?? null,
            characterName: result?.characterName ?? '',
            personaId: result?.personaId ?? null,
          };
          onLog('info', `Opened new JanitorAI chat ${payload.chatId ?? 'unknown'} from SillyTavern.`);
          onConsole({
            kind: 'new-chat',
            tone: 'ok',
            title: 'New JanitorAI chat opened',
            details: [
              { label: 'JanitorAI chat', value: payload.chatId ?? 'unknown' },
              ...(payload.characterName ? [{ label: 'Bot', value: String(payload.characterName) }] : []),
              { label: 'Source', value: 'Open New Chat in JaniTavern Extra' },
            ],
          });
          sendJson(res, 200, payload);
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Open New Chat failed: ${payload.message}`);
          onConsole({ kind: 'error', title: 'Open New Chat failed', error: payload.message });
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/open-chat') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/open-chat.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof openCharacterChat !== 'function') {
          sendApiError(res, 503, 'Opening a character chat is not available. Restart JaniTavern before using Open Chat Page.', {
            code: 'OPEN_CHAT_PAGE_UNAVAILABLE',
          });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const payload = publicErrorPayload(err);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_OPEN_CHAT_REQUEST' });
          return;
        }
        const characterId = body.characterId == null ? '' : String(body.characterId).trim();
        if (!characterId) {
          sendApiError(res, 400, 'The current SillyTavern character is not linked to a JanitorAI character.', {
            code: 'INVALID_CHARACTER_ID',
          });
          return;
        }
        if (body.chatId !== undefined && body.chatId !== null && (typeof body.chatId !== 'string' || !body.chatId.trim())) {
          sendApiError(res, 400, 'chatId must be a non-empty string when provided.', { code: 'INVALID_CHAT_ID' });
          return;
        }
        const requestedChatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
        try {
          const result = await openCharacterChat({
            characterId,
            characterName: typeof body.characterName === 'string' ? body.characterName : '',
            chatId: requestedChatId || null,
          });
          const payload = {
            ok: true,
            chatId: result?.chatId == null ? null : String(result.chatId),
            characterId: result?.characterId == null ? null : String(result.characterId),
            characterName: result?.characterName || '',
            summary: typeof result?.summary === 'string' ? result.summary : '',
            updatedAt: result?.updatedAt ?? null,
            created: result?.created === true,
          };
          onLog(
            'info',
            payload.created
              ? `Created and opened new JanitorAI chat ${payload.chatId ?? 'unknown'} for ${payload.characterName || 'character'} from SillyTavern.`
              : `Opened JanitorAI chat ${payload.chatId ?? 'unknown'} for ${payload.characterName || 'character'} from SillyTavern.`,
          );
          onConsole({
            kind: 'open-chat',
            tone: 'ok',
            title: 'JanitorAI chat page opened',
            details: [
              { label: 'JanitorAI chat', value: payload.chatId ?? 'unknown' },
              { label: 'Chat', value: payload.created ? 'New chat created' : requestedChatId ? 'Selected linked chat' : 'Latest chat' },
              ...(payload.characterName ? [{ label: 'Bot', value: payload.characterName }] : []),
              { label: 'Source', value: requestedChatId ? 'Chat switch in JaniTavern Extra' : 'Open Chat Page in JaniTavern Extra' },
            ],
          });
          sendJson(res, 200, payload);
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Open Chat Page failed: ${payload.message}`);
          onConsole({ kind: 'error', title: 'Open Chat Page failed', error: payload.message });
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/import-current-chat') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/import-current-chat.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof exportCurrentChat !== 'function') {
          sendApiError(res, 503, 'Importing the current chat is not available. Restart JaniTavern before using Import Current Chat.', {
            code: 'CHAT_EXPORT_UNAVAILABLE',
          });
          return;
        }
        try {
          const result = await exportCurrentChat();
          const payload = {
            ok: true,
            chatId: result?.chatId == null ? null : String(result.chatId),
            characterId: result?.characterId ?? null,
            characterName: result?.characterName ?? '',
            messageCount: Number.isInteger(result?.messageCount) ? result.messageCount : 0,
            fileName: result?.fileName || 'JanitorAI chat.json',
            html: typeof result?.html === 'string' ? result.html : '',
            json: result?.json && typeof result.json === 'object' ? result.json : { messages: [] },
          };
          onLog(
            'info',
            `Exported JanitorAI chat ${payload.chatId ?? 'unknown'} to HTML and SillyTavern JSON (${payload.messageCount} message(s)).`,
          );
          onConsole({
            kind: 'export',
            tone: 'ok',
            title: 'Current JanitorAI chat exported',
            details: [
              { label: 'JanitorAI chat', value: payload.chatId ?? 'unknown' },
              ...(payload.characterName ? [{ label: 'Bot', value: String(payload.characterName) }] : []),
              { label: 'Messages', value: String(payload.messageCount) },
              { label: 'Result', value: 'HTML transcript converted to SillyTavern JSON' },
            ],
          });
          sendJson(res, 200, payload);
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Import Current Chat failed: ${payload.message}`);
          onConsole({ kind: 'error', title: 'Import Current Chat failed', error: payload.message });
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/chats/messages') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/chats/messages.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof getChatTranscript !== 'function') {
          sendApiError(res, 503, 'Chat message sync is not available. Restart JaniTavern before using Chat Management.', {
            code: 'CHAT_SYNC_UNAVAILABLE',
          });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const payload = publicErrorPayload(err);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_CHAT_SYNC_REQUEST' });
          return;
        }
        if (body.chatId !== undefined && body.chatId !== null && (typeof body.chatId !== 'string' || !body.chatId.trim())) {
          sendApiError(res, 400, 'chatId must be a non-empty string when provided.', { code: 'INVALID_CHAT_ID' });
          return;
        }
        try {
          const result = await getChatTranscript({ chatId: body.chatId || undefined });
          sendJson(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Chat message sync failed: ${payload.message}`);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/chats/list') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/chats/list.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof listJanitorChats !== 'function') {
          sendApiError(res, 503, 'Chat listing is not available. Restart JaniTavern before using Chat Management.', {
            code: 'CHAT_SYNC_UNAVAILABLE',
          });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const payload = publicErrorPayload(err);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_CHAT_SYNC_REQUEST' });
          return;
        }
        if (typeof body.characterId !== 'string' || !body.characterId.trim()) {
          sendApiError(res, 400, 'characterId is required.', { code: 'INVALID_CHARACTER_ID' });
          return;
        }
        try {
          const result = await listJanitorChats({ characterId: body.characterId.trim() });
          sendJson(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Character chat list failed: ${payload.message}`);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/characters/scan') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/characters/scan.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof startCharacterScan !== 'function') {
          sendApiError(res, 503, 'Character scanning is not available. Restart JaniTavern before using Chat Management.', {
            code: 'CHARACTER_SCAN_UNAVAILABLE',
          });
          return;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const payload = publicErrorPayload(err);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
          return;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendApiError(res, 400, 'Request body must be a JSON object.', { code: 'INVALID_SCAN_OPTIONS' });
          return;
        }
        if (body.mode !== undefined && body.mode !== 'full' && body.mode !== 'quick') {
          sendApiError(res, 400, 'Character scan mode must be "full" or "quick".', { code: 'INVALID_SCAN_MODE' });
          return;
        }
        const mode = body.mode === 'quick' ? 'quick' : 'full';
        try {
          const job = startCharacterScan({ mode });
          if (!job || !job.jobId) {
            throw new Error('Character scan did not start.');
          }
          if (!job.reused) {
            onLog('info', `Started a JanitorAI character ${mode} scan from SillyTavern.`);
            onConsole({
              kind: 'characters',
              tone: 'ok',
              title: mode === 'quick' ? 'Quick character scan started' : 'Full character scan started',
              details: [
                { label: 'Mode', value: mode === 'quick' ? 'Quick scan (skip previously synced)' : 'Full scan' },
                { label: 'Source', value: 'Character Management in JaniTavern Extra' },
              ],
            });
          }
          sendJson(res, 202, { ok: true, ...job });
        } catch (err) {
          const payload = publicErrorPayload(err);
          onLog('error', `Character scan failed to start: ${payload.message}`);
          onConsole({ kind: 'error', title: 'Character scan failed to start', error: payload.message });
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      if (url.pathname === '/jani/characters/cache') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'GET') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/characters/cache.`, {
            code: 'method_not_allowed',
          });
          return;
        }
        if (typeof getCharacterCache !== 'function') {
          sendApiError(res, 503, 'The character sync cache is not available. Restart JaniTavern.', {
            code: 'CHARACTER_CACHE_UNAVAILABLE',
          });
          return;
        }
        try {
          sendJson(res, 200, { ok: true, ...(getCharacterCache() || {}) });
        } catch (err) {
          const payload = publicErrorPayload(err);
          sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
        }
        return;
      }

      const scanJobMatch = /^\/jani\/characters\/scan\/([^/]+)$/.exec(url.pathname);
      if (scanJobMatch) {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'GET') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/characters/scan/{jobId}.`, {
            code: 'method_not_allowed',
          });
          return;
        }
        if (typeof getCharacterScan !== 'function') {
          sendApiError(res, 503, 'Character scanning is not available. Restart JaniTavern before using Chat Management.', {
            code: 'CHARACTER_SCAN_UNAVAILABLE',
          });
          return;
        }
        let jobId = scanJobMatch[1];
        try {
          jobId = decodeURIComponent(jobId);
        } catch {
          // Keep the raw path segment when it is not valid percent-encoding.
        }
        const job = getCharacterScan(jobId);
        if (!job) {
          sendApiError(res, 404, 'That character scan is no longer available. Run Full scan or Quick scan again.', {
            code: 'CHARACTER_SCAN_NOT_FOUND',
          });
          return;
        }
        sendJson(res, 200, { ok: true, ...job });
        return;
      }

      if (url.pathname === '/jani/helper') {
        const denied = checkExtensionAccess(req, getSettings());
        if (denied) {
          sendApiError(res, denied.status, denied.message, { code: denied.code });
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/helper.`, { code: 'method_not_allowed' });
          return;
        }
        if (typeof runHelper !== 'function') {
          sendApiError(res, 503, 'Prompt helpers are not available.', { code: 'HELPER_UNAVAILABLE' });
          return;
        }
        await handleHelper(req, res, { runHelper, queue, onLog, onConsole, onEffective });
        return;
      }

      const settings = getSettings();
      if (settings.apiKey && !isAuthorized(req, settings.apiKey)) {
        sendApiError(res, 401, 'Invalid API key.', { code: 'invalid_api_key' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/models') {
        sendJson(res, 200, {
          object: 'list',
          data: [{ id: MODEL_ID, object: 'model', created: 0, owned_by: 'janitavern' }],
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        await handleChatCompletions(req, res, {
          bridge,
          queue,
          getSettings,
          onLog,
          onConsole,
          onEffective,
          runPageChat,
          openChatState,
        });
        return;
      }

      sendApiError(res, 404, `Unknown endpoint: ${req.method} ${url.pathname}`, { code: 'not_found' });
    } catch (err) {
      onLog('error', `Server error: ${err.message}`);
      sendApiError(res, errorStatus(err), err.message, { type: 'server_error' });
    }
  });
  return server;
}

function isAuthorized(req, apiKey) {
  const header = req.headers.authorization ?? '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const supplied = bearer || req.headers['x-api-key'] || req.headers['api-key'] || '';
  return supplied === apiKey;
}

function parseMessageTargetBody(body) {
  const result = { chatId: null, messageId: null, role: null, originalText: null, error: null };
  if (body.chatId !== undefined && body.chatId !== null) {
    if (typeof body.chatId !== 'string' && typeof body.chatId !== 'number') {
      result.error = '`chatId` must be a string or number.';
      return result;
    }
    const chatId = String(body.chatId).trim();
    if (!chatId) {
      result.error = '`chatId` must not be empty.';
      return result;
    }
    result.chatId = chatId;
  }
  if (body.messageId !== undefined && body.messageId !== null) {
    if (typeof body.messageId !== 'string' && typeof body.messageId !== 'number') {
      result.error = '`messageId` must be a string or number.';
      return result;
    }
    const messageId = String(body.messageId).trim();
    if (!messageId) {
      result.error = '`messageId` must not be empty.';
      return result;
    }
    result.messageId = messageId;
  }
  if (body.role !== undefined && body.role !== null) {
    const role = String(body.role).trim().toLowerCase();
    if (role === 'user') result.role = 'user';
    else if (role === 'assistant' || role === 'bot' || role === 'character') result.role = 'assistant';
    else {
      result.error = '`role` must be "user" or "assistant".';
      return result;
    }
  }
  if (typeof body.originalText === 'string' && body.originalText.length > 0) {
    result.originalText = body.originalText;
  }
  return result;
}

async function handleEdit(
  req,
  res,
  {
    text,
    originalText = null,
    swipeId = null,
    chatId = null,
    messageId = null,
    role = null,
    runPageEdit,
    queue,
    onLog,
    onConsole,
  },
) {
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });
  const startedAt = Date.now();
  try {
    const targeted = chatId != null || messageId != null || role != null;
    const editArgs = { text, signal: abort.signal };
    if (typeof originalText === 'string' && originalText.length > 0) editArgs.originalText = originalText;
    if (Number.isInteger(swipeId)) editArgs.swipeId = swipeId;
    if (targeted) {
      if (chatId != null) editArgs.chatId = chatId;
      if (messageId != null) editArgs.messageId = messageId;
      if (role != null) editArgs.role = role;
    }
    const result = await queue.run(() => runPageEdit(editArgs), abort.signal);
    if (abort.signal.aborted) return;
    const finalText = typeof result?.text === 'string' ? result.text : text;
    const changed = typeof result?.changed === 'boolean' ? result.changed : finalText !== text;
    const resultChatId = result?.chatId == null ? null : String(result.chatId);
    const resultMessageId = result?.messageId == null ? null : String(result.messageId);
    const resultRole = result?.role === 'user' || result?.role === 'assistant' ? result.role : null;
    const alternativeIndex = Number.isInteger(result?.alternativeIndex) ? result.alternativeIndex : null;
    const durationMs = result?.durationMs ?? Date.now() - startedAt;
    onLog(
      'info',
      targeted
        ? `Edited a synced JanitorAI message from SillyTavern (${finalText.length} chars${changed ? '' : ', no change'}${resultChatId ? `, chat ${resultChatId}` : ''}).`
        : `Edited the latest JanitorAI reply from SillyTavern (${finalText.length} chars${changed ? '' : ', no change'}${resultChatId ? `, chat ${resultChatId}` : ''}).`,
    );
    onConsole({
      kind: 'edit',
      tone: 'ok',
      title: 'JanitorAI reply edited from SillyTavern',
      reply: finalText,
      details: [
        { label: 'Duration', value: formatDuration(durationMs) },
        ...(resultChatId ? [{ label: 'JanitorAI chat', value: resultChatId }] : []),
        ...(resultMessageId ? [{ label: 'JanitorAI message', value: resultMessageId }] : []),
        ...(resultRole ? [{ label: 'Message role', value: resultRole === 'user' ? 'User' : 'Character' }] : []),
        { label: 'Result', value: changed ? 'Message updated' : 'Text was already identical' },
        { label: 'Source', value: 'Live Edit in JaniTavern Extra' },
      ],
    });
    sendJson(res, 200, {
      ok: true,
      text: finalText,
      changed,
      chatId: resultChatId,
      messageId: resultMessageId,
      role: resultRole,
      alternativeIndex,
      durationMs,
    });
  } catch (err) {
    if (abort.signal.aborted || err?.name === 'AbortError') {
      onLog('info', 'Live Edit was cancelled.');
      onConsole({
        kind: 'notice',
        title: 'Live Edit cancelled',
        details: [{ label: 'Duration', value: formatDuration(Date.now() - startedAt) }],
      });
      return;
    }
    onLog('error', `Live Edit failed: ${err.message}`);
    onConsole({
      kind: 'error',
      title: 'Live Edit failed',
      error: err.message,
      details: [{ label: 'Duration', value: formatDuration(Date.now() - startedAt) }],
    });
    const payload = publicErrorPayload(err);
    sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
  }
}

async function handleMessageDelete(req, res, { target, runPageDelete, queue, onLog, onConsole }) {
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });
  const startedAt = Date.now();
  try {
    const args = { signal: abort.signal };
    if (target.chatId) args.chatId = target.chatId;
    if (target.messageId) args.messageId = target.messageId;
    if (target.role) args.role = target.role;
    if (typeof target.originalText === 'string' && target.originalText.length > 0) args.originalText = target.originalText;
    const result = await queue.run(() => runPageDelete(args), abort.signal);
    if (abort.signal.aborted) return;
    const chatId = result?.chatId == null ? target.chatId ?? null : String(result.chatId);
    const messageId = result?.messageId == null ? target.messageId ?? null : String(result.messageId);
    const durationMs = result?.durationMs ?? Date.now() - startedAt;
    const removedCount = Number.isInteger(result?.removedCount) ? result.removedCount : 1;
    const remainingCount = Number.isInteger(result?.remainingCount) ? result.remainingCount : null;
    onLog(
      'info',
      `Deleted JanitorAI user message ${messageId ?? 'unknown'} from SillyTavern${removedCount > 1 ? ` (${removedCount} messages removed)` : ''}${chatId ? ` (chat ${chatId})` : ''}.`,
    );
    onConsole({
      kind: 'delete',
      tone: 'ok',
      title: 'JanitorAI message deleted from SillyTavern',
      details: [
        { label: 'Duration', value: formatDuration(durationMs) },
        ...(chatId ? [{ label: 'JanitorAI chat', value: chatId }] : []),
        ...(messageId ? [{ label: 'JanitorAI message', value: messageId }] : []),
        { label: 'Removed', value: `${removedCount} message${removedCount === 1 ? '' : 's'}` },
        ...(remainingCount != null ? [{ label: 'Messages remaining', value: String(remainingCount) }] : []),
        { label: 'Source', value: 'Live Delete in JaniTavern Extra' },
      ],
    });
    sendJson(res, 200, {
      ok: true,
      chatId,
      messageId,
      role: 'user',
      removedCount,
      remainingCount,
      durationMs,
    });
  } catch (err) {
    if (abort.signal.aborted || err?.name === 'AbortError') {
      onLog('info', 'Live Delete was cancelled.');
      onConsole({
        kind: 'notice',
        title: 'Live Delete cancelled',
        details: [{ label: 'Duration', value: formatDuration(Date.now() - startedAt) }],
      });
      return;
    }
    onLog('error', `Live Delete failed: ${err.message}`);
    onConsole({
      kind: 'error',
      title: 'Live Delete failed',
      error: err.message,
      details: [{ label: 'Duration', value: formatDuration(Date.now() - startedAt) }],
    });
    const payload = publicErrorPayload(err);
    sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
  }
}

async function handleMessageFork(req, res, { target, runPageFork, queue, onLog, onConsole }) {
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });
  const startedAt = Date.now();
  try {
    const args = { signal: abort.signal };
    if (target.chatId) args.chatId = target.chatId;
    if (target.messageId) args.messageId = target.messageId;
    if (target.role) args.role = target.role;
    if (typeof target.originalText === 'string' && target.originalText.length > 0) args.originalText = target.originalText;
    const result = await queue.run(() => runPageFork(args), abort.signal);
    if (abort.signal.aborted) return;
    const chatId = result?.chatId == null ? target.chatId ?? null : String(result.chatId);
    const newChatId = result?.newChatId == null ? null : String(result.newChatId);
    const messageId = result?.messageId == null ? target.messageId ?? null : String(result.messageId);
    const role = result?.role === 'user' || result?.role === 'assistant' ? result.role : null;
    const durationMs = result?.durationMs ?? Date.now() - startedAt;
    onLog(
      'info',
      `Forked JanitorAI message ${messageId ?? 'unknown'} into a new chat from SillyTavern${newChatId ? ` (new chat ${newChatId})` : ''}.`,
    );
    onConsole({
      kind: 'fork',
      tone: 'ok',
      title: 'JanitorAI message forked into a new chat from SillyTavern',
      details: [
        { label: 'Duration', value: formatDuration(durationMs) },
        ...(chatId ? [{ label: 'Source JanitorAI chat', value: chatId }] : []),
        ...(newChatId ? [{ label: 'New JanitorAI chat', value: newChatId }] : []),
        ...(messageId ? [{ label: 'JanitorAI message', value: messageId }] : []),
        ...(role ? [{ label: 'Message role', value: role === 'user' ? 'User' : 'Character' }] : []),
        { label: 'Source', value: 'Live Fork in JaniTavern Extra' },
      ],
    });
    sendJson(res, 200, {
      ok: true,
      chatId,
      newChatId,
      messageId,
      role,
      durationMs,
    });
  } catch (err) {
    if (abort.signal.aborted || err?.name === 'AbortError') {
      onLog('info', 'Live Fork was cancelled.');
      onConsole({
        kind: 'notice',
        title: 'Live Fork cancelled',
        details: [{ label: 'Duration', value: formatDuration(Date.now() - startedAt) }],
      });
      return;
    }
    onLog('error', `Live Fork failed: ${err.message}`);
    onConsole({
      kind: 'error',
      title: 'Live Fork failed',
      error: err.message,
      details: [{ label: 'Duration', value: formatDuration(Date.now() - startedAt) }],
    });
    const payload = publicErrorPayload(err);
    sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
  }
}

async function handleSwipeNavigation(req, res, { direction, runPageSwipeNav, queue, onLog, onConsole }) {
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });
  const startedAt = Date.now();
  const directionLabel = direction === 'previous' ? 'previous' : 'next';
  const titleDirection = direction === 'previous' ? 'Previous' : 'Next';
  try {
    const result = await queue.run(() => runPageSwipeNav({ direction, signal: abort.signal }), abort.signal);
    if (abort.signal.aborted) return;
    const previousIndex = Number.isInteger(result?.previousIndex) ? result.previousIndex : null;
    const index = Number.isInteger(result?.index) ? result.index : null;
    const total = Number.isInteger(result?.total) ? result.total : null;
    const chatId = result?.chatId == null ? null : String(result.chatId);
    const durationMs = result?.durationMs ?? Date.now() - startedAt;
    const position = index != null && total != null ? `${index + 1} / ${total}` : null;
    const kind = result?.kind === 'greeting' ? 'greeting' : 'reply';
    const alternativeLabel = kind === 'greeting' ? 'greeting alternative' : 'reply alternative';
    onLog(
      'info',
      `Moved the open JanitorAI chat to the ${directionLabel} ${alternativeLabel}${position ? ` (${position})` : ''} from SillyTavern${chatId ? ` (chat ${chatId})` : ''}.`,
    );
    onConsole({
      kind: 'swipe-nav',
      tone: 'ok',
      title: `JanitorAI moved to the ${directionLabel} ${alternativeLabel}`,
      details: [
        { label: 'Direction', value: titleDirection },
        ...(position ? [{ label: 'Position', value: position }] : []),
        { label: 'Duration', value: formatDuration(durationMs) },
        ...(chatId ? [{ label: 'JanitorAI chat', value: chatId }] : []),
        { label: 'Source', value: 'Swipe arrows in JaniTavern Extra' },
      ],
    });
    sendJson(res, 200, {
      ok: true,
      direction,
      kind,
      previousIndex,
      index,
      total,
      chatId,
      durationMs,
    });
  } catch (err) {
    if (abort.signal.aborted || err?.name === 'AbortError') {
      onLog('info', 'Swipe navigation was cancelled.');
      onConsole({
        kind: 'notice',
        title: 'Swipe navigation cancelled',
        details: [{ label: 'Duration', value: formatDuration(Date.now() - startedAt) }],
      });
      return;
    }
    onLog('error', `Swipe navigation failed: ${err.message}`);
    onConsole({
      kind: 'error',
      title: 'Swipe navigation failed',
      error: err.message,
      details: [
        { label: 'Direction', value: titleDirection },
        { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
      ],
    });
    const payload = publicErrorPayload(err);
    sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
  }
}

async function handleHelper(req, res, { runHelper, queue, onLog, onConsole, onEffective }) {
  const body = await readJsonBody(req);
  const action = body.action === 'enhance' || body.action === 'write' ? body.action : null;
  const draft = typeof body.draft === 'string' ? body.draft : '';
  if (!action) {
    sendApiError(res, 400, '`action` must be "enhance" or "write".', { code: 'INVALID_HELPER_ACTION' });
    return;
  }
  if (!draft.trim()) {
    sendApiError(res, 400, 'Provide the message box text in `draft`.', { code: 'EMPTY_DRAFT' });
    return;
  }
  const actionLabel = action === 'enhance' ? 'Enhance my draft' : 'Write something for me';
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });
  const startedAt = Date.now();
  onConsole({
    kind: 'helper-prompt',
    title: `Helper request: ${actionLabel}`,
    prompt: draft,
    details: [
      { label: 'Channel', value: 'JanitorAI page helper' },
      { label: 'Action', value: actionLabel },
    ],
  });
  try {
    const result = await queue.run(() => runHelper({ action, draft, signal: abort.signal }), abort.signal);
    if (abort.signal.aborted) return;
    const text = typeof result?.text === 'string' ? result.text.trim() : '';
    if (!text) {
      throw new BridgeError('JanitorAI finished the helper but returned an empty message.', {
        code: 'EMPTY_HELPER_RESULT',
        status: 502,
      });
    }
    const generation = result.generation ?? null;
    const durationMs = result.durationMs ?? Date.now() - startedAt;
    onConsole({
      kind: 'helper-result',
      tone: 'ok',
      title: `Helper result kept: ${actionLabel}`,
      reply: text,
      details: [
        { label: 'Duration', value: formatDuration(durationMs) },
        { label: 'Action', value: actionLabel },
        ...(result.chatId ? [{ label: 'JanitorAI chat', value: String(result.chatId) }] : []),
        ...(result.personaName ? [{ label: 'Persona', value: String(result.personaName) }] : []),
        ...(generation
          ? [
              { label: 'Effective temperature', value: formatSetting(generation.temperature) },
              { label: 'Effective max tokens', value: formatSetting(generation.maxNewTokens) },
              {
                label: 'Effective response length',
                value: formatResponseLength(
                  typeof generation.shortResponses === 'boolean' ? generation.shortResponses : null,
                ),
              },
              { label: 'Context limit', value: formatSetting(generation.contextLength) },
              { label: 'Settings source', value: 'Open JanitorAI page at generation time' },
            ]
          : [{ label: 'Settings source', value: 'JanitorAI page (settings unavailable)' }]),
        { label: 'Keep', value: 'Clicked; result read from the JanitorAI composer' },
      ],
    });
    if (
      generation &&
      (generation.temperature != null ||
        generation.maxNewTokens != null ||
        typeof generation.shortResponses === 'boolean')
    ) {
      onEffective({
        channel: 'helper',
        temperature: generation.temperature,
        maxNewTokens: generation.maxNewTokens,
        shortResponses: typeof generation.shortResponses === 'boolean' ? generation.shortResponses : null,
        contextLength: generation.contextLength,
        profile: null,
        sources: {
          temperature: 'janitorai-page',
          maxNewTokens: 'janitorai-page',
          shortResponses: 'janitorai-page',
          contextLength: 'janitorai-page',
        },
        requestOverrides: null,
      });
    }
    onLog('info', `Helper "${actionLabel}" returned ${text.length} chars from JanitorAI${result.chatId ? ` (chat ${result.chatId})` : ''}.`);
    sendJson(res, 200, {
      ok: true,
      action,
      text,
      chatId: result.chatId ?? null,
      generation: generation
        ? {
            temperature: generation.temperature ?? null,
            maxNewTokens: generation.maxNewTokens ?? null,
            shortResponses: typeof generation.shortResponses === 'boolean' ? generation.shortResponses : null,
            contextLength: generation.contextLength ?? null,
          }
        : null,
      durationMs,
    });
  } catch (err) {
    if (abort.signal.aborted || err?.name === 'AbortError') {
      onLog('info', `Helper "${actionLabel}" was cancelled.`);
      onConsole({
        kind: 'notice',
        title: `Helper cancelled: ${actionLabel}`,
        details: [{ label: 'Action', value: actionLabel }],
      });
      return;
    }
    onLog('error', `Helper "${actionLabel}" failed: ${err.message}`);
    onConsole({
      kind: 'error',
      title: `Helper failed: ${actionLabel}`,
      error: err.message,
      details: [
        { label: 'Action', value: actionLabel },
        { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
      ],
    });
    const payload = publicErrorPayload(err);
    sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
  }
}

async function handleChatCompletions(req, res, { bridge, queue, getSettings, onLog, onConsole, onEffective, runPageChat, openChatState }) {
  const body = await readJsonBody(req);
  if (!Array.isArray(body.messages)) {
    sendApiError(res, 400, '`messages` must be an array.');
    return;
  }
  const settings = getSettings();
  const sendWholePrompt = settings.sendWholePrompt === true;
  const shortResponses = typeof settings.shortResponses === 'boolean' ? settings.shortResponses : undefined;
  const sendInOpenChat = settings.sendNewChat === false;
  const regenerate = sendInOpenChat && consumeRegenerateArm(openChatState);
  const continueReply = sendInOpenChat && !regenerate && consumeContinueArm(openChatState);
  if (!sendInOpenChat && openChatState) {
    openChatState.regenerateArmedAt = 0;
    openChatState.continueArmedAt = 0;
  }
  const prompt = sendWholePrompt ? buildWholePrompt(body.messages) : extractPrompt(body.messages);
  if (!prompt && !regenerate && !continueReply) {
    sendApiError(
      res,
      400,
      sendWholePrompt
        ? 'No message with text content was found in `messages`.'
        : 'No user message with text content was found in `messages`.',
    );
    return;
  }

  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });

  const stream = body.stream === true;
  const model = typeof body.model === 'string' && body.model ? body.model : MODEL_ID;
  if (sendInOpenChat && typeof runPageChat !== 'function') {
    sendApiError(res, 503, 'Open-chat mode is not available. Turn on "Start a new JanitorAI chat for every prompt" in Settings, or restart JaniTavern.', {
      type: 'bridge_error',
      code: 'PAGE_CHAT_UNAVAILABLE',
    });
    return;
  }
  const generate = (args) => {
    if (!sendInOpenChat) return bridge.generate(args);
    return runPageChat({ ...args, regenerate, continue: continueReply });
  };
  const overrides = {};
  if (settings.syncGenerationSettings) {
    if (typeof body.temperature === 'number') overrides.temperature = body.temperature;
    if (typeof body.max_tokens === 'number' && body.max_tokens > 0) overrides.maxNewTokens = body.max_tokens;
  }

  const completionId = `chatcmpl-${randomUUID().replaceAll('-', '')}`;
  const created = Math.floor(Date.now() / 1000);
  const startedAt = Date.now();
  onConsole({
    kind: 'prompt',
    title: continueReply
      ? 'Continue requested in JanitorAI'
      : regenerate
        ? 'Swipe requested in JanitorAI'
        : 'Prompt sent to JanitorAI',
    prompt: continueReply
      ? 'Continue the last JanitorAI reply in the open chat'
      : prompt
        || (regenerate
          ? 'Regenerate the last JanitorAI reply in the open chat'
          : ''),
    details: [
      { label: 'Channel', value: 'SillyTavern chat completion' },
      {
        label: 'Chat mode',
        value: sendInOpenChat
          ? continueReply
            ? 'Continue the last reply in the open JanitorAI chat'
            : regenerate
              ? 'Regenerate the last reply in the open JanitorAI chat'
              : 'Send in the open JanitorAI chat'
          : 'Start a new JanitorAI chat',
      },
      { label: 'Prompt mode', value: sendWholePrompt ? 'Whole SillyTavern prompt' : 'Latest message' },
      { label: 'Model', value: model },
      { label: 'Response mode', value: stream ? 'streamed' : 'complete' },
      { label: 'Messages in request', value: summarizeRoles(body.messages) },
      { label: 'Requested settings', value: formatRequested(overrides.temperature, overrides.maxNewTokens, shortResponses) },
    ],
  });

  if (stream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    writeEvent(res, {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    });
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, 10000);
    let sawDelta = false;
    const sendDelta = (text) => {
      if (!text || res.writableEnded) return;
      sawDelta = true;
      writeEvent(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      });
    };
    try {
      const result = await queue.run(
        () => generate({ prompt, signal: abort.signal, overrides, onDelta: sendDelta }),
        abort.signal,
      );
      if (abort.signal.aborted) return;
      const details = [
        { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
        { label: 'Finish reason', value: result.finishReason },
        ...(result.chatId ? [{ label: 'JanitorAI chat', value: String(result.chatId) }] : []),
        ...(result.characterName ? [{ label: 'Bot', value: String(result.characterName) }] : []),
        ...(result.personaName ? [{ label: 'Persona', value: String(result.personaName) }] : []),
        ...generationDetails(result.generation),
        ...(result.generationRequestId ? [{ label: 'Generation request', value: String(result.generationRequestId) }] : []),
        ...(result.modelVersion ? [{ label: 'Model version', value: String(result.modelVersion) }] : []),
      ];
      onConsole({
        kind: 'reply',
        tone: 'ok',
        title: `JanitorAI reply${result.characterName ? ` from ${result.characterName}` : ''}`,
        reply: result.content,
        ...(result.thinking ? { thinking: result.thinking } : {}),
        details,
      });
      recordEffectiveFromResult(result, 'chat', onEffective);
      if (!sawDelta) {
        for (const piece of splitForStream(result.content)) sendDelta(piece);
      }
      writeEvent(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }],
      });
      if (body.stream_options?.include_usage) {
        writeEvent(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage: usageFor(prompt, result.content),
        });
      }
      writeEvent(res, '[DONE]');
    } catch (err) {
      if (abort.signal.aborted) {
        onLog('info', 'Client disconnected; generation aborted.');
        onConsole({
          kind: 'notice',
          title: 'Generation cancelled',
          details: [
            { label: 'Channel', value: 'SillyTavern chat completion' },
            { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
          ],
        });
      } else {
        onLog('error', `Generation failed: ${err.message}`);
        onConsole({
          kind: 'error',
          title: 'Generation failed',
          error: err.message,
          details: [
            { label: 'Channel', value: 'SillyTavern chat completion' },
            { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
          ],
        });
        writeEvent(res, { error: publicErrorPayload(err) });
        writeEvent(res, '[DONE]');
      }
    } finally {
      clearInterval(keepalive);
      if (!res.writableEnded) res.end();
    }
    return;
  }

  try {
    const result = await queue.run(
      () => generate({ prompt, signal: abort.signal, overrides }),
      abort.signal,
    );
    if (abort.signal.aborted) return;
    const details = [
      { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
      { label: 'Finish reason', value: result.finishReason },
      ...(result.chatId ? [{ label: 'JanitorAI chat', value: String(result.chatId) }] : []),
      ...(result.characterName ? [{ label: 'Bot', value: String(result.characterName) }] : []),
      ...(result.personaName ? [{ label: 'Persona', value: String(result.personaName) }] : []),
      ...generationDetails(result.generation),
      ...(result.generationRequestId ? [{ label: 'Generation request', value: String(result.generationRequestId) }] : []),
      ...(result.modelVersion ? [{ label: 'Model version', value: String(result.modelVersion) }] : []),
    ];
    onConsole({
      kind: 'reply',
      tone: 'ok',
      title: `JanitorAI reply${result.characterName ? ` from ${result.characterName}` : ''}`,
      reply: result.content,
      ...(result.thinking ? { thinking: result.thinking } : {}),
      details,
    });
    recordEffectiveFromResult(result, 'chat', onEffective);
    sendJson(res, 200, {
      id: completionId,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: result.content },
          finish_reason: result.finishReason,
        },
      ],
      usage: usageFor(prompt, result.content),
    });
  } catch (err) {
    if (abort.signal.aborted) {
      onConsole({
        kind: 'notice',
        title: 'Generation cancelled',
        details: [
          { label: 'Channel', value: 'SillyTavern chat completion' },
          { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
        ],
      });
      return;
    }
    onLog('error', `Generation failed: ${err.message}`);
    onConsole({
      kind: 'error',
      title: 'Generation failed',
      error: err.message,
      details: [
        { label: 'Channel', value: 'SillyTavern chat completion' },
        { label: 'Duration', value: formatDuration(Date.now() - startedAt) },
      ],
    });
    const payload = publicErrorPayload(err);
    sendApiError(res, errorStatus(err), payload.message, { type: payload.type, code: payload.code });
  }
}

function usageFor(prompt, content) {
  const promptTokens = estimateTokens(prompt);
  const completionTokens = estimateTokens(content);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}
