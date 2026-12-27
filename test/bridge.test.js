import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, BridgeError } from '../src/bridge.js';
import { JanitorError, JanitorClient } from '../src/janitor/client.js';

function sseResponse(events, headers = {}) {
  const body = events.map(({ event, data }) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
}

test('JanitorClient.streamGenerate yields generation metadata from response headers', async () => {
  const client = new JanitorClient({
    getSession: async () => ({ accessToken: 'tok' }),
    fetch: async () => sseResponse([{ data: '[DONE]' }], {
      'x-generation-request-id': 'req_abc123',
      'x-model-version': 'v2',
    }),
  });
  const events = [];
  for await (const event of client.streamGenerate({ body: {} })) events.push(event);
  assert.deepEqual(events, [{ type: 'meta', generationRequestId: 'req_abc123', modelVersion: 'v2' }]);
});

test('JanitorClient.streamGenerate yields content, thinking, finish and stops on [DONE]', async () => {
  const calls = [];
  const client = new JanitorClient({
    getSession: async () => ({ accessToken: 'tok-123', userId: 'user-1' }),
    fetch: async (url, init) => {
      calls.push({ url, init });
      return sseResponse([
        { data: { choices: [{ delta: { thinking: 'Hmm.' } }] } },
        { data: { choices: [{ delta: { content: 'Hello' } }] } },
        { data: { choices: [{ delta: { content: ' world', thinking: null } }] } },
        { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } },
        { data: '[DONE]' },
      ]);
    },
  });

  const events = [];
  for await (const event of client.streamGenerate({ body: { generateMode: 'NEW' } })) events.push(event);

  assert.deepEqual(events, [
    { type: 'thinking', text: 'Hmm.' },
    { type: 'content', text: 'Hello' },
    { type: 'content', text: ' world' },
    { type: 'finish', reason: 'stop' },
  ]);
  assert.equal(calls[0].url, 'https://janitorai.com/generateAlpha');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok-123');
  assert.equal(calls[0].init.headers.accept, 'text/event-stream');
  assert.equal(calls[0].init.headers['x-app-version'], '10.0.0.264');
  assert.match(calls[0].init.headers['x-request-id'], /^req_[0-9a-f-]{36}$/);
  assert.equal(calls[0].init.body, JSON.stringify({ generateMode: 'NEW' }));
});

test('JanitorClient.streamGenerate understands Claude-style deltas and error events', async () => {
  const client = new JanitorClient({
    getSession: async () => ({ accessToken: 'tok' }),
    fetch: async () => sseResponse([
      { data: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } },
      { data: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'why' } } },
      { data: { type: 'message_stop' } },
    ]),
  });
  const events = [];
  for await (const event of client.streamGenerate({ body: {} })) events.push(event);
  assert.deepEqual(events, [
    { type: 'content', text: 'Hi' },
    { type: 'thinking', text: 'why' },
    { type: 'finish', reason: 'stop' },
  ]);

  const failing = new JanitorClient({
    getSession: async () => ({ accessToken: 'tok' }),
    fetch: async () => sseResponse([{ event: 'error', data: { message: 'Out of credits', code: 'BUDGET', retryable: false } }]),
  });
  await assert.rejects(async () => {
    for await (const _event of failing.streamGenerate({ body: {} })) { /* consume */ }
  }, (err) => err instanceof JanitorError && err.message === 'Out of credits' && err.code === 'BUDGET');
});

