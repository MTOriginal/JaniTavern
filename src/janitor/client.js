import { randomUUID } from 'node:crypto';
import {
  APP_VERSION,
  GENERATE_URL,
  HAMPTER_BASE,
  ORIGIN,
  SUPABASE_ANON_KEY,
} from './constants.js';
import { parseSse } from '../lib/sse.js';

export class JanitorError extends Error {
  constructor(message, { status, code, retryable, body } = {}) {
    super(message);
    this.name = 'JanitorError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.body = body;
  }
}

function errorMessageFromBody(text, fallback) {
  if (!text) return fallback;
  try {
    const json = JSON.parse(text);
    if (typeof json === 'string') return json;
    const message = json.message ?? json.error_description ?? json.error ?? json.msg;
    if (typeof message === 'string' && message) return message;
  } catch {
    // Plain-text error bodies are already readable enough.
  }
  return text.slice(0, 500) || fallback;
}

function asList(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.personas)) return value.personas;
  if (Array.isArray(value?.data)) return value.data;
  return [];
}

/**
 * Thin client over JanitorAI's own web endpoints. Transport is injected
 * (`fetch`) so the Electron session, or a plain fetch in tests, can drive it.
 */
export class JanitorClient {
  constructor({ fetch, getSession, onLog }) {
    if (typeof fetch !== 'function') throw new TypeError('JanitorClient needs a fetch implementation');
    if (typeof getSession !== 'function') throw new TypeError('JanitorClient needs a getSession provider');
    this.fetch = fetch;
    this.getSession = getSession;
    this.onLog = onLog ?? (() => {});
  }

  async session() {
    const session = await this.getSession();
    if (!session?.accessToken) {
      throw new JanitorError('Not signed in to JanitorAI. Sign in through the JanitorAI window first.', { code: 'NOT_AUTHENTICATED' });
    }
    return session;
  }

  buildHeaders(session, extra = {}) {
    return {
      accept: 'application/json, text/plain, */*',
      apikey: SUPABASE_ANON_KEY,
      authorization: `Bearer ${session.accessToken}`,
      origin: ORIGIN,
      referer: `${ORIGIN}/`,
      ...extra,
    };
  }

