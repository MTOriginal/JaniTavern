import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { SerialQueue } from '../lib/queue.js';
import { JanitorError } from '../janitor/client.js';
import { BridgeError } from '../bridge.js';

const MODEL_ID = 'janitorai';
const MAX_BODY_BYTES = 4 * 1024 * 1024;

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

function generationSettingsPayload(settings) {
  const generation = settings.janitorConfig?.generation_settings ?? {};
  return {
    ok: true,
    syncGenerationSettings: Boolean(settings.syncGenerationSettings),
    temperature: typeof generation.temperature === 'number' ? generation.temperature : null,
    maxNewTokens: typeof generation.max_new_token === 'number' ? generation.max_new_token : null,
  };
}

export function createOpenAiServer({ bridge, getSettings, updateSettings = null, queue = new SerialQueue(), onLog = () => {} }) {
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

      if (url.pathname === '/jani/generation-settings') {
        const current = getSettings();
        const local = isLoopbackRemote(req) && hasLocalOrigin(req);
        if (!local && !(current.apiKey && isAuthorized(req, current.apiKey))) {
          sendApiError(res, 403, 'Generation settings can only be changed from SillyTavern on this computer.', { code: 'LOCAL_ONLY' });
          return;
        }
        if (req.method === 'GET') {
          sendJson(res, 200, generationSettingsPayload(current));
          return;
        }
        if (req.method !== 'POST') {
          sendApiError(res, 405, `Method ${req.method} is not allowed for /jani/generation-settings.`, { code: 'method_not_allowed' });
          return;
        }
        const body = await readJsonBody(req);
        const temperature = typeof body.temperature === 'number' && Number.isFinite(body.temperature) ? body.temperature : undefined;
        const maxTokens = typeof body.maxTokens === 'number' && Number.isInteger(body.maxTokens) ? body.maxTokens : undefined;
        if (temperature === undefined && maxTokens === undefined) {
          sendApiError(res, 400, 'Provide a numeric temperature or a whole-number maxTokens.', { code: 'INVALID_SETTINGS' });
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
          janitorConfig: {
            generation_settings: {
              ...(temperature !== undefined ? { temperature } : {}),
              ...(maxTokens !== undefined ? { max_new_token: maxTokens } : {}),
            },
          },
        });
        onLog('info', `Generation settings updated from SillyTavern (temperature=${temperature ?? 'unchanged'}, max_tokens=${maxTokens ?? 'unchanged'}).`);
        sendJson(res, 200, generationSettingsPayload(next));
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
        await handleChatCompletions(req, res, { bridge, queue, getSettings, onLog });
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

async function handleChatCompletions(req, res, { bridge, queue, getSettings, onLog }) {
  const body = await readJsonBody(req);
  if (!Array.isArray(body.messages)) {
    sendApiError(res, 400, '`messages` must be an array.');
    return;
  }
  const prompt = extractPrompt(body.messages);
  if (!prompt) {
    sendApiError(res, 400, 'No user message with text content was found in `messages`.');
    return;
  }

  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });

  const stream = body.stream === true;
  const model = typeof body.model === 'string' && body.model ? body.model : MODEL_ID;
  const settings = getSettings();
  const overrides = {};
  if (settings.syncGenerationSettings) {
    if (typeof body.temperature === 'number') overrides.temperature = body.temperature;
    if (typeof body.max_tokens === 'number' && body.max_tokens > 0) overrides.maxNewTokens = body.max_tokens;
  }

  const completionId = `chatcmpl-${randomUUID().replaceAll('-', '')}`;
  const created = Math.floor(Date.now() / 1000);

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
        () => bridge.generate({ prompt, signal: abort.signal, overrides, onDelta: sendDelta }),
        abort.signal,
      );
      if (abort.signal.aborted) return;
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
      } else {
        onLog('error', `Generation failed: ${err.message}`);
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
      () => bridge.generate({ prompt, signal: abort.signal, overrides }),
      abort.signal,
    );
    if (abort.signal.aborted) return;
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
    if (abort.signal.aborted) return;
    onLog('error', `Generation failed: ${err.message}`);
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