test('JanitorClient uses hampter REST paths with auth headers and surfaces errors', async () => {
  const calls = [];
  const client = new JanitorClient({
    getSession: async () => ({ accessToken: 'tok-abc' }),
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.includes('/chats/bad/messages')) {
        return new Response(JSON.stringify({ message: 'Message blocked' }), { status: 400 });
      }
      if (url.endsWith('/chats')) return new Response(JSON.stringify({ id: 'chat-9' }), { status: 201 });
      if (url.endsWith('/chats/chat-9')) return new Response(JSON.stringify({ chat: { id: 'chat-9' } }), { status: 200 });
      if (url.endsWith('/profiles/mine')) return new Response(JSON.stringify({ id: 'u1', name: 'Sam' }), { status: 200 });
      if (url.endsWith('/personas/mine')) return new Response(JSON.stringify({ personas: [{ id: 'p1', name: 'Kit' }] }), { status: 200 });
      return new Response('', { status: 200 });
    },
  });

  assert.equal((await client.getProfile()).name, 'Sam');
  assert.deepEqual(await client.getPersonas(), [{ id: 'p1', name: 'Kit' }]);
  assert.equal((await client.createChat('char-7')).id, 'chat-9');
  assert.equal((await client.getChat('chat-9')).chat.id, 'chat-9');
  assert.equal(await client.saveMessage('chat-9', { message: 'hi' }), undefined);
  assert.equal(await client.updateApiSettings({ generation_settings: { temperature: 0.5 } }), undefined);

  const byPath = Object.fromEntries(calls.map((c) => [new URL(c.url).pathname, c]));
  assert.equal(new URL(calls[0].url).origin, 'https://janitorai.com');
  assert.equal(byPath['/hampter/profiles/mine'].init.headers.authorization, 'Bearer tok-abc');
  assert.ok(byPath['/hampter/profiles/mine'].init.headers.apikey.startsWith('eyJ'));
  assert.equal(byPath['/hampter/chats'].init.method, 'POST');
  assert.equal(byPath['/hampter/chats'].init.body, JSON.stringify({ character_id: 'char-7' }));
  assert.equal(byPath['/hampter/chats/chat-9/messages'].init.body, JSON.stringify({ message: 'hi' }));
  assert.equal(byPath['/hampter/api-settings'].init.method, 'PATCH');
  assert.equal(
    byPath['/hampter/api-settings'].init.body,
    JSON.stringify({ generation_settings: { temperature: 0.5 } }),
  );

  await assert.rejects(client.saveMessage('bad', {}), (err) => err instanceof JanitorError && err.status === 400 && err.message === 'Message blocked');

  const anonymous = new JanitorClient({ getSession: async () => null, fetch: async () => { throw new Error('should not call'); } });
  await assert.rejects(anonymous.getProfile(), (err) => err.code === 'NOT_AUTHENTICATED');
});

function fakeClient(overrides = {}) {
  const calls = [];
  const base = {
    async getProfile() {
      calls.push({ name: 'getProfile' });
      return { id: 'user-1', name: 'Sam', user_name: 'sam' };
    },
    async getPersonas() {
      calls.push({ name: 'getPersonas' });
      return [{ id: 'persona-1', name: 'Kit', appearance: 'violet hair' }];
    },
    async createChat(characterId, opts) {
      calls.push({ name: 'createChat', characterId, opts });
      return { id: 'new-chat', character_id: characterId };
    },
    async getChat(chatId) {
      calls.push({ name: 'getChat', chatId });
      return {
        chat: { id: chatId, character_id: 'char-1', user_id: 'user-1', summary: '', persona_id: 'persona-1' },
        character: { id: 'char-1', name: 'Bob' },
        chatMessages: [
          { id: 'm0', chat_id: chatId, character_id: 'char-1', is_bot: true, is_main: true, message: 'Welcome {{user}}!', created_at: 't0' },
        ],
      };
    },
    async saveMessage(chatId, message) {
      calls.push({ name: 'saveMessage', chatId, message });
      return { ...message, id: `saved-${message.is_bot ? 'bot' : 'user'}` };
    },
    async *streamGenerate({ body }) {
      calls.push({ name: 'streamGenerate', body });
      yield { type: 'meta', generationRequestId: 'req_abc123', modelVersion: 'v2' };
      yield { type: 'thinking', text: 'Let me think.' };
      yield { type: 'content', text: 'Hello ' };
      yield { type: 'content', text: 'there.' };
      yield { type: 'finish', reason: 'stop' };
    },
    ...overrides,
  };
  return { client: base, calls };
}