  async request(method, path, { body, query } = {}) {
    const session = await this.session();
    const url = new URL(`${HAMPTER_BASE}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value != null) url.searchParams.set(key, String(value));
      }
    }
    const headers = this.buildHeaders(session);
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    this.onLog('debug', `janitor ${method} ${url.pathname}${url.search}`);
    let res;
    try {
      res = await this.fetch(url.toString(), { method, headers, body: payload });
    } catch (err) {
      throw new JanitorError(`JanitorAI request failed: ${err.message}`, { code: 'NETWORK' });
    }
    const text = await res.text();
    if (!res.ok) {
      let parsed;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      throw new JanitorError(errorMessageFromBody(text, `JanitorAI returned ${res.status}`), {
        status: res.status,
        code: parsed?.code ?? parsed?.error_code ?? parsed?.error ?? `HTTP_${res.status}`,
        body: parsed ?? text,
      });
    }
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getProfile() {
    return this.request('GET', '/profiles/mine');
  }

  async getPersonas() {
    return asList(await this.request('GET', '/personas/mine'));
  }

  async getApiSettings() {
    return this.request('GET', '/api-settings');
  }

  async updateApiSettings(patch) {
    return this.request('PATCH', '/api-settings', { body: patch });
  }

  async getChat(chatId) {
    return this.request('GET', `/chats/${encodeURIComponent(String(chatId))}`);
  }

  async listOwnedCharacters({ page = 1 } = {}) {
    return this.request('GET', '/characters/v2/mine', { query: { page } });
  }

  async getFavoriteCharacters() {
    return this.request('GET', '/favorites/myfavorites');
  }

  async getChatCharacters({ page, pageSize, sortBy = 'latest', includePublishedCount = true } = {}) {
    const query = {};
    if (page != null) query.page = page;
    if (pageSize != null) query.pageSize = pageSize;
    if (sortBy) query.sortBy = sortBy;
    if (includePublishedCount) query.includePublishedCount = true;
    return this.request('GET', '/chats/character-chats', {
      query: Object.keys(query).length ? query : undefined,
    });
  }

  async listCharacterChats(characterId, { page = 1, pageSize = 30, sortDirection = 'desc' } = {}) {
    return this.request('GET', `/chats/character/${encodeURIComponent(String(characterId))}/chats`, {
      query: { page, pageSize, sortDirection },
    });
  }

  async getCharacter(characterId) {
    return this.request('GET', `/characters/${encodeURIComponent(String(characterId))}`);
  }

  async createChat(characterId, { personaId } = {}) {
    const body = { character_id: characterId };
    if (personaId && personaId !== 'profile') body.persona_id = personaId;
    return this.request('POST', '/chats', { body });
  }

  async saveMessage(chatId, message) {
    const result = await this.request('POST', `/chats/${encodeURIComponent(String(chatId))}/messages`, {
      body: message,
    });
    return Array.isArray(result) ? result[0] : result;
  }

  /**
   * Streams a generation from POST /generateAlpha. Yields
   * `{ type: 'content' | 'thinking' | 'finish', ... }` events.
   */
  async *streamGenerate({ body, signal }) {
    const session = await this.session();
    const headers = {
      accept: 'text/event-stream',
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
      'x-request-id': `req_${randomUUID()}`,
      'x-app-version': APP_VERSION,
      origin: ORIGIN,
      referer: `${ORIGIN}/`,
    };
    this.onLog('debug', 'janitor POST /generateAlpha');
    let res;
    try {
      res = await this.fetch(GENERATE_URL, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      throw new JanitorError(`JanitorAI generation request failed: ${err.message}`, { code: 'NETWORK' });
    }

    if (!res.ok) {
      const text = await res.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const code = res.headers?.get?.('x-error-code') ?? parsed?.code ?? parsed?.error_code;
      const message = errorMessageFromBody(text, `JanitorAI generation failed (${res.status})`);
      throw new JanitorError(message, {
        status: res.status,
        code: code ?? `HTTP_${res.status}`,
        retryable: res.headers?.get?.('x-error-retryable') === 'true',
        body: parsed ?? text,
      });
    }
    if (!res.body) {
      throw new JanitorError('JanitorAI returned an empty stream.', { code: 'EMPTY_STREAM' });
    }

    const generationRequestId = res.headers?.get?.('x-generation-request-id') ?? null;
    const modelVersion = res.headers?.get?.('x-model-version') ?? null;
    if (generationRequestId || modelVersion) {
      yield { type: 'meta', generationRequestId, modelVersion };
    }

    for await (const { event, data } of parseSse(res.body)) {
      if (event === 'error') {
        let payload;
        try {
          payload = JSON.parse(data);
        } catch {
          payload = undefined;
        }
        throw new JanitorError(payload?.message || data || 'JanitorAI stream error', {
          code: payload?.code,
          retryable: payload?.retryable,
          body: payload ?? data,
        });
      }
      if (event === 'usage_budget' || event === 'debug') continue;
      const trimmed = data.trim();
      if (!trimmed) continue;
      if (trimmed === '[DONE]') return;

      let chunk;
      try {
        chunk = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const delta = interpretChunk(chunk);
      if (delta.error) throw delta.error;
      if (delta.thinking) yield { type: 'thinking', text: delta.thinking };
      if (delta.content) yield { type: 'content', text: delta.content };
      if (delta.finishReason) yield { type: 'finish', reason: delta.finishReason };
    }
  }
}

function interpretChunk(chunk) {
  const result = { content: '', thinking: '', finishReason: null, error: null };
  if (!chunk || typeof chunk !== 'object') return result;

  if (chunk.error && (typeof chunk.error === 'string' || typeof chunk.error === 'object')) {
    const err = chunk.error;
    result.error = new JanitorError(
      typeof err === 'string' ? err : err.message || 'JanitorAI returned an error',
      { code: typeof err === 'object' ? err.code ?? err.type ?? err.error_code : undefined },
    );
    return result;
  }
  if (chunk.type === 'error') {
    result.error = new JanitorError(chunk.message || 'JanitorAI returned an error', { code: chunk.code });
    return result;
  }

  if (Array.isArray(chunk.choices)) {
    for (const choice of chunk.choices) {
      const delta = choice?.delta ?? choice?.message ?? {};
      const content = delta.content ?? (typeof delta.text === 'string' ? delta.text : undefined);
      if (typeof content === 'string') result.content += content;
      const thinking = delta.thinking ?? delta.reasoning_content ?? delta.reasoning;
      if (typeof thinking === 'string') result.thinking += thinking;
      if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
        result.finishReason = choice.finish_reason;
      }
    }
    return result;
  }

  // Claude-style streaming events that the JanitorAI client also accepts.
  if (chunk.type === 'content_block_delta' || typeof chunk.delta === 'object') {
    const delta = chunk.delta ?? {};
    if (typeof delta.text === 'string') result.content += delta.text;
    if (typeof delta.thinking === 'string') result.thinking += delta.thinking;
  } else if (chunk.type === 'message_delta' && typeof chunk.delta?.stop_reason === 'string') {
    result.finishReason = chunk.delta.stop_reason;
  } else if (chunk.type === 'message_stop') {
    result.finishReason = 'stop';
  }
  return result;
}