test('Bridge creates a fresh chat, saves the prompt, generates, and saves the reply', async () => {
  const { client, calls } = fakeClient();
  const logs = [];
  const notifications = [];
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old-chat', characterId: 'char-1', characterName: 'Bob', personaId: 'persona-1' }),
    getConfig: () => ({ janitorConfig: { api: 'janitor', generation_settings: { temperature: 1, max_new_token: 0 } } }),
    onLog: (level, message) => logs.push(`${level}: ${message}`),
    onReplySaved: (info) => notifications.push({
      info,
      callsAtNotification: calls.map((call) => call.name),
    }),
  });

  const deltas = [];
  const result = await bridge.generate({ prompt: 'fresh prompt', onDelta: (text) => deltas.push(text) });
  assert.deepEqual(deltas, ['Hello ', 'there.']);
  assert.equal(result.content, 'Hello there.');
  assert.equal(result.thinking, 'Let me think.');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.chatId, 'new-chat');
  assert.equal(result.characterName, 'Bob');

  assert.deepEqual(calls.map((c) => c.name), [
    'getProfile', 'getPersonas', 'createChat', 'getChat', 'saveMessage', 'streamGenerate', 'saveMessage',
  ]);
  assert.deepEqual(calls[2], { name: 'createChat', characterId: 'char-1', opts: { personaId: 'persona-1' } });
  assert.equal(calls[3].chatId, 'new-chat');

  const savedQuestion = calls[4];
  assert.equal(savedQuestion.chatId, 'new-chat');
  assert.equal(savedQuestion.message.is_bot, false);
  assert.equal(savedQuestion.message.is_main, true);
  assert.equal(savedQuestion.message.message, 'fresh prompt');
  assert.equal(savedQuestion.message.metadata.persona_id, 'persona-1');
  assert.equal(savedQuestion.message.metadata.persona_name, 'Kit');
  assert.equal(savedQuestion.message.chat_id, 'new-chat');
  assert.equal(savedQuestion.message.created_at, undefined);
  assert.equal(savedQuestion.message.character_id, 'char-1');

  const generateBody = calls[5].body;
  assert.equal(generateBody.generateMode, 'NEW');
  assert.equal(generateBody.chat.id, 'new-chat');
  assert.equal(generateBody.chatMessages.length, 2);
  assert.equal(generateBody.chatMessages[0].message, 'Welcome Kit!');
  assert.equal(generateBody.chatMessages[1].message, 'fresh prompt');
  assert.equal(generateBody.chatMessages[1].id, 'saved-user');
  assert.equal(generateBody.chatMessages[1].persona_id, 'persona-1');

  const savedBot = calls[6];
  assert.equal(savedBot.chatId, 'new-chat');
  assert.equal(savedBot.message.is_bot, true);
  assert.equal(savedBot.message.is_main, true);
  assert.equal(savedBot.message.message, 'Hello there.');
  assert.equal(savedBot.message.character_id, 'char-1');
  assert.equal(savedBot.message.rating, null);
  assert.deepEqual(savedBot.message.metadata, {
    generation_request_ids: ['req_abc123'],
    jllm_model_version: 'v2',
    jllm_model_request_id: 'req_abc123',
  });

  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].info, {
    chatId: 'new-chat',
    characterId: 'char-1',
    characterName: 'Bob',
    personaId: 'persona-1',
    messageCount: 3,
  });
  assert.equal(notifications[0].callsAtNotification.at(-1), 'saveMessage');
  assert.equal(calls.at(-1).message.is_bot, true);
});

test('Bridge reads the selected persona again for every request', async () => {
  const { client, calls } = fakeClient({
    async getPersonas() {
      calls.push({ name: 'getPersonas' });
      return [
        { id: 'persona-1', name: 'Kit' },
        { id: 'persona-2', name: 'Nino' },
      ];
    },
    async getChat(chatId) {
      calls.push({ name: 'getChat', chatId });
      const personaId = calls.filter((c) => c.name === 'getChat').length === 1 ? 'persona-2' : null;
      return {
        chat: { id: chatId, character_id: 'char-1', user_id: 'user-1', summary: '', persona_id: personaId },
        character: { id: 'char-1', name: 'Bob' },
        chatMessages: [],
      };
    },
  });
  const reported = [
    { resolved: true, personaId: 'persona-2' },
    { resolved: true, personaId: null },
  ];
  const seen = [];
  let create = 0;
  const originalCreate = client.createChat;
  client.createChat = async (characterId, opts) => {
    create += 1;
    return originalCreate(characterId, opts);
  };
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old-chat', characterId: 'char-1', characterName: 'Bob', personaId: 'persona-1' }),
    getConfig: () => ({ janitorConfig: {} }),
    resolvePersona: async (target) => {
      seen.push(target.personaId);
      return reported.shift();
    },
  });

  await bridge.generate({ prompt: 'first' });
  await bridge.generate({ prompt: 'second' });

  assert.deepEqual(seen, ['persona-1', 'persona-1']);
  const creates = calls.filter((c) => c.name === 'createChat');
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0].opts, { personaId: 'persona-2' });
  assert.deepEqual(creates[1].opts, { personaId: undefined });

  const saved = calls.filter((c) => c.name === 'saveMessage' && !c.message.is_bot);
  assert.equal(saved[0].message.metadata.persona_id, 'persona-2');
  assert.equal(saved[0].message.metadata.persona_name, 'Nino');
  assert.equal(saved[1].message.metadata.persona_id, null);
  assert.equal(create, 2);
});

test('Bridge falls back to the detected persona when the page cannot be read', async () => {
  const { client, calls } = fakeClient();
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old-chat', characterId: 'char-1', personaId: 'persona-1' }),
    getConfig: () => ({ janitorConfig: {} }),
    resolvePersona: async () => ({ resolved: false, personaId: 'persona-1' }),
  });
  await bridge.generate({ prompt: 'hi' });
  assert.deepEqual(calls.find((c) => c.name === 'createChat').opts, { personaId: 'persona-1' });
});

test('Bridge rejects empty prompts and missing targets before making JanitorAI calls', async () => {
  const { client, calls } = fakeClient();
  let target = null;
  const bridge = new Bridge({
    client,
    getTarget: () => target,
    getConfig: () => ({ janitorConfig: {} }),
  });

  await assert.rejects(bridge.generate({ prompt: '   ' }), (err) => err instanceof BridgeError && err.code === 'EMPTY_PROMPT');
  await assert.rejects(bridge.generate({ prompt: 'hi' }), (err) => err instanceof BridgeError && err.code === 'NO_TARGET' && err.status === 409);
  assert.equal(calls.length, 0);

  target = { characterId: 'char-1' };
  await bridge.generate({ prompt: 'hi' });
  const create = calls.find((c) => c.name === 'createChat');
  assert.deepEqual(create.opts, { personaId: undefined });
});

test('Bridge keeps the reply even when saving it to the chat fails, and applies overrides', async () => {
  const { client, calls } = fakeClient();
  let saves = 0;
  const originalSave = client.saveMessage;
  const originalGetChat = client.getChat;
  client.saveMessage = async (chatId, message) => {
    saves += 1;
    if (message.is_bot) throw new Error('save failed');
    return originalSave(chatId, message);
  };
  client.getChat = async (chatId) => {
    const view = await originalGetChat(chatId);
    return { ...view, chat: { ...view.chat, persona_id: 'profile' } };
  };
  const logs = [];
  const notifications = [];
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old', characterId: 'char-1', personaId: null }),
    getConfig: () => ({ janitorConfig: { api: 'janitor', generation_settings: { temperature: 1, max_new_token: 0 } } }),
    onLog: (level, message) => logs.push({ level, message }),
    onReplySaved: (info) => {
      notifications.push(info);
    },
  });

  const result = await bridge.generate({ prompt: 'hi', overrides: { temperature: 0.3, maxNewTokens: 256 } });
  assert.equal(result.content, 'Hello there.');
  const body = calls.find((c) => c.name === 'streamGenerate').body;
  assert.equal(body.userConfig.generation_settings.temperature, 0.3);
  assert.equal(body.userConfig.generation_settings.max_new_token, 256);
  assert.equal(body.userConfig.generation_settings.enable_short_responses, false);
  assert.equal(result.generation.temperature, 0.3);
  assert.equal(result.generation.maxNewTokens, 256);
  assert.equal(result.generation.shortResponses, false);
  assert.equal(result.generation.sources.temperature, 'sillytavern-request');
  assert.equal(result.generation.sources.shortResponses, 'janitavern-setting');
  assert.deepEqual(result.generation.profile, { temperature: 1, maxNewTokens: 0, shortResponses: false, contextLength: 9001 });
  assert.deepEqual(body.personas, undefined);
  assert.ok(logs.some((l) => l.level === 'warn' && /Could not save the bot reply/.test(l.message)));
  assert.equal(saves, 2);
  assert.deepEqual(notifications, [{
    chatId: 'new-chat',
    characterId: 'char-1',
    characterName: 'Bob',
    personaId: 'profile',
    messageCount: 2,
  }]);
});

test('Bridge still switches the JanitorAI page when generation is cancelled mid-stream', async () => {
  const { client, calls } = fakeClient({
    async *streamGenerate({ body }) {
      calls.push({ name: 'streamGenerate', body });
      yield { type: 'content', text: 'Partial reply' };
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    },
  });
  const notifications = [];
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old', characterId: 'char-1', characterName: 'Old name', personaId: 'persona-1' }),
    getConfig: () => ({ janitorConfig: {} }),
    onReplySaved: (info) => notifications.push(info),
  });

  await assert.rejects(bridge.generate({ prompt: 'hi' }), (err) => err.name === 'AbortError');
  assert.equal(calls.filter((c) => c.name === 'saveMessage' && c.message.is_bot).length, 0);
  assert.deepEqual(notifications, [{
    chatId: 'new-chat',
    characterId: 'char-1',
    characterName: 'Bob',
    personaId: 'persona-1',
    messageCount: 2,
  }]);
});

test('Bridge still notifies when the new chat cannot be loaded after creation', async () => {
  const { client } = fakeClient({
    async getChat() {
      throw new Error('Chat lookup failed');
    },
  });
  const notifications = [];
  const bridge = new Bridge({
    client,
    getTarget: () => ({
      chatId: 'old',
      characterId: 'char-2',
      characterName: 'Fallback Bot',
      personaId: 'persona-1',
    }),
    getConfig: () => ({ janitorConfig: {} }),
    onReplySaved: (info) => notifications.push(info),
  });

  await assert.rejects(bridge.generate({ prompt: 'hi' }), /Chat lookup failed/);
  assert.deepEqual(notifications, [{
    chatId: 'new-chat',
    characterId: 'char-2',
    characterName: 'Fallback Bot',
    personaId: 'persona-1',
    messageCount: 0,
  }]);
});

test('Bridge keeps the reply when switching the JanitorAI page fails', async () => {
  const { client } = fakeClient();
  const logs = [];
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old', characterId: 'char-1', personaId: 'persona-1' }),
    getConfig: () => ({ janitorConfig: { api: 'janitor', generation_settings: { temperature: 1, max_new_token: 0 } } }),
    onLog: (level, message) => logs.push({ level, message }),
    onReplySaved: () => {
      throw new Error('page is gone');
    },
  });

  const result = await bridge.generate({ prompt: 'hi' });
  assert.equal(result.content, 'Hello there.');
  assert.equal(result.chatId, 'new-chat');
  assert.ok(logs.some((l) => l.level === 'warn' && /Could not switch the JanitorAI page/.test(l.message)));
});

test('Bridge uses the live JanitorAI profile generation settings when SillyTavern sync is off', async () => {
  const { client, calls } = fakeClient({
    async getProfile() {
      return {
        id: 'user-1',
        name: 'Sam',
        user_name: 'sam',
        entitlements: ['premium_chat'],
        config: {
          api: 'janitor',
          llm_prompt: 'Live JanitorAI prompt',
          bad_words: ['badword'],
          reverseProxyKey: 'test-proxy-key',
          generation_settings: {
            temperature: 0.55,
            max_new_token: 777,
            context_length: 128000,
            top_p: 0.9,
            top_k: 42,
            frequency_penalty: 1.2,
          },
        },
      };
    },
  });
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old', characterId: 'char-1', personaId: 'persona-1' }),
    getConfig: () => ({
      syncGenerationSettings: false,
      janitorConfig: {
        api: 'janitor',
        llm_prompt: 'Local prompt',
        generation_settings: { temperature: 1, max_new_token: 0, top_p: 0.1 },
      },
    }),
  });

  const result = await bridge.generate({ prompt: 'hi' });
  const body = calls.find((c) => c.name === 'streamGenerate').body;
  assert.equal(body.userConfig.generation_settings.temperature, 0.55);
  assert.equal(body.userConfig.generation_settings.max_new_token, 777);
  assert.equal(body.userConfig.generation_settings.context_length, 128000);
  assert.equal(body.userConfig.generation_settings.top_p, 0.9);
  assert.equal(body.userConfig.generation_settings.top_k, 42);
  assert.equal(body.userConfig.generation_settings.frequency_penalty, 1.2);
  assert.equal(body.userConfig.generation_settings.enable_short_responses, false);
  assert.equal(body.userConfig.llm_prompt, 'Live JanitorAI prompt');
  assert.deepEqual(body.userConfig.bad_words, ['badword']);
  assert.deepEqual(result.generation, {
    temperature: 0.55,
    maxNewTokens: 777,
    shortResponses: false,
    contextLength: 45005,
    profile: { temperature: 0.55, maxNewTokens: 777, shortResponses: false, contextLength: 45005 },
    sources: {
      temperature: 'janitorai-profile',
      maxNewTokens: 'janitorai-profile',
      shortResponses: 'janitavern-setting',
      contextLength: 'janitorai-plan',
    },
    requestOverrides: { temperature: null, maxNewTokens: null },
    liveProfileConfig: true,
  });
});

test('Bridge layers synced SillyTavern values and request overrides over the live profile', async () => {
  const { client, calls } = fakeClient({
    async getProfile() {
      return {
        id: 'user-1',
        name: 'Sam',
        user_name: 'sam',
        config: {
          api: 'janitor',
          generation_settings: {
            temperature: 0.55,
            max_new_token: 777,
            context_length: 128000,
            top_k: 42,
          },
        },
      };
    },
  });
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old', characterId: 'char-1', personaId: 'persona-1' }),
    getConfig: () => ({
      syncGenerationSettings: true,
      janitorConfig: {
        generation_settings: { temperature: 0.2, max_new_token: 350, top_k: 5 },
      },
    }),
  });

  const synced = await bridge.generate({ prompt: 'first' });
  const firstBody = calls.filter((c) => c.name === 'streamGenerate')[0].body;
  assert.equal(firstBody.userConfig.generation_settings.temperature, 0.2);
  assert.equal(firstBody.userConfig.generation_settings.max_new_token, 350);
  assert.equal(firstBody.userConfig.generation_settings.top_k, 42);
  assert.equal(firstBody.userConfig.generation_settings.context_length, 128000);
  assert.equal(firstBody.userConfig.generation_settings.enable_short_responses, false);
  assert.deepEqual(synced.generation, {
    temperature: 0.2,
    maxNewTokens: 350,
    shortResponses: false,
    contextLength: 9001,
    profile: { temperature: 0.55, maxNewTokens: 777, shortResponses: false, contextLength: 9001 },
    sources: {
      temperature: 'sillytavern-sync',
      maxNewTokens: 'sillytavern-sync',
      shortResponses: 'janitavern-setting',
      contextLength: 'janitorai-plan',
    },
    requestOverrides: { temperature: null, maxNewTokens: null },
    liveProfileConfig: true,
  });

  const overridden = await bridge.generate({
    prompt: 'second',
    overrides: { temperature: 0.3, maxNewTokens: 120 },
  });
  const secondBody = calls.filter((c) => c.name === 'streamGenerate')[1].body;
  assert.equal(secondBody.userConfig.generation_settings.temperature, 0.3);
  assert.equal(secondBody.userConfig.generation_settings.max_new_token, 120);
  assert.equal(secondBody.userConfig.generation_settings.top_k, 42);
  assert.equal(secondBody.userConfig.generation_settings.enable_short_responses, false);
  assert.deepEqual(overridden.generation, {
    temperature: 0.3,
    maxNewTokens: 120,
    shortResponses: false,
    contextLength: 9001,
    profile: { temperature: 0.55, maxNewTokens: 777, shortResponses: false, contextLength: 9001 },
    sources: {
      temperature: 'sillytavern-request',
      maxNewTokens: 'sillytavern-request',
      shortResponses: 'janitavern-setting',
      contextLength: 'janitorai-plan',
    },
    requestOverrides: { temperature: 0.3, maxNewTokens: 120 },
    liveProfileConfig: true,
  });
});

test('Bridge applies the JaniTavern response length even when SillyTavern sync is off', async () => {
  const { client, calls } = fakeClient({
    async getProfile() {
      return {
        id: 'user-1',
        name: 'Sam',
        user_name: 'sam',
        config: {
          api: 'janitor',
          generation_settings: {
            temperature: 0.55,
            max_new_token: 777,
            enable_short_responses: false,
          },
        },
      };
    },
  });
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old', characterId: 'char-1', personaId: 'persona-1' }),
    getConfig: () => ({
      syncGenerationSettings: false,
      shortResponses: true,
      janitorConfig: {
        api: 'janitor',
        generation_settings: { temperature: 1, max_new_token: 0, enable_short_responses: false },
      },
    }),
  });

  const result = await bridge.generate({ prompt: 'hi' });
  const body = calls.find((c) => c.name === 'streamGenerate').body;
  assert.equal(body.userConfig.generation_settings.enable_short_responses, true);
  assert.equal(result.generation.shortResponses, true);
  assert.equal(result.generation.sources.shortResponses, 'janitavern-setting');
  assert.equal(result.generation.profile.shortResponses, false);
});

test('Bridge sends Standard response length over a live Shorter profile value', async () => {
  const { client, calls } = fakeClient({
    async getProfile() {
      return {
        id: 'user-1',
        name: 'Sam',
        user_name: 'sam',
        config: {
          api: 'janitor',
          generation_settings: { temperature: 0.55, max_new_token: 777, enable_short_responses: true },
        },
      };
    },
  });
  const bridge = new Bridge({
    client,
    getTarget: () => ({ chatId: 'old', characterId: 'char-1', personaId: 'persona-1' }),
    getConfig: () => ({
      syncGenerationSettings: true,
      shortResponses: false,
      janitorConfig: { generation_settings: { temperature: 0.2, max_new_token: 350 } },
    }),
  });

  const result = await bridge.generate({ prompt: 'hi' });
  const body = calls.find((c) => c.name === 'streamGenerate').body;
  assert.equal(body.userConfig.generation_settings.enable_short_responses, false);
  assert.equal(result.generation.shortResponses, false);
  assert.equal(result.generation.profile.shortResponses, true);
});

test('Bridge surfaces upstream failures from the stream', async () => {
  const { client } = fakeClient({
    async *streamGenerate() {
      throw new JanitorError('Upstream down', { status: 503, code: 'UPSTREAM' });
    },
  });
  const bridge = new Bridge({
    client,
    getTarget: () => ({ characterId: 'char-1' }),
    getConfig: () => ({ janitorConfig: {} }),
  });
  await assert.rejects(bridge.generate({ prompt: 'hi' }), (err) => err instanceof JanitorError && err.code === 'UPSTREAM');
});
