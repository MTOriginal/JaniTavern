import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAiServer } from '../src/server/openai.js';
import { BridgeError } from '../src/bridge.js';
import { JanitorError } from '../src/janitor/client.js';
import { CharacterScanJobs } from '../src/janitor/characters.js';

// fetch() refuses a few ports that Windows can hand out as ephemeral test ports.
const UNSAFE_FETCH_PORTS = new Set([6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

async function listenForTest(server) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    if (!UNSAFE_FETCH_PORTS.has(server.address().port)) return;
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error('Could not find a port usable by fetch().');
}

async function withServer(handler, opts = {}, run, hooks = {}) {
  const { bridge = { generate: handler }, ...serverHooks } = hooks;
  const settings = { apiKey: '', syncGenerationSettings: false, ...opts };
  const server = createOpenAiServer({ bridge, getSettings: () => settings, ...serverHooks });
  await listenForTest(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await run({ base, settings });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const userRequest = (extra = {}) => ({
  model: 'janitorai',
  messages: [
    { role: 'system', content: 'You are a helpful character card.' },
    { role: 'assistant', content: 'Earlier reply' },
    { role: 'user', content: 'The newest prompt' },
  ],
  ...extra,
});

test('serves /v1/models and /health', async () => {
  await withServer(async () => ({ content: 'x', finishReason: 'stop' }), {}, async ({ base }) => {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.model, 'janitorai');

    const models = await (await fetch(`${base}/v1/models`)).json();
    assert.equal(models.object, 'list');
    assert.equal(models.data[0].id, 'janitorai');
  });
});

test('returns a non-streaming completion built from the last user message', async () => {
  const seen = [];
  await withServer(async (args) => {
    seen.push(args);
    return { content: 'A reply from the bot.', finishReason: 'stop' };
  }, {}, async ({ base }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest()),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, 'chat.completion');
    assert.equal(json.model, 'janitorai');
    assert.match(json.id, /^chatcmpl-/);
    assert.deepEqual(json.choices, [{
      index: 0,
      message: { role: 'assistant', content: 'A reply from the bot.' },
      finish_reason: 'stop',
    }]);
    assert.equal(json.usage.completion_tokens > 0, true);
    assert.equal(json.usage.total_tokens, json.usage.prompt_tokens + json.usage.completion_tokens);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].prompt, 'The newest prompt');
    assert.deepEqual(seen[0].overrides, {});
  });
});

test('supports array content parts and ignores non-user trailing messages', async () => {
  const seen = [];
  await withServer(async (args) => {
    seen.push(args);
    return { content: 'ok', finishReason: 'stop' };
  }, {}, async ({ base }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }] },
          { role: 'assistant', content: 'ignored' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(seen[0].prompt, 'Hello world');
  });
});

test('streams OpenAI chat.completion.chunk events and ends with [DONE]', async () => {
  await withServer(async () => ({ content: 'One two three four five six seven eight nine ten eleven twelve thirteen fourteen.', finishReason: 'length' }), {}, async ({ base }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest({ stream: true, stream_options: { include_usage: true } })),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const text = await res.text();
    const payloads = text
      .split('\n\n')
      .map((block) => block.trim())
      .filter((block) => block.startsWith('data: '))
      .map((block) => block.slice(6));
    assert.equal(payloads.at(-1), '[DONE]');

    const chunks = payloads.slice(0, -1).map((p) => JSON.parse(p));
    assert.equal(chunks[0].choices[0].delta.role, 'assistant');
    const contentChunks = chunks.filter((c) => c.choices[0]?.delta?.content);
    assert.equal(contentChunks.length > 1, true);
    assert.equal(contentChunks.map((c) => c.choices[0].delta.content).join(''), 'One two three four five six seven eight nine ten eleven twelve thirteen fourteen.');
    assert.ok(contentChunks.every((c) => c.id === chunks[0].id && c.object === 'chat.completion.chunk'));

    const finish = chunks.find((c) => c.choices[0]?.finish_reason);
    assert.equal(finish.choices[0].finish_reason, 'length');
    const usage = chunks.find((c) => Array.isArray(c.choices) && c.choices.length === 0);
    assert.equal(usage.usage.completion_tokens > 0, true);
  });
});

test('sends bridge deltas as they arrive instead of waiting for the full reply', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await withServer(async ({ onDelta }) => {
    onDelta('First ');
    await gate;
    onDelta('second');
    return { content: 'First second', finishReason: 'stop' };
  }, {}, async ({ base }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest({ stream: true })),
      signal: AbortSignal.timeout(2000),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes('First ')) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      assert.match(text, /"content":"First "/);
      assert.doesNotMatch(text, /second/);
      release();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      release();
    }
    assert.match(text, /"content":"second"/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]\n\n$/);
  });
});

test('sends open-chat page deltas as they arrive instead of waiting for the full reply', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await withServer(
    null,
    { sendNewChat: false },
    async ({ base }) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(userRequest({ stream: true })),
        signal: AbortSignal.timeout(2000),
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      try {
        while (!text.includes('Page first ')) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        assert.match(text, /"content":"Page first "/);
        assert.doesNotMatch(text, /second/);
        release();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
      } finally {
        release();
      }
      assert.match(text, /"content":"second"/);
      assert.match(text, /"finish_reason":"stop"/);
      assert.match(text, /data: \[DONE\]\n\n$/);
    },
    {
      runPageChat: async ({ onDelta }) => {
        onDelta('Page first ');
        await gate;
        onDelta('second');
        return { content: 'Page first second', finishReason: 'stop', chatId: 'open-chat' };
      },
    },
  );
});

test('reports stream failures as an SSE error event followed by [DONE]', async () => {
  await withServer(async () => {
    throw new JanitorError('Session expired', { status: 401, code: 'UNAUTHORIZED' });
  }, {}, async ({ base }) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest({ stream: true })),
    });
    assert.equal(res.status, 200);
    const payloads = (await res.text())
      .split('\n\n')
      .map((b) => b.trim())
      .filter((b) => b.startsWith('data: '))
      .map((b) => b.slice(6));
    assert.equal(payloads.at(-1), '[DONE]');
    const error = JSON.parse(payloads.at(-2));
    assert.match(error.error.message, /Session expired/);
    assert.equal(error.error.type, 'janitor_error');
  });
});

test('enforces the optional API key when configured, on bearer or x-api-key', async () => {
  await withServer(async () => ({ content: 'ok', finishReason: 'stop' }), { apiKey: 'secret-token' }, async ({ base }) => {
    for (const headers of [{}, { authorization: 'Bearer wrong' }]) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(userRequest()),
      });
      assert.equal(res.status, 401);
      const json = await res.json();
      assert.equal(json.error.code, 'invalid_api_key');
    }

    const modelsNoKey = await fetch(`${base}/v1/models`);
    assert.equal(modelsNoKey.status, 401);

    const bearer = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token' },
      body: JSON.stringify(userRequest()),
    });
    assert.equal(bearer.status, 200);

    const headerKey = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'secret-token' },
      body: JSON.stringify(userRequest()),
    });
    assert.equal(headerKey.status, 200);

    const preflight = await fetch(`${base}/v1/chat/completions`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  });
});

test('maps request and bridge failures to OpenAI-style errors', async () => {
  let mode = 'empty';
  await withServer(async () => {
    if (mode === 'notarget') throw new BridgeError('No active JanitorAI chat.', { status: 409, code: 'NO_TARGET' });
    if (mode === 'janitor') throw new JanitorError('Rate limited', { status: 429, code: 'RATE_LIMITED' });
    return { content: 'ok', finishReason: 'stop' };
  }, {}, async ({ base }) => {
    const post = (body) => fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    let res = await post({ messages: [{ role: 'assistant', content: 'only assistant' }] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.type, 'invalid_request_error');

    res = await post({ messages: 'nope' });
    assert.equal(res.status, 400);

    res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{bad json' });
    assert.equal(res.status, 400);

    res = await fetch(`${base}/v1/nope`);
    assert.equal(res.status, 404);

    mode = 'notarget';
    res = await post(userRequest());
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'NO_TARGET');

    mode = 'janitor';
    res = await post(userRequest());
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.type, 'janitor_error');
  });
});

test('passes temperature and max tokens only when sync is enabled', async () => {
  const seen = [];
  await withServer(async (args) => {
    seen.push(args);
    return { content: 'ok', finishReason: 'stop' };
  }, { syncGenerationSettings: true }, async ({ base }) => {
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest({ temperature: 0.4, max_tokens: 128 })),
    });
    assert.deepEqual(seen[0].overrides, { temperature: 0.4, maxNewTokens: 128 });
  });

  seen.length = 0;
  await withServer(async (args) => {
    seen.push(args);
    return { content: 'ok', finishReason: 'stop' };
  }, { syncGenerationSettings: false }, async ({ base }) => {
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest({ temperature: 0.4, max_tokens: 128 })),
    });
    assert.deepEqual(seen[0].overrides, {});
  });
});

test('updates generation settings from the local control endpoint and applies them to requests', async () => {
  let settings = {
    apiKey: '',
    syncGenerationSettings: false,
    janitorConfig: { generation_settings: { temperature: 1, max_new_token: 0 } },
  };
  const seen = [];
  const server = createOpenAiServer({
    bridge: {
      generate: async (args) => {
        seen.push(args);
        return { content: 'ok', finishReason: 'stop' };
      },
    },
    getSettings: () => settings,
    updateSettings: (patch) => {
      settings = {
        ...settings,
        ...patch,
        janitorConfig: {
          ...settings.janitorConfig,
          generation_settings: {
            ...settings.janitorConfig.generation_settings,
            ...(patch.janitorConfig?.generation_settings ?? {}),
          },
        },
      };
      return settings;
    },
  });
  await listenForTest(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    let res = await fetch(`${base}/jani/generation-settings`);
    assert.deepEqual(await res.json(), {
      ok: true,
      syncGenerationSettings: false,
      temperature: 1,
      maxNewTokens: 0,
      shortResponses: false,
      effective: { temperature: 1, maxNewTokens: 0, shortResponses: false, contextLength: null, source: 'local' },
    });

    res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ temperature: 0.35, maxTokens: 512 }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      syncGenerationSettings: true,
      temperature: 0.35,
      maxNewTokens: 512,
      shortResponses: false,
      effective: { temperature: 0.35, maxNewTokens: 512, shortResponses: false, contextLength: null, source: 'local' },
    });

    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest({ temperature: 0.35, max_tokens: 512 })),
    });
    assert.deepEqual(seen[0].overrides, { temperature: 0.35, maxNewTokens: 512 });

    res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);

    res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://example.com' },
      body: JSON.stringify({ temperature: 0.5 }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('allows generation settings and helpers from another device when LAN access is on', async () => {
  let settings = {
    apiKey: '',
    allowLan: true,
    syncGenerationSettings: false,
    sendNewChat: false,
    janitorConfig: { generation_settings: { temperature: 1, max_new_token: 0 } },
  };
  const helperCalls = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async () => ({ content: 'Lan swipe', finishReason: 'stop', chatId: 'chat-lan' }),
    updateSettings: (patch) => {
      settings = {
        ...settings,
        ...patch,
        janitorConfig: {
          ...settings.janitorConfig,
          generation_settings: {
            ...settings.janitorConfig.generation_settings,
            ...(patch.janitorConfig?.generation_settings ?? {}),
          },
        },
      };
      return settings;
    },
    runHelper: async ({ action, draft }) => {
      helperCalls.push({ action, draft });
      return { text: 'Lan result', chatId: 'chat-lan' };
    },
  });
  await listenForTest(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const lanOrigin = 'http://192.168.1.50:8000';
  try {
    let res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({ temperature: 0.4, maxTokens: 300 }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).effective.temperature, 0.4);

    res = await fetch(`${base}/jani/helper`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({ action: 'enhance', draft: 'hello' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).text, 'Lan result');
    assert.deepEqual(helperCalls, [{ action: 'enhance', draft: 'hello' }]);

    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).armed, true);
    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({ cancel: true }),
    });
    assert.equal(res.status, 200);

    res = await fetch(`${base}/jani/app-settings`, {
      headers: { origin: lanOrigin },
    });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).settings, {
      sendNewChat: false,
      sendWholePrompt: false,
      redirectToNewChat: true,
      shortResponses: false,
    });

    res = await fetch(`${base}/jani/app-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({ sendWholePrompt: true, redirectToNewChat: false }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).settings, {
      sendNewChat: false,
      sendWholePrompt: true,
      redirectToNewChat: false,
      shortResponses: false,
    });

    settings = { ...settings, apiKey: 'secret-token' };
    res = await fetch(`${base}/jani/app-settings`, {
      headers: { origin: lanOrigin },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');

    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');

    res = await fetch(`${base}/jani/generation-settings`, {
      headers: { origin: lanOrigin },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');

    res = await fetch(`${base}/jani/helper`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({ action: 'write', draft: 'hello' }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');

    res = await fetch(`${base}/jani/generation-settings`, {
      headers: { origin: lanOrigin, authorization: 'Bearer secret-token' },
    });
    assert.equal(res.status, 200);

    res = await fetch(`${base}/jani/helper`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, 'x-api-key': 'secret-token' },
      body: JSON.stringify({ action: 'write', draft: 'hello' }),
    });
    assert.equal(res.status, 200);
    assert.equal(helperCalls[1].action, 'write');

    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, authorization: 'Bearer secret-token' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).armed, true);

    settings = { ...settings, allowLan: false };
    res = await fetch(`${base}/jani/helper`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: lanOrigin,
        authorization: 'Bearer secret-token',
      },
      body: JSON.stringify({ action: 'write', draft: 'hello' }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');

    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: lanOrigin,
        authorization: 'Bearer secret-token',
      },
      body: JSON.stringify({ cancel: true }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');

    res = await fetch(`${base}/jani/app-settings`, {
      headers: { origin: lanOrigin, authorization: 'Bearer secret-token' },
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('updates non-connection app settings from SillyTavern and rejects protected settings', async () => {
  let settings = {
    apiKey: 'secret-token',
    port: 7777,
    allowLan: true,
    syncGenerationSettings: false,
    sendNewChat: true,
    sendWholePrompt: false,
    redirectToNewChat: true,
    janitorConfig: {},
  };
  const patches = [];
  const logs = [];
  const consoleEntries = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => settings,
    updateSettings: (patch) => {
      patches.push(patch);
      settings = { ...settings, ...patch };
      return settings;
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/jani/app-settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await fetch(`${base}/jani/app-settings`);
    assert.equal(res.status, 200);
    let payload = await res.json();
    assert.deepEqual(payload, {
      ok: true,
      settings: {
        sendNewChat: true,
        sendWholePrompt: false,
        redirectToNewChat: true,
        shortResponses: false,
      },
    });
    assert.deepEqual(Object.keys(payload.settings).sort(), [
      'redirectToNewChat',
      'sendNewChat',
      'sendWholePrompt',
      'shortResponses',
    ]);

    res = await post({
      sendNewChat: false,
      sendWholePrompt: true,
      redirectToNewChat: false,
    });
    assert.equal(res.status, 200);
    payload = await res.json();
    assert.deepEqual(payload.settings, {
      sendNewChat: false,
      sendWholePrompt: true,
      redirectToNewChat: false,
      shortResponses: false,
    });
    assert.deepEqual(patches, [{
      sendNewChat: false,
      sendWholePrompt: true,
      redirectToNewChat: false,
    }]);
    assert.equal(settings.apiKey, 'secret-token');
    assert.equal(settings.port, 7777);
    assert.equal(settings.allowLan, true);
    assert.equal(settings.syncGenerationSettings, false);
    const entry = consoleEntries.find((item) => item.kind === 'settings');
    assert.equal(entry.title, 'App settings updated from SillyTavern');
    assert.deepEqual(entry.details, [
      { label: 'New chat per prompt', value: 'Off' },
      { label: 'Whole SillyTavern prompt', value: 'On' },
      { label: 'Switch window to new chat', value: 'Off' },
      { label: 'Response length', value: 'Standard' },
    ]);
    assert.ok(logs.some((line) => line.level === 'info' && /App settings updated from SillyTavern/.test(line.message)));

    res = await post({ sendWholePrompt: false });
    assert.equal(res.status, 200);
    payload = await res.json();
    assert.deepEqual(payload.settings, {
      sendNewChat: false,
      sendWholePrompt: false,
      redirectToNewChat: false,
      shortResponses: false,
    });
    assert.equal(patches.length, 2);

    for (const protectedPatch of [
      { port: 8080 },
      { apiKey: 'changed' },
      { allowLan: false },
      { syncGenerationSettings: true },
      { sendNewChat: true, port: 8080 },
    ]) {
      res = await post(protectedPatch);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'PROTECTED_SETTING');
    }
    assert.equal(patches.length, 2);
    assert.equal(settings.apiKey, 'secret-token');
    assert.equal(settings.port, 7777);
    assert.equal(settings.allowLan, true);
    assert.equal(settings.sendNewChat, false);

    for (const invalidBody of [{}, { unknown: true }, { sendNewChat: 'yes' }]) {
      res = await post(invalidBody);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'INVALID_SETTINGS');
    }
    res = await fetch(`${base}/jani/app-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_SETTINGS');
    assert.equal(patches.length, 2);

    res = await fetch(`${base}/jani/app-settings`, { method: 'PUT' });
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports app settings as read-only when no settings updater is configured', async () => {
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', sendNewChat: true, sendWholePrompt: false, redirectToNewChat: true }),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/jani/app-settings`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).settings, {
      sendNewChat: true,
      sendWholePrompt: false,
      redirectToNewChat: true,
      shortResponses: false,
    });

    res = await fetch(`${base}/jani/app-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sendNewChat: false }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'SETTINGS_UNAVAILABLE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('syncs generation settings to JanitorAI and returns confirmed effective values', async () => {
  let settings = {
    apiKey: '',
    syncGenerationSettings: false,
    janitorConfig: { generation_settings: { temperature: 1, max_new_token: 0, context_length: 50000 } },
  };
  const calls = [];
  const logs = [];
  const consoleEntries = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => settings,
    updateSettings: (patch) => {
      settings = {
        ...settings,
        ...patch,
        janitorConfig: {
          ...settings.janitorConfig,
          generation_settings: {
            ...settings.janitorConfig.generation_settings,
            ...(patch.janitorConfig?.generation_settings ?? {}),
          },
        },
      };
      return settings;
    },
    syncGenerationSettings: async (args) => {
      calls.push(args);
      return {
        effective: { temperature: 0.42, maxNewTokens: 321, contextLength: 128000 },
        via: 'open-page',
      };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ temperature: 0.42, maxTokens: 321 }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      syncGenerationSettings: true,
      temperature: 0.42,
      maxNewTokens: 321,
      shortResponses: false,
      effective: { temperature: 0.42, maxNewTokens: 321, shortResponses: false, contextLength: 128000, source: 'janitorai' },
    });
    assert.deepEqual(calls, [{ temperature: 0.42, maxTokens: 321 }]);
    assert.equal(settings.syncGenerationSettings, true);
    assert.equal(settings.janitorConfig.generation_settings.temperature, 0.42);
    assert.equal(settings.janitorConfig.generation_settings.max_new_token, 321);

    const entry = consoleEntries.find((item) => item.kind === 'settings');
    assert.equal(entry.tone, 'ok');
    assert.equal(entry.title, 'Generation settings synced to JanitorAI');
    assert.deepEqual(entry.details, [
      { label: 'SillyTavern requested', value: 'temperature 0.42, max tokens 321' },
      { label: 'JanitorAI effective', value: 'temperature 0.42, max tokens 321, response length Standard' },
      { label: 'Applied via', value: 'open JanitorAI page' },
    ]);
    assert.ok(logs.some((line) => line.level === 'info' && /applied to JanitorAI open page/.test(line.message)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports the current JanitorAI effective settings on GET', async () => {
  await withServer(
    async () => ({ content: 'ok', finishReason: 'stop' }),
    { syncGenerationSettings: true, janitorConfig: { generation_settings: { temperature: 0.5, max_new_token: 200 } } },
    async ({ base }) => {
      const res = await fetch(`${base}/jani/generation-settings`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true,
        syncGenerationSettings: true,
        temperature: 0.5,
        maxNewTokens: 200,
        shortResponses: false,
        effective: { temperature: 0.7, maxNewTokens: 400, shortResponses: null, contextLength: 128000, source: 'janitorai' },
      });
    },
    {
      getEffectiveSettings: () => ({
        temperature: 0.7,
        maxNewTokens: 400,
        contextLength: 128000,
        source: 'janitorai',
        checkedAt: Date.now(),
        error: null,
      }),
    },
  );
});

test('returns a clear 502 when JanitorAI settings sync fails while keeping local values', async () => {
  let settings = {
    apiKey: '',
    syncGenerationSettings: false,
    janitorConfig: { generation_settings: { temperature: 1, max_new_token: 0, context_length: 50000 } },
  };
  const consoleEntries = [];
  const logs = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => settings,
    updateSettings: (patch) => {
      settings = {
        ...settings,
        ...patch,
        janitorConfig: {
          ...settings.janitorConfig,
          generation_settings: {
            ...settings.janitorConfig.generation_settings,
            ...(patch.janitorConfig?.generation_settings ?? {}),
          },
        },
      };
      return settings;
    },
    syncGenerationSettings: async () => {
      throw new Error('Not signed in to JanitorAI.');
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ temperature: 0.5, maxTokens: 256 }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'JANITOR_SYNC_FAILED');
    assert.match(body.error.message, /saved your values for chat requests/);
    assert.match(body.error.message, /Not signed in to JanitorAI/);
    assert.deepEqual(body.effective, {
      temperature: 0.5,
      maxNewTokens: 256,
      shortResponses: false,
      contextLength: 50000,
      source: 'local',
    });
    assert.equal(settings.syncGenerationSettings, true);
    assert.equal(settings.janitorConfig.generation_settings.temperature, 0.5);

    const entry = consoleEntries.find((item) => item.kind === 'error');
    assert.equal(entry.title, 'Generation settings sync failed');
    assert.match(entry.error, /Not signed in to JanitorAI/);
    assert.ok(entry.details.some((detail) => detail.label === 'Effect' && /page helpers keep the account values/.test(detail.value)));
    assert.ok(logs.some((line) => line.level === 'error' && /Could not apply generation settings to JanitorAI/.test(line.message)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runs a prompt helper through JanitorAI and records the kept result and effective settings', async () => {
  const helperCalls = [];
  const consoleEntries = [];
  const effective = [];
  const logs = [];
  await withServer(
    null,
    {},
    async ({ base }) => {
      const res = await fetch(`${base}/jani/helper`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'enhance', draft: '  draft text  ' }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        ok: true,
        action: 'enhance',
        text: 'Polished text.',
        chatId: 'chat-123',
        generation: { temperature: 0.6, maxNewTokens: 250, shortResponses: null, contextLength: 128000 },
        durationMs: 2100,
      });
    },
    {
      runHelper: async (args) => {
        helperCalls.push({ action: args.action, draft: args.draft, hasSignal: Boolean(args.signal) });
        return {
          text: ' Polished text. ',
          chatId: 'chat-123',
          personaName: 'Kit',
          generation: { temperature: 0.6, maxNewTokens: 250, contextLength: 128000 },
          durationMs: 2100,
        };
      },
      onConsole: (entry) => consoleEntries.push(entry),
      onEffective: (info) => effective.push(info),
      onLog: (level, message) => logs.push({ level, message }),
    },
  );

  assert.deepEqual(helperCalls, [{ action: 'enhance', draft: '  draft text  ', hasSignal: true }]);
  assert.deepEqual(consoleEntries.map((entry) => entry.kind), ['helper-prompt', 'helper-result']);
  assert.equal(consoleEntries[0].prompt, '  draft text  ');
  assert.equal(consoleEntries[0].title, 'Helper request: Enhance my draft');
  assert.equal(consoleEntries[1].reply, 'Polished text.');
  assert.equal(consoleEntries[1].tone, 'ok');

  const details = Object.fromEntries(consoleEntries[1].details.map((detail) => [detail.label, detail.value]));
  assert.equal(details['Effective temperature'], '0.6');
  assert.equal(details['Effective max tokens'], '250');
  assert.equal(details['Context limit'], '128000');
  assert.equal(details.Persona, 'Kit');
  assert.equal(details.Keep, 'Clicked; result read from the JanitorAI composer');
  assert.deepEqual(effective, [
    {
      channel: 'helper',
      temperature: 0.6,
      maxNewTokens: 250,
      shortResponses: null,
      contextLength: 128000,
      profile: null,
      sources: {
        temperature: 'janitorai-page',
        maxNewTokens: 'janitorai-page',
        shortResponses: 'janitorai-page',
        contextLength: 'janitorai-page',
      },
      requestOverrides: null,
    },
  ]);
  assert.ok(logs.some((line) => /Helper "Enhance my draft" returned 14 chars/.test(line.message)));
});

test('validates helper requests, blocks remote helpers when LAN access is off, and maps helper failures', async () => {
  const consoleEntries = [];
  await withServer(
    async () => ({ content: 'ok', finishReason: 'stop' }),
    { apiKey: 'secret-token' },
    async ({ base }) => {
      const post = (body, headers = {}) => fetch(`${base}/jani/helper`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });

      let res = await post({ action: 'summarize', draft: 'hello' }, { authorization: 'Bearer secret-token' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'INVALID_HELPER_ACTION');

      res = await post({ action: 'write', draft: '   ' }, { authorization: 'Bearer secret-token' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'EMPTY_DRAFT');

      res = await fetch(`${base}/jani/helper`, { headers: { authorization: 'Bearer secret-token' } });
      assert.equal(res.status, 405);

      res = await post({ action: 'enhance', draft: 'hello' }, {
        authorization: 'Bearer secret-token',
        origin: 'https://example.com',
      });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error.code, 'LOCAL_ONLY');
    },
    { runHelper: async () => ({ text: 'unused' }) },
  );

  await withServer(null, {}, async ({ base }) => {
    const res = await fetch(`${base}/jani/helper`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'enhance', draft: 'hello' }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'HELPER_UNAVAILABLE');
  });

  await withServer(
    null,
    {},
    async ({ base }) => {
      const res = await fetch(`${base}/jani/helper`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'write', draft: 'a note' }),
      });
      assert.equal(res.status, 409);
      assert.equal((await res.json()).error.code, 'BUSY');
    },
    {
      runHelper: async () => {
        throw new BridgeError('JanitorAI is already generating in the open chat.', { code: 'BUSY', status: 409 });
      },
      onConsole: (entry) => consoleEntries.push(entry),
    },
  );
  const failed = consoleEntries.find((entry) => entry.kind === 'error');
  assert.equal(failed.title, 'Helper failed: Write something for me');
  assert.match(failed.error, /already generating/);
});

test('routes chat completions through the open JanitorAI chat when new chat per prompt is off', async () => {
  const bridgeCalls = [];
  const pageCalls = [];
  const consoleEntries = [];
  const effective = [];
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: true, redirectToNewChat: true };
  const bridge = {
    generate: async (args) => {
      bridgeCalls.push(args);
      return { content: 'Fresh chat reply', finishReason: 'stop', chatId: 'new-chat' };
    },
  };
  const runPageChat = async (args) => {
    pageCalls.push(args);
    args.onStarted?.();
    return {
      content: 'Open chat reply',
      finishReason: 'stop',
      chatId: 'open-chat',
      characterName: 'Vanessa',
      personaName: 'Hatashi',
      generation: {
        temperature: 0.7,
        maxNewTokens: 350,
        contextLength: 9001,
        profile: null,
        sources: {
          temperature: 'janitorai-page',
          maxNewTokens: 'janitorai-page',
          contextLength: 'janitorai-page',
        },
        requestOverrides: null,
      },
    };
  };
  const server = createOpenAiServer({
    bridge,
    getSettings: () => settings,
    runPageChat,
    onConsole: (entry) => consoleEntries.push(entry),
    onEffective: (info) => effective.push(info),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await post(userRequest());
    assert.equal(res.status, 200);
    assert.equal((await res.json()).choices[0].message.content, 'Fresh chat reply');
    assert.equal(bridgeCalls.length, 1);
    assert.equal(pageCalls.length, 0);
    const promptDetails = Object.fromEntries(consoleEntries[0].details.map((detail) => [detail.label, detail.value]));
    assert.equal(promptDetails['Chat mode'], 'Start a new JanitorAI chat');

    settings = { ...settings, sendNewChat: false };
    consoleEntries.length = 0;
    res = await post(userRequest());
    assert.equal(res.status, 200);
    assert.equal((await res.json()).choices[0].message.content, 'Open chat reply');
    assert.equal(bridgeCalls.length, 1);
    assert.equal(pageCalls.length, 1);
    assert.equal(pageCalls[0].prompt, 'The newest prompt');
    assert.equal(pageCalls[0].regenerate, false);
    assert.ok(pageCalls[0].signal);
    const openPromptDetails = Object.fromEntries(consoleEntries[0].details.map((detail) => [detail.label, detail.value]));
    assert.equal(openPromptDetails['Chat mode'], 'Send in the open JanitorAI chat');
    assert.equal(openPromptDetails['Prompt mode'], 'Latest message');
    const replyDetails = Object.fromEntries(consoleEntries[1].details.map((detail) => [detail.label, detail.value]));
    assert.equal(replyDetails['JanitorAI chat'], 'open-chat');
    assert.equal(replyDetails.Bot, 'Vanessa');
    assert.equal(replyDetails.Persona, 'Hatashi');
    assert.equal(replyDetails['Effective temperature'], '0.7 (open JanitorAI page)');
    assert.equal(replyDetails['Effective max tokens'], '350 (open JanitorAI page)');
    assert.equal(replyDetails['Context limit'], '9001');
    assert.deepEqual(effective.at(-1), {
      channel: 'chat',
      temperature: 0.7,
      maxNewTokens: 350,
      shortResponses: null,
      contextLength: 9001,
      profile: null,
      sources: {
        temperature: 'janitorai-page',
        maxNewTokens: 'janitorai-page',
        contextLength: 'janitorai-page',
      },
      requestOverrides: null,
    });

    consoleEntries.length = 0;
    res = await post(userRequest());
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 2);
    assert.equal(pageCalls[1].regenerate, false);

    consoleEntries.length = 0;
    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).armed, true);
    consoleEntries.length = 0;

    res = await post(userRequest({ stream: true }));
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /"content":"Open chat reply"/);
    assert.match(sse, /"finish_reason":"stop"/);
    assert.match(sse, /data: \[DONE\]\n\n$/);
    assert.equal(pageCalls.length, 3);
    assert.equal(pageCalls[2].regenerate, true);
    assert.equal(consoleEntries[0].title, 'Swipe requested in JanitorAI');
    const regenPromptDetails = Object.fromEntries(consoleEntries[0].details.map((detail) => [detail.label, detail.value]));
    assert.equal(regenPromptDetails['Chat mode'], 'Regenerate the last reply in the open JanitorAI chat');

    res = await post(userRequest());
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 4);
    assert.equal(pageCalls[3].regenerate, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('arms one explicit open-chat swipe through /jani/regenerate', async () => {
  const pageCalls = [];
  const logs = [];
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async (args) => {
      pageCalls.push(args);
      args.onStarted?.();
      return { content: `Reply ${pageCalls.length}`, finishReason: 'stop', chatId: 'chat-1' };
    },
    onLog: (level, message) => logs.push({ level, message }),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const postChat = (messages = userRequest().messages) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'janitorai', messages }),
  });
  const arm = (body = {}) => fetch(`${base}/jani/regenerate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 2);
    assert.equal(pageCalls[0].regenerate, false);
    assert.equal(pageCalls[1].regenerate, false);

    res = await arm();
    assert.equal(res.status, 200);
    let payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.armed, true);
    assert.equal(payload.expiresInMs > 0, true);

    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 3);
    assert.equal(pageCalls[2].regenerate, true);

    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls[3].regenerate, false);

    res = await arm();
    assert.equal(res.status, 200);
    await res.json();
    res = await arm({ cancel: true });
    assert.equal(res.status, 200);
    payload = await res.json();
    assert.equal(payload.armed, false);
    assert.equal(payload.cancelled, true);
    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls[4].regenerate, false);

    settings = { ...settings, sendNewChat: true };
    res = await arm();
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'OPEN_CHAT_DISABLED');

    res = await fetch(`${base}/jani/regenerate`);
    assert.equal(res.status, 405);
    assert.ok(logs.some((entry) => /Next open-chat SillyTavern request will swipe/.test(entry.message)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('expires an armed open-chat swipe after its TTL', async () => {
  const pageCalls = [];
  const settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async (args) => {
      pageCalls.push(args);
      return { content: `Reply ${pageCalls.length}`, finishReason: 'stop', chatId: 'chat-1' };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const postChat = () => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'janitorai', messages: userRequest().messages }),
  });
  const realDateNow = Date.now;
  let fakeNow = realDateNow();
  Date.now = () => fakeNow;
  try {
    let res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).armed, true);

    fakeNow += 61_000;
    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 1);
    assert.equal(pageCalls[0].regenerate, false);
  } finally {
    Date.now = realDateNow;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('keeps a retry after a failed open-chat start as a normal send', async () => {
  const pageCalls = [];
  let attempts = 0;
  const settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async (args) => {
      pageCalls.push(args);
      attempts += 1;
      if (attempts === 1) {
        throw new BridgeError('JanitorAI is busy in the open chat.', { code: 'BUSY', status: 409 });
      }
      args.onStarted?.();
      return { content: 'Recovered reply', finishReason: 'stop', chatId: 'chat-1' };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = () => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(userRequest()),
  });
  try {
    let res = await post();
    assert.equal(res.status, 409);
    res = await post();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 2);
    assert.equal(pageCalls[0].regenerate, false);
    assert.equal(pageCalls[1].regenerate, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('serializes the whole SillyTavern prompt when sendWholePrompt is on', async () => {
  const seen = [];
  const consoleEntries = [];
  await withServer(
    async (args) => {
      seen.push(args);
      return { content: 'Whole prompt reply', finishReason: 'stop' };
    },
    { sendWholePrompt: true },
    async ({ base }) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(userRequest({
          messages: [
            { role: 'system', content: 'You are a helpful character card.' },
            { role: 'assistant', name: 'Alice', content: 'Earlier reply' },
            { role: 'user', content: 'The newest prompt' },
          ],
        })),
      });
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(
        seen[0].prompt,
        '[System]\nYou are a helpful character card.\n\n[Assistant: Alice]\nEarlier reply\n\n[User]\nThe newest prompt',
      );
      assert.ok(json.usage.prompt_tokens > Math.ceil('The newest prompt'.length / 4));
      const details = Object.fromEntries(consoleEntries[0].details.map((detail) => [detail.label, detail.value]));
      assert.equal(details['Prompt mode'], 'Whole SillyTavern prompt');
    },
    { onConsole: (entry) => consoleEntries.push(entry) },
  );
});

test('sends the whole prompt in open-chat mode and swipes only when armed', async () => {
  const pageCalls = [];
  const settings = {
    apiKey: '',
    syncGenerationSettings: false,
    sendNewChat: false,
    sendWholePrompt: true,
  };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async (args) => {
      pageCalls.push(args);
      args.onStarted?.();
      return { content: 'Open whole reply', finishReason: 'stop', chatId: 'chat-1' };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify({
    model: 'janitorai',
    messages: [
      { role: 'system', content: 'Main prompt' },
      { role: 'user', content: 'Hello there' },
    ],
  });
  const post = () => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  try {
    let res = await post();
    assert.equal(res.status, 200);
    await res.json();
    res = await post();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 2);
    assert.equal(pageCalls[0].prompt, '[System]\nMain prompt\n\n[User]\nHello there');
    assert.equal(pageCalls[0].regenerate, false);
    assert.equal(pageCalls[1].regenerate, false);
    assert.equal(pageCalls[1].prompt, pageCalls[0].prompt);

    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    await res.json();
    res = await post();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 3);
    assert.equal(pageCalls[2].regenerate, true);
    assert.equal(pageCalls[2].prompt, pageCalls[0].prompt);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('returns PAGE_CHAT_UNAVAILABLE when open-chat mode has no page runner', async () => {
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(userRequest()),
    });
    assert.equal(res.status, 503);
    let json = await res.json();
    assert.equal(json.error.code, 'PAGE_CHAT_UNAVAILABLE');
    assert.match(json.error.message, /Open-chat mode is not available/);

    res = await fetch(`${base}/jani/regenerate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    json = await res.json();
    assert.equal(json.error.code, 'PAGE_CHAT_UNAVAILABLE');

    res = await fetch(`${base}/jani/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    json = await res.json();
    assert.equal(json.error.code, 'PAGE_CHAT_UNAVAILABLE');

    res = await fetch(`${base}/jani/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Edited' }),
    });
    assert.equal(res.status, 503);
    json = await res.json();
    assert.equal(json.error.code, 'PAGE_EDIT_UNAVAILABLE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('maps open-chat page errors to OpenAI-style responses', async () => {
  const consoleEntries = [];
  await withServer(
    null,
    { sendNewChat: false },
    async ({ base }) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(userRequest()),
      });
      assert.equal(res.status, 409);
      const json = await res.json();
      assert.equal(json.error.type, 'bridge_error');
      assert.equal(json.error.code, 'BUSY');
    },
    {
      runPageChat: async () => {
        throw new BridgeError('JanitorAI is busy in the open chat.', { code: 'BUSY', status: 409 });
      },
      onConsole: (entry) => consoleEntries.push(entry),
    },
  );
  const failed = consoleEntries.find((entry) => entry.kind === 'error');
  assert.equal(failed.title, 'Generation failed');
  assert.match(failed.error, /busy in the open chat/);
});

test('records prompts, replies, and effective generation info in the console', async () => {
  const entries = [];
  const effective = [];
  await withServer(
    async () => ({
      content: 'Hi there',
      finishReason: 'stop',
      chatId: 'chat-1',
      characterName: 'Bob',
      personaName: 'Kit',
      generationRequestId: 'req_1',
      modelVersion: 'v2',
      generation: {
        temperature: 0.4,
        maxNewTokens: 128,
        contextLength: 128000,
        profile: { temperature: 0.7, maxNewTokens: 400 },
        sources: {
          temperature: 'sillytavern-request',
          maxNewTokens: 'sillytavern-request',
          contextLength: 'janitorai-profile',
        },
        requestOverrides: { temperature: 0.4, maxNewTokens: 128 },
      },
    }),
    { syncGenerationSettings: true },
    async ({ base }) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(userRequest({ temperature: 0.4, max_tokens: 128 })),
      });
      assert.equal(res.status, 200);
    },
    {
      onConsole: (entry) => entries.push(entry),
      onEffective: (info) => effective.push(info),
    },
  );

  assert.deepEqual(entries.map((entry) => entry.kind), ['prompt', 'reply']);
  assert.equal(entries[0].prompt, 'The newest prompt');
  assert.ok(entries[0].details.some((detail) => detail.label === 'Requested settings' && detail.value === 'temperature 0.4, max tokens 128'));
  assert.equal(entries[1].reply, 'Hi there');
  const replyDetails = Object.fromEntries(entries[1].details.map((detail) => [detail.label, detail.value]));
  assert.equal(replyDetails['Effective temperature'], '0.4 (SillyTavern request)');
  assert.equal(replyDetails['Effective max tokens'], '128 (SillyTavern request)');
  assert.equal(replyDetails['Context limit'], '128000');
  assert.equal(replyDetails['Effective response length'], 'unset (unknown)');
  assert.equal(replyDetails['JanitorAI profile'], 'temperature 0.7, max tokens 400, response length unset');
  assert.equal(replyDetails['JanitorAI chat'], 'chat-1');
  assert.equal(replyDetails.Persona, 'Kit');
  assert.equal(replyDetails['Generation request'], 'req_1');
  assert.equal(replyDetails['Model version'], 'v2');
  assert.deepEqual(effective, [
    {
      channel: 'chat',
      temperature: 0.4,
      maxNewTokens: 128,
      shortResponses: null,
      contextLength: 128000,
      profile: { temperature: 0.7, maxNewTokens: 400 },
      sources: {
        temperature: 'sillytavern-request',
        maxNewTokens: 'sillytavern-request',
        contextLength: 'janitorai-profile',
      },
      requestOverrides: { temperature: 0.4, maxNewTokens: 128 },
    },
  ]);
});

test('serializes concurrent prompts', async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const { SerialQueue } = await import('../src/lib/queue.js');
  const queue = new SerialQueue();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const server = createOpenAiServer({
    bridge: {
      generate: async ({ prompt }) => {
        order.push(`start:${prompt}`);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(30);
        active -= 1;
        order.push(`end:${prompt}`);
        return { content: prompt, finishReason: 'stop' };
      },
    },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
    queue,
  });
  await listenForTest(server);
  const { port } = server.address();
  try {
    const send = (prompt) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: prompt }] }),
    }).then((r) => r.json());
    const results = await Promise.all([send('first'), send('second')]);
    assert.equal(maxActive, 1);
    assert.deepEqual(order, ['start:first', 'end:first', 'start:second', 'end:second']);
    assert.equal(results[0].choices[0].message.content, 'first');
    assert.equal(results[1].choices[0].message.content, 'second');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('arms one explicit open-chat continue through /jani/continue', async () => {
  const pageCalls = [];
  const logs = [];
  const consoleEntries = [];
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async (args) => {
      pageCalls.push(args);
      args.onStarted?.();
      return { content: pageCalls.length === 2 ? 'more text' : `Reply ${pageCalls.length}`, finishReason: 'stop', chatId: 'chat-1' };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const postChat = (messages = userRequest().messages) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'janitorai', messages }),
  });
  const armContinue = (body = {}) => fetch(`${base}/jani/continue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const armSwipe = (body = {}) => fetch(`${base}/jani/regenerate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 1);
    assert.equal(pageCalls[0].regenerate, false);
    assert.equal(pageCalls[0].continue, false);

    res = await armContinue();
    assert.equal(res.status, 200);
    let payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.armed, true);
    assert.equal(payload.expiresInMs > 0, true);

    consoleEntries.length = 0;
    res = await postChat([]);
    assert.equal(res.status, 200);
    const continued = await res.json();
    assert.equal(continued.choices[0].message.content, 'more text');
    assert.equal(pageCalls.length, 2);
    assert.equal(pageCalls[1].continue, true);
    assert.equal(pageCalls[1].regenerate, false);
    assert.equal(pageCalls[1].prompt, '');
    const promptEntry = consoleEntries.find((entry) => entry.kind === 'prompt');
    assert.equal(promptEntry.title, 'Continue requested in JanitorAI');
    assert.equal(promptEntry.prompt, 'Continue the last JanitorAI reply in the open chat');
    const promptDetails = Object.fromEntries(promptEntry.details.map((detail) => [detail.label, detail.value]));
    assert.equal(promptDetails['Chat mode'], 'Continue the last reply in the open JanitorAI chat');

    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 3);
    assert.equal(pageCalls[2].continue, false);
    assert.equal(pageCalls[2].regenerate, false);

    res = await armContinue();
    assert.equal(res.status, 200);
    await res.json();
    res = await armContinue({ cancel: true });
    assert.equal(res.status, 200);
    payload = await res.json();
    assert.equal(payload.armed, false);
    assert.equal(payload.cancelled, true);
    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 4);
    assert.equal(pageCalls[3].continue, false);

    res = await armSwipe();
    assert.equal(res.status, 200);
    await res.json();
    res = await armContinue();
    assert.equal(res.status, 200);
    await res.json();
    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 5);
    assert.equal(pageCalls[4].continue, true);
    assert.equal(pageCalls[4].regenerate, false);

    res = await armContinue();
    assert.equal(res.status, 200);
    await res.json();
    res = await armSwipe();
    assert.equal(res.status, 200);
    await res.json();
    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 6);
    assert.equal(pageCalls[5].continue, false);
    assert.equal(pageCalls[5].regenerate, true);

    settings = { ...settings, sendNewChat: true };
    res = await armContinue();
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'OPEN_CHAT_DISABLED');

    res = await fetch(`${base}/jani/continue`);
    assert.equal(res.status, 405);
    assert.ok(logs.some((entry) => /Next open-chat SillyTavern request will continue/.test(entry.message)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('expires an armed open-chat continue after its TTL', async () => {
  const pageCalls = [];
  const settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async (args) => {
      pageCalls.push(args);
      return { content: `Reply ${pageCalls.length}`, finishReason: 'stop', chatId: 'chat-1' };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const postChat = () => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'janitorai', messages: userRequest().messages }),
  });
  const realDateNow = Date.now;
  let fakeNow = realDateNow();
  Date.now = () => fakeNow;
  try {
    let res = await fetch(`${base}/jani/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).armed, true);

    fakeNow += 61_000;
    res = await postChat();
    assert.equal(res.status, 200);
    await res.json();
    assert.equal(pageCalls.length, 1);
    assert.equal(pageCalls[0].continue, false);
  } finally {
    Date.now = realDateNow;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('edits the latest open-chat message through /jani/edit', async () => {
  const editCalls = [];
  const consoleEntries = [];
  const logs = [];
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  let failNext = false;
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageEdit: async (args) => {
      editCalls.push(args);
      if (failNext) throw new BridgeError('JanitorAI cannot edit the latest reply.', { code: 'NOT_EDITABLE', status: 409 });
      return { text: args.text.trim(), changed: true, chatId: 'chat-7' };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const edit = (body) => fetch(`${base}/jani/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await edit({ text: '  Edited reply  ' });
    assert.equal(res.status, 200);
    let payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.text, 'Edited reply');
    assert.equal(payload.changed, true);
    assert.equal(payload.chatId, 'chat-7');
    assert.equal(editCalls.length, 1);
    assert.equal(editCalls[0].text, '  Edited reply  ');
    assert.ok(editCalls[0].signal);
    assert.ok(logs.some((entry) => /Edited the latest JanitorAI reply from SillyTavern/.test(entry.message)));
    const editEntry = consoleEntries.find((entry) => entry.kind === 'edit');
    assert.equal(editEntry.title, 'JanitorAI reply edited from SillyTavern');
    assert.equal(editEntry.reply, 'Edited reply');

    res = await edit({});
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'EMPTY_EDIT');
    res = await edit({ text: '   ' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'EMPTY_EDIT');
    res = await fetch(`${base}/jani/edit`);
    assert.equal(res.status, 405);

    failNext = true;
    res = await edit({ text: 'Cannot save' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'NOT_EDITABLE');
    failNext = false;

    settings = { ...settings, sendNewChat: true };
    res = await edit({ text: 'Wrong mode' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'OPEN_CHAT_DISABLED');
    assert.equal(editCalls.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('forwards the SillyTavern swipe context to /jani/edit for the matching alternative', async () => {
  const editCalls = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false, sendNewChat: false }),
    runPageEdit: async (args) => {
      editCalls.push(args);
      return { text: args.text, changed: true, chatId: 'chat-7', messageId: 12 };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const edit = (body) => fetch(`${base}/jani/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await edit({ text: 'Edited swipe', originalText: 'Second reply', swipeId: 1 });
    assert.equal(res.status, 200);
    assert.equal(editCalls.length, 1);
    assert.equal(editCalls[0].text, 'Edited swipe');
    assert.equal(editCalls[0].originalText, 'Second reply');
    assert.equal(editCalls[0].swipeId, 1);

    res = await edit({ text: 'Plain edit', originalText: '', swipeId: 'bad' });
    assert.equal(res.status, 200);
    assert.equal(editCalls.length, 2);
    assert.equal(editCalls[1].originalText, undefined);
    assert.equal(editCalls[1].swipeId, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('forwards a synced message target to /jani/edit', async () => {
  const editCalls = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false, sendNewChat: false }),
    runPageEdit: async (args) => {
      editCalls.push(args);
      return {
        text: args.text,
        changed: true,
        chatId: args.chatId,
        messageId: args.messageId,
        role: args.role,
        alternativeIndex: 1,
      };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const edit = (body) => fetch(`${base}/jani/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const res = await edit({
      text: 'Edited earlier message',
      originalText: 'Earlier message',
      swipeId: 0,
      chatId: 'chat-7',
      messageId: 115410967165,
      role: 'user',
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.chatId, 'chat-7');
    assert.equal(payload.messageId, '115410967165');
    assert.equal(payload.role, 'user');
    assert.equal(payload.alternativeIndex, 1);
    assert.equal(editCalls.length, 1);
    assert.equal(editCalls[0].chatId, 'chat-7');
    assert.equal(editCalls[0].messageId, '115410967165');
    assert.equal(editCalls[0].role, 'user');
    assert.equal(editCalls[0].originalText, 'Earlier message');
    assert.equal(editCalls[0].swipeId, 0);

    const bad = await edit({ text: 'Bad role', messageId: '1', role: 'system' });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, 'INVALID_MESSAGE_TARGET');
    assert.equal(editCalls.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('deletes a synced user message through /jani/delete', async () => {
  const deleteCalls = [];
  const consoleEntries = [];
  const logs = [];
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageDelete: async (args) => {
      deleteCalls.push(args);
      return { chatId: args.chatId, messageId: args.messageId, role: 'user', removedCount: 3, remainingCount: 2 };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const del = (body) => fetch(`${base}/jani/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await del({ chatId: 'chat-7', messageId: '123', role: 'user', originalText: 'Who goes there?' });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.chatId, 'chat-7');
    assert.equal(payload.messageId, '123');
    assert.equal(payload.removedCount, 3);
    assert.equal(payload.remainingCount, 2);
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].chatId, 'chat-7');
    assert.equal(deleteCalls[0].messageId, '123');
    assert.equal(deleteCalls[0].role, 'user');
    assert.equal(deleteCalls[0].originalText, 'Who goes there?');
    assert.ok(deleteCalls[0].signal);
    assert.ok(logs.some((entry) => /Deleted JanitorAI user message 123 from SillyTavern/.test(entry.message)));
    assert.equal(consoleEntries.find((entry) => entry.kind === 'delete')?.title, 'JanitorAI message deleted from SillyTavern');

    res = await del({});
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_MESSAGE_TARGET');
    res = await del({ messageId: '123', role: 'assistant' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'NOT_USER_MESSAGE');
    res = await fetch(`${base}/jani/delete`);
    assert.equal(res.status, 405);

    settings = { ...settings, sendNewChat: true };
    res = await del({ messageId: '123', role: 'user' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'OPEN_CHAT_DISABLED');
    assert.equal(deleteCalls.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('forks a synced message through /jani/fork', async () => {
  const forkCalls = [];
  const consoleEntries = [];
  const logs = [];
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageFork: async (args) => {
      forkCalls.push(args);
      return { chatId: args.chatId, newChatId: 'chat-fork-9', messageId: args.messageId, role: args.role };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const fork = (body) => fetch(`${base}/jani/fork`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await fork({ chatId: 'chat-7', messageId: '456', role: 'assistant', originalText: 'Welcome' });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.chatId, 'chat-7');
    assert.equal(payload.newChatId, 'chat-fork-9');
    assert.equal(payload.messageId, '456');
    assert.equal(payload.role, 'assistant');
    assert.equal(forkCalls.length, 1);
    assert.equal(forkCalls[0].chatId, 'chat-7');
    assert.equal(forkCalls[0].messageId, '456');
    assert.equal(forkCalls[0].role, 'assistant');
    assert.equal(forkCalls[0].originalText, 'Welcome');
    assert.ok(forkCalls[0].signal);
    assert.ok(logs.some((entry) => /Forked JanitorAI message 456 into a new chat from SillyTavern \(new chat chat-fork-9\)/.test(entry.message)));
    assert.equal(consoleEntries.find((entry) => entry.kind === 'fork')?.title, 'JanitorAI message forked into a new chat from SillyTavern');

    res = await fork({});
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_MESSAGE_TARGET');
    res = await fork({ messageId: '456', role: 'system' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_MESSAGE_TARGET');
    res = await fetch(`${base}/jani/fork`);
    assert.equal(res.status, 405);

    settings = { ...settings, sendNewChat: true };
    res = await fork({ messageId: '456', role: 'assistant' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'OPEN_CHAT_DISABLED');
    assert.equal(forkCalls.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('opens the latest chat for a synced character through /jani/open-chat', async () => {
  const openCalls = [];
  const consoleEntries = [];
  const logs = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false, sendNewChat: true }),
    openCharacterChat: async (args) => {
      openCalls.push(args);
      return {
        chatId: args.chatId || 'latest-1',
        characterId: args.characterId,
        characterName: 'Eri',
        summary: args.chatId ? 'Linked chat' : 'Latest chat',
        updatedAt: '2026-12-30T12:00:00.000Z',
      };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = (body) => fetch(`${base}/jani/open-chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await open({ characterId: 'char-9', characterName: 'Eri' });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.chatId, 'latest-1');
    assert.equal(payload.characterId, 'char-9');
    assert.equal(payload.characterName, 'Eri');
    assert.equal(payload.summary, 'Latest chat');
    assert.equal(payload.created, false);
    assert.equal(openCalls.length, 1);
    assert.deepEqual(openCalls[0], { characterId: 'char-9', characterName: 'Eri', chatId: null });
    assert.ok(logs.some((entry) => /Opened JanitorAI chat latest-1 for Eri from SillyTavern/.test(entry.message)));
    const openEntry = consoleEntries.find((entry) => entry.kind === 'open-chat');
    assert.equal(openEntry?.title, 'JanitorAI chat page opened');
    assert.equal(openEntry?.details.find((detail) => detail.label === 'Chat')?.value, 'Latest chat');

    res = await open({ characterId: 'char-9', characterName: 'Eri', chatId: ' linked-7 ' });
    assert.equal(res.status, 200);
    const linkedPayload = await res.json();
    assert.equal(linkedPayload.chatId, 'linked-7');
    assert.equal(linkedPayload.created, false);
    assert.equal(openCalls.length, 2);
    assert.deepEqual(openCalls[1], { characterId: 'char-9', characterName: 'Eri', chatId: 'linked-7' });
    const linkedEntry = consoleEntries.find((entry) => entry.kind === 'open-chat'
      && entry.details.find((detail) => detail.label === 'JanitorAI chat')?.value === 'linked-7');
    assert.equal(linkedEntry?.details.find((detail) => detail.label === 'Chat')?.value, 'Selected linked chat');
    assert.equal(linkedEntry?.details.find((detail) => detail.label === 'Source')?.value, 'Chat switch in JaniTavern Extra');

    res = await open({});
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_CHARACTER_ID');
    res = await open({ characterId: 'char-9', chatId: '  ' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_CHAT_ID');
    res = await fetch(`${base}/jani/open-chat`);
    assert.equal(res.status, 405);
    assert.equal(openCalls.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports a newly created chat through /jani/open-chat', async () => {
  const consoleEntries = [];
  const logs = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false, sendNewChat: true }),
    openCharacterChat: async (args) => ({
      chatId: 'new-1',
      characterId: args.characterId,
      characterName: 'Eri',
      summary: '',
      updatedAt: null,
      created: true,
    }),
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/jani/open-chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ characterId: 'char-9', characterName: 'Eri' }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.chatId, 'new-1');
    assert.equal(payload.created, true);
    assert.ok(logs.some((entry) => /Created and opened new JanitorAI chat new-1 for Eri from SillyTavern/.test(entry.message)));
    const openEntry = consoleEntries.find((entry) => entry.kind === 'open-chat');
    assert.equal(openEntry?.title, 'JanitorAI chat page opened');
    assert.equal(openEntry?.details.find((detail) => detail.label === 'Chat')?.value, 'New chat created');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports live message and open-chat endpoints as unavailable when runners are missing', async () => {
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false, sendNewChat: false }),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await post('/jani/delete', { messageId: '1', role: 'user' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'PAGE_DELETE_UNAVAILABLE');
    res = await post('/jani/fork', { messageId: '1', role: 'assistant' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'PAGE_FORK_UNAVAILABLE');
    res = await post('/jani/open-chat', { characterId: 'char-9' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'OPEN_CHAT_PAGE_UNAVAILABLE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('moves between open-chat swipes through /jani/swipe', async () => {
  const navCalls = [];
  const consoleEntries = [];
  const logs = [];
  let settings = { apiKey: '', syncGenerationSettings: false, sendNewChat: false };
  let failNext = false;
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageSwipeNav: async (args) => {
      navCalls.push(args);
      if (failNext) throw new BridgeError('JanitorAI is busy in the open chat.', { code: 'BUSY', status: 409 });
      if (args.direction === 'previous') {
        return { direction: 'previous', previousIndex: 1, index: 0, total: 2, chatId: 'chat-9', durationMs: 42 };
      }
      return { direction: 'next', previousIndex: 0, index: 1, total: 2, chatId: 'chat-9', durationMs: 33 };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const swipeNav = (body) => fetch(`${base}/jani/swipe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await swipeNav({ direction: 'previous' });
    assert.equal(res.status, 200);
    let payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.direction, 'previous');
    assert.equal(payload.previousIndex, 1);
    assert.equal(payload.index, 0);
    assert.equal(payload.total, 2);
    assert.equal(payload.chatId, 'chat-9');
    assert.equal(navCalls.length, 1);
    assert.equal(navCalls[0].direction, 'previous');
    assert.ok(navCalls[0].signal);
    assert.ok(logs.some((entry) => /Moved the open JanitorAI chat to the previous reply alternative \(1 \/ 2\) from SillyTavern \(chat chat-9\)/.test(entry.message)));
    let entry = consoleEntries.find((item) => item.kind === 'swipe-nav');
    assert.equal(entry.title, 'JanitorAI moved to the previous reply alternative');
    assert.ok(entry.details.some((detail) => detail.label === 'Position' && detail.value === '1 / 2'));

    res = await swipeNav({ direction: 'next' });
    assert.equal(res.status, 200);
    payload = await res.json();
    assert.equal(payload.direction, 'next');
    assert.equal(payload.previousIndex, 0);
    assert.equal(payload.index, 1);
    assert.equal(payload.total, 2);
    assert.equal(navCalls.length, 2);
    assert.equal(consoleEntries.filter((item) => item.kind === 'swipe-nav').length, 2);

    for (const bad of [{}, { direction: 'left' }, { direction: 'right' }, { direction: 1 }]) {
      res = await swipeNav(bad);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'INVALID_DIRECTION');
    }
    res = await fetch(`${base}/jani/swipe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([]),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_SWIPE');
    res = await fetch(`${base}/jani/swipe`);
    assert.equal(res.status, 405);

    failNext = true;
    res = await swipeNav({ direction: 'next' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'BUSY');
    assert.ok(logs.some((entry) => entry.level === 'error' && /Swipe navigation failed/.test(entry.message)));
    entry = consoleEntries.find((item) => item.kind === 'error');
    assert.equal(entry.title, 'Swipe navigation failed');
    failNext = false;

    settings = { ...settings, sendNewChat: true };
    res = await swipeNav({ direction: 'next' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'OPEN_CHAT_DISABLED');
    assert.equal(navCalls.length, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('labels initial-greeting swipe navigation as a greeting alternative', async () => {
  const consoleEntries = [];
  const logs = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false, sendNewChat: false }),
    runPageSwipeNav: async (args) => ({
      direction: args.direction,
      kind: 'greeting',
      previousIndex: 0,
      index: 1,
      total: 3,
      chatId: 'chat-greeting',
      durationMs: 21,
    }),
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/jani/swipe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ direction: 'next' }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.kind, 'greeting');
    assert.equal(payload.index, 1);
    assert.equal(payload.total, 3);
    assert.ok(logs.some((entry) => /Moved the open JanitorAI chat to the next greeting alternative \(2 \/ 3\) from SillyTavern \(chat chat-greeting\)/.test(entry.message)));
    const entry = consoleEntries.find((item) => item.kind === 'swipe-nav');
    assert.equal(entry.title, 'JanitorAI moved to the next greeting alternative');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('protects /jani/swipe from LAN without the API key and reports missing support', async () => {
  let settings = { apiKey: 'secret-token', allowLan: true, syncGenerationSettings: false, sendNewChat: false };
  const navCalls = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageSwipeNav: async (args) => {
      navCalls.push(args);
      return { direction: args.direction, previousIndex: 0, index: 1, total: 2, chatId: 'chat-lan' };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const lanOrigin = 'http://192.168.1.50:8000';
  try {
    let res = await fetch(`${base}/jani/swipe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({ direction: 'next' }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');
    assert.equal(navCalls.length, 0);

    res = await fetch(`${base}/jani/swipe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, authorization: 'Bearer secret-token' },
      body: JSON.stringify({ direction: 'next' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).index, 1);
    assert.equal(navCalls.length, 1);

    settings = { ...settings, allowLan: false };
    res = await fetch(`${base}/jani/swipe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, authorization: 'Bearer secret-token' },
      body: JSON.stringify({ direction: 'previous' }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const withoutNav = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false, sendNewChat: false }),
  });
  await listenForTest(withoutNav);
  try {
    const res = await fetch(`http://127.0.0.1:${withoutNav.address().port}/jani/swipe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ direction: 'next' }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'SWIPE_NAV_UNAVAILABLE');
  } finally {
    await new Promise((resolve) => withoutNav.close(resolve));
  }
});

test('protects /jani/continue and /jani/edit from LAN without the API key', async () => {
  let settings = { apiKey: 'secret-token', allowLan: true, syncGenerationSettings: false, sendNewChat: false };
  const editCalls = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runPageChat: async () => ({ content: 'Lan continue', finishReason: 'stop', chatId: 'chat-lan' }),
    runPageEdit: async (args) => {
      editCalls.push(args);
      return { text: args.text, changed: true, chatId: 'chat-lan' };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const lanOrigin = 'http://192.168.1.50:8000';
  try {
    let res = await fetch(`${base}/jani/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');
    res = await fetch(`${base}/jani/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: JSON.stringify({ text: 'Edited' }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');
    assert.equal(editCalls.length, 0);

    res = await fetch(`${base}/jani/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, authorization: 'Bearer secret-token' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).armed, true);
    res = await fetch(`${base}/jani/continue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, authorization: 'Bearer secret-token' },
      body: JSON.stringify({ cancel: true }),
    });
    assert.equal(res.status, 200);

    res = await fetch(`${base}/jani/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, authorization: 'Bearer secret-token' },
      body: JSON.stringify({ text: 'Edited from LAN' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).text, 'Edited from LAN');
    assert.equal(editCalls.length, 1);

    settings = { ...settings, allowLan: false };
    res = await fetch(`${base}/jani/edit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin, authorization: 'Bearer secret-token' },
      body: JSON.stringify({ text: 'Edited from LAN' }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('opens a new JanitorAI chat through /jani/new-chat and logs it', async () => {
  const logs = [];
  const consoleEntries = [];
  let calls = 0;
  let failNext = false;
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
    runNewChat: async () => {
      calls += 1;
      if (failNext) throw new BridgeError('Open a character chat in JanitorAI first.', { code: 'NO_TARGET', status: 409 });
      return { chatId: 991, characterId: 'char-1', characterName: 'Mira', personaId: 'persona-1' };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/jani/new-chat`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      chatId: '991',
      characterId: 'char-1',
      characterName: 'Mira',
      personaId: 'persona-1',
    });
    assert.equal(calls, 1);
    assert.ok(logs.some((entry) => entry.level === 'info' && /Opened new JanitorAI chat 991/.test(entry.message)));
    const entry = consoleEntries.find((item) => item.kind === 'new-chat');
    assert.equal(entry.title, 'New JanitorAI chat opened');
    assert.deepEqual(entry.details, [
      { label: 'JanitorAI chat', value: '991' },
      { label: 'Bot', value: 'Mira' },
      { label: 'Source', value: 'Open New Chat in JaniTavern Extra' },
    ]);

    res = await fetch(`${base}/jani/new-chat`);
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');

    failNext = true;
    res = await fetch(`${base}/jani/new-chat`, { method: 'POST' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'NO_TARGET');
    const failure = consoleEntries.find((item) => item.kind === 'error');
    assert.equal(failure.title, 'Open New Chat failed');
    assert.match(failure.error, /Open a character chat in JanitorAI first/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports /jani/new-chat as unavailable when no runner is configured', async () => {
  await withServer(async () => ({ content: 'x', finishReason: 'stop' }), {}, async ({ base }) => {
    const res = await fetch(`${base}/jani/new-chat`, { method: 'POST' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'NEW_CHAT_UNAVAILABLE');
  });
});

test('exports the current chat as HTML and SillyTavern JSON through /jani/import-current-chat', async () => {
  const logs = [];
  const consoleEntries = [];
  let failNext = false;
  const exported = {
    chatId: 'chat-7',
    characterId: 'char-1',
    characterName: 'Mira',
    messageCount: 2,
    fileName: 'Mira - 2026-12-27T12-00-00Z.json',
    html: '<!doctype html><html><body>Mira chat</body></html>',
    json: { messages: [{ userId: 1, msg: 'Hi' }, { userId: 0, msg: 'Hello' }] },
  };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
    exportCurrentChat: async () => {
      if (failNext) throw new BridgeError('Open a chat before importing it.', { code: 'NO_TARGET', status: 409 });
      return exported;
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/jani/import-current-chat`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ...exported });
    assert.ok(logs.some((entry) => entry.level === 'info' && /Exported JanitorAI chat chat-7/.test(entry.message)));
    const entry = consoleEntries.find((item) => item.kind === 'export');
    assert.equal(entry.title, 'Current JanitorAI chat exported');
    assert.deepEqual(entry.details, [
      { label: 'JanitorAI chat', value: 'chat-7' },
      { label: 'Bot', value: 'Mira' },
      { label: 'Messages', value: '2' },
      { label: 'Result', value: 'HTML transcript converted to SillyTavern JSON' },
    ]);

    res = await fetch(`${base}/jani/import-current-chat`);
    assert.equal(res.status, 405);

    failNext = true;
    res = await fetch(`${base}/jani/import-current-chat`, { method: 'POST' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'NO_TARGET');
    const failure = consoleEntries.find((item) => item.kind === 'error');
    assert.equal(failure.title, 'Import Current Chat failed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports /jani/import-current-chat as unavailable when no exporter is configured', async () => {
  await withServer(async () => ({ content: 'x', finishReason: 'stop' }), {}, async ({ base }) => {
    const res = await fetch(`${base}/jani/import-current-chat`, { method: 'POST' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'CHAT_EXPORT_UNAVAILABLE');
  });
});

test('returns the open JanitorAI chat transcript through /jani/chats/messages', async () => {
  const calls = [];
  const transcript = {
    chatId: 'chat-7',
    characterId: 'char-1',
    characterName: 'Mira',
    summary: 'Test chat',
    isPublic: false,
    updatedAt: '2026-12-30T00:00:00.000Z',
    messages: [
      { role: 'assistant', name: 'Mira', text: 'Hello there', id: 'm1', personaId: null, createdAt: null },
      { role: 'user', name: 'User', text: 'Hi Mira', id: 'm2', personaId: 'p1', createdAt: null },
    ],
  };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
    getChatTranscript: async (options) => {
      calls.push(options);
      return transcript;
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/jani/chats/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ...transcript });

    res = await fetch(`${base}/jani/chats/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: 'chat-2' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [{ chatId: undefined }, { chatId: 'chat-2' }]);

    res = await fetch(`${base}/jani/chats/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: '   ' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_CHAT_ID');

    res = await fetch(`${base}/jani/chats/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(['not-an-object']),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_CHAT_SYNC_REQUEST');

    res = await fetch(`${base}/jani/chats/messages`);
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports /jani/chats/messages as unavailable when no transcript provider is configured', async () => {
  await withServer(async () => ({ content: 'x', finishReason: 'stop' }), {}, async ({ base }) => {
    const res = await fetch(`${base}/jani/chats/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'CHAT_SYNC_UNAVAILABLE');
  });
});

test('lists JanitorAI chats for a character through /jani/chats/list', async () => {
  const calls = [];
  const result = {
    characterId: 'char-1',
    total: 2,
    chats: [
      { id: 'chat-1', characterId: 'char-1', characterName: 'Mira', summary: 'One', messageCount: 4 },
      { id: 'chat-2', characterId: 'char-1', characterName: 'Mira', summary: 'Two', messageCount: 2 },
    ],
  };
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
    listJanitorChats: async (options) => {
      calls.push(options);
      return result;
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/jani/chats/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ characterId: ' char-1 ' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ...result });
    assert.deepEqual(calls, [{ characterId: 'char-1' }]);

    res = await fetch(`${base}/jani/chats/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_CHARACTER_ID');

    res = await fetch(`${base}/jani/chats/list`, { method: 'POST' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_CHARACTER_ID');

    res = await fetch(`${base}/jani/chats/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(['not-an-object']),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_CHAT_SYNC_REQUEST');

    res = await fetch(`${base}/jani/chats/list`);
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('protects chat-sync endpoints from LAN without the API key', async () => {
  let settings = { apiKey: 'secret-token', allowLan: true, syncGenerationSettings: false };
  let calls = 0;
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    getChatTranscript: async () => {
      calls += 1;
      return { chatId: 'chat-1', messages: [] };
    },
    listJanitorChats: async ({ characterId }) => {
      calls += 1;
      return { characterId, chats: [], total: 0 };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const lanOrigin = 'http://192.168.1.50:8000';
  try {
    const requests = [
      ['/jani/chats/messages', {}],
      ['/jani/chats/list', { characterId: 'char-1' }],
    ];
    for (const [path, body] of requests) {
      let res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: lanOrigin },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error.code, 'invalid_api_key');

      res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: lanOrigin,
          authorization: 'Bearer secret-token',
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
    }
    assert.equal(calls, 2);

    settings = { ...settings, allowLan: false };
    const res = await fetch(`${base}/jani/chats/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: lanOrigin },
      body: '{}',
    });
    assert.equal(res.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports /jani/chats/list as unavailable when no chat lister is configured', async () => {
  await withServer(async () => ({ content: 'x', finishReason: 'stop' }), {}, async ({ base }) => {
    const res = await fetch(`${base}/jani/chats/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ characterId: 'char-1' }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'CHAT_SYNC_UNAVAILABLE');
  });
});

test('lists JanitorAI personas and selects a persona through the persona endpoints', async () => {
  const selected = [];
  const personas = [
    { id: 'persona-1', name: 'Kit', description: 'Violet hair', avatarUrl: 'https://example.test/kit.png' },
    { id: 'persona-2', name: 'Nino', description: 'Silver eyes', avatarUrl: '' },
  ];
  await withServer(
    async () => ({ content: 'x', finishReason: 'stop' }),
    {},
    async ({ base }) => {
      const list = await fetch(`${base}/jani/personas`);
      assert.equal(list.status, 200);
      assert.deepEqual(await list.json(), {
        ok: true,
        personas,
        activePersonaId: 'persona-1',
        selectedPersonaId: null,
      });

      for (const body of [
        { personaId: 'persona-2' },
        { personaId: 'persona-2', chatId: 'chat-7' },
        { personaId: null, chatId: null },
      ]) {
        const res = await fetch(`${base}/jani/personas/select`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).ok, true);
      }
      assert.deepEqual(selected, [
        { personaId: 'persona-2', chatId: null },
        { personaId: 'persona-2', chatId: 'chat-7' },
        { personaId: null, chatId: null },
      ]);
    },
    {
      listPersonas: async () => ({
        personas,
        activePersonaId: 'persona-1',
        selectedPersonaId: null,
      }),
      selectPersona: async (options) => {
        selected.push(options);
        return { personaId: options.personaId, chatId: options.chatId, applied: false };
      },
    },
  );
});

test('validates persona requests and reports missing persona support', async () => {
  const selectCalls = [];
  await withServer(
    async () => ({ content: 'x', finishReason: 'stop' }),
    {},
    async ({ base }) => {
      for (const body of [
        { personaId: { id: 'bad' } },
        { personaId: 'persona-1', chatId: '' },
        { personaId: 'persona-1', chatId: 42 },
      ]) {
        const res = await fetch(`${base}/jani/personas/select`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 400);
      }
      let res = await fetch(`${base}/jani/personas/select`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([]),
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'INVALID_PERSONA_REQUEST');
      res = await fetch(`${base}/jani/personas`, { method: 'POST' });
      assert.equal(res.status, 405);
      res = await fetch(`${base}/jani/personas/select`);
      assert.equal(res.status, 405);
      assert.equal(selectCalls.length, 0);
    },
    {
      listPersonas: async () => ({ personas: [] }),
      selectPersona: async (options) => {
        selectCalls.push(options);
        return { personaId: options.personaId };
      },
    },
  );

  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
  });
  await listenForTest(server);
  try {
    let res = await fetch(`http://127.0.0.1:${server.address().port}/jani/personas`);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'PERSONA_SYNC_UNAVAILABLE');
    res = await fetch(`http://127.0.0.1:${server.address().port}/jani/personas/select`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personaId: 'persona-1' }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'PERSONA_SYNC_UNAVAILABLE');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('protects /jani/new-chat and /jani/import-current-chat from LAN without the API key', async () => {
  let settings = { apiKey: 'secret-token', allowLan: true, syncGenerationSettings: false };
  let calls = 0;
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    runNewChat: async () => {
      calls += 1;
      return { chatId: 'chat-lan', characterId: 'char-1', characterName: 'Mira', personaId: null };
    },
    exportCurrentChat: async () => {
      calls += 1;
      return {
        chatId: 'chat-lan',
        characterId: 'char-1',
        characterName: 'Mira',
        messageCount: 0,
        fileName: 'Mira.json',
        html: '<!doctype html>',
        json: { messages: [] },
      };
    },
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const lanOrigin = 'http://192.168.1.50:8000';
  try {
    for (const path of ['/jani/new-chat', '/jani/import-current-chat']) {
      let res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { origin: lanOrigin },
      });
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error.code, 'invalid_api_key');

      res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { origin: lanOrigin, authorization: 'Bearer secret-token' },
      });
      assert.equal(res.status, 200);
    }
    assert.equal(calls, 2);

    settings = { ...settings, allowLan: false };
    const res = await fetch(`${base}/jani/new-chat`, {
      method: 'POST',
      headers: { origin: lanOrigin, authorization: 'Bearer secret-token' },
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('app settings sync changes to JanitorAI response length', async () => {
  let settings = {
    apiKey: '',
    syncGenerationSettings: false,
    sendNewChat: true,
    sendWholePrompt: false,
    redirectToNewChat: true,
    shortResponses: false,
  };
  const patches = [];
  const syncCalls = [];
  const logs = [];
  const consoleEntries = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => settings,
    updateSettings: (patch) => {
      patches.push(patch);
      settings = { ...settings, ...patch };
      return settings;
    },
    syncGenerationSettings: async (args) => {
      syncCalls.push(args);
      return { effective: { temperature: 1, maxNewTokens: 0, shortResponses: args.shortResponses, contextLength: null }, via: 'api' };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/jani/app-settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    let res = await post({ shortResponses: true });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).settings.shortResponses, true);
    assert.deepEqual(syncCalls, [{ shortResponses: true }]);
    assert.deepEqual(patches, [{ shortResponses: true }]);
    assert.equal(settings.shortResponses, true);
    assert.ok(logs.some((line) => line.level === 'info' && /Response length synced to JanitorAI: Shorter\./.test(line.message)));
    assert.ok(logs.some((line) => /App settings updated from SillyTavern: .*response length Shorter/.test(line.message)));
    assert.ok(consoleEntries.some((entry) => entry.kind === 'settings'
      && entry.details.some((detail) => detail.label === 'Response length' && detail.value === 'Shorter')));

    res = await post({ shortResponses: true });
    assert.equal(res.status, 200);
    assert.equal(syncCalls.length, 1);
    assert.equal(patches.length, 2);

    res = await post({ shortResponses: false });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).settings.shortResponses, false);
    assert.deepEqual(syncCalls, [{ shortResponses: true }, { shortResponses: false }]);
    assert.ok(logs.some((line) => line.level === 'info' && /Response length synced to JanitorAI: Standard\./.test(line.message)));

    res = await post({ shortResponses: 'yes' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_SETTINGS');
    assert.equal(syncCalls.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('app settings keeps response length saved when JanitorAI sync fails', async () => {
  async function runCase(errorMessage, expectedLevel, expectedPattern) {
    let settings = {
      apiKey: '',
      syncGenerationSettings: false,
      sendNewChat: true,
      sendWholePrompt: false,
      redirectToNewChat: true,
      shortResponses: false,
    };
    const logs = [];
    const server = createOpenAiServer({
      bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
      getSettings: () => settings,
      updateSettings: (patch) => {
        settings = { ...settings, ...patch };
        return settings;
      },
      syncGenerationSettings: async () => {
        throw new Error(errorMessage);
      },
      onLog: (level, message) => logs.push({ level, message }),
    });
    await listenForTest(server);
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/jani/app-settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shortResponses: true }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).settings.shortResponses, true);
      assert.equal(settings.shortResponses, true);
      assert.ok(logs.some((line) => line.level === expectedLevel && expectedPattern.test(line.message)));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  await runCase('Network down', 'warn', /Response length saved, but JanitorAI sync failed: Network down/);
  await runCase('Not signed in to JanitorAI.', 'info', /Response length saved locally; JanitorAI sync skipped: Not signed in/);
});

test('generation settings endpoint accepts response length, syncs it, and reports effective response length', async () => {
  let settings = {
    apiKey: '',
    syncGenerationSettings: false,
    shortResponses: false,
    janitorConfig: {
      generation_settings: {
        temperature: 0.5,
        max_new_token: 300,
        enable_short_responses: false,
        context_length: 50000,
      },
    },
  };
  const syncCalls = [];
  const logs = [];
  const consoleEntries = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => settings,
    updateSettings: (patch) => {
      const { janitorConfig, ...rest } = patch;
      settings = {
        ...settings,
        ...rest,
        janitorConfig: {
          ...settings.janitorConfig,
          generation_settings: {
            ...settings.janitorConfig.generation_settings,
            ...(janitorConfig?.generation_settings ?? {}),
          },
        },
      };
      return settings;
    },
    syncGenerationSettings: async (args) => {
      syncCalls.push(args);
      return {
        effective: { temperature: 0.5, maxNewTokens: 300, shortResponses: true, contextLength: 128000 },
        via: 'api',
      };
    },
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shortResponses: true }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      syncGenerationSettings: true,
      temperature: 0.5,
      maxNewTokens: 300,
      shortResponses: true,
      effective: {
        temperature: 0.5,
        maxNewTokens: 300,
        shortResponses: true,
        contextLength: 128000,
        source: 'janitorai',
      },
    });
    assert.deepEqual(syncCalls, [{ shortResponses: true }]);
    assert.equal(settings.shortResponses, true);
    assert.equal(settings.janitorConfig.generation_settings.enable_short_responses, true);
    const entry = consoleEntries.find((item) => item.kind === 'settings');
    assert.equal(entry.title, 'Generation settings synced to JanitorAI');
    assert.deepEqual(entry.details, [
      { label: 'SillyTavern requested', value: 'response length Shorter' },
      { label: 'JanitorAI effective', value: 'temperature 0.5, max tokens 300, response length Shorter' },
      { label: 'Applied via', value: 'JanitorAI account API' },
    ]);
    assert.ok(logs.some((line) => line.level === 'info'
      && /Generation settings from SillyTavern: temperature 0.5, max tokens 300, response length Shorter \(applied to JanitorAI account\)/.test(line.message)));

    res = await fetch(`${base}/jani/generation-settings`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      syncGenerationSettings: true,
      temperature: 0.5,
      maxNewTokens: 300,
      shortResponses: true,
      effective: {
        temperature: 0.5,
        maxNewTokens: 300,
        shortResponses: true,
        contextLength: 50000,
        source: 'local',
      },
    });

    for (const body of [{ shortResponses: 'yes' }, { temperature: 0.4, shortResponses: 'yes' }]) {
      res = await fetch(`${base}/jani/generation-settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error.code, 'INVALID_SETTINGS');
    }
    assert.equal(syncCalls.length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('generation settings endpoint keeps requested response length locally when sync fails', async () => {
  let settings = {
    apiKey: '',
    syncGenerationSettings: false,
    shortResponses: false,
    janitorConfig: {
      generation_settings: {
        temperature: 1,
        max_new_token: 0,
        enable_short_responses: false,
        context_length: 50000,
      },
    },
  };
  const consoleEntries = [];
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'ok', finishReason: 'stop' }) },
    getSettings: () => settings,
    updateSettings: (patch) => {
      const { janitorConfig, ...rest } = patch;
      settings = {
        ...settings,
        ...rest,
        janitorConfig: {
          ...settings.janitorConfig,
          generation_settings: {
            ...settings.janitorConfig.generation_settings,
            ...(janitorConfig?.generation_settings ?? {}),
          },
        },
      };
      return settings;
    },
    syncGenerationSettings: async () => {
      throw new Error('Not signed in to JanitorAI.');
    },
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shortResponses: true }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'JANITOR_SYNC_FAILED');
    assert.equal(body.shortResponses, true);
    assert.deepEqual(body.effective, {
      temperature: 1,
      maxNewTokens: 0,
      shortResponses: true,
      contextLength: 50000,
      source: 'local',
    });
    assert.equal(settings.shortResponses, true);
    assert.equal(settings.janitorConfig.generation_settings.enable_short_responses, true);
    const errorEntry = consoleEntries.find((item) => item.kind === 'error');
    assert.ok(errorEntry.details.some((detail) => detail.label === 'SillyTavern requested' && detail.value === 'response length Shorter'));
    assert.ok(errorEntry.details.some((detail) => detail.label === 'Saved in JaniTavern' && detail.value === 'temperature 1, max tokens 0, response length Shorter'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('chat completions log the configured response length in requested and effective settings', async () => {
  const entries = [];
  const effective = [];
  await withServer(
    async () => ({
      content: 'Hi',
      finishReason: 'stop',
      chatId: 'chat-1',
      generation: {
        temperature: 0.4,
        maxNewTokens: 128,
        shortResponses: true,
        contextLength: 128000,
        profile: { temperature: 0.7, maxNewTokens: 400, shortResponses: false },
        sources: {
          temperature: 'sillytavern-request',
          maxNewTokens: 'sillytavern-request',
          shortResponses: 'janitavern-setting',
          contextLength: 'janitorai-profile',
        },
        requestOverrides: { temperature: 0.4, maxNewTokens: 128 },
      },
    }),
    { shortResponses: true, syncGenerationSettings: true },
    async ({ base }) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(userRequest({ temperature: 0.4, max_tokens: 128 })),
      });
      assert.equal(res.status, 200);
    },
    {
      onConsole: (entry) => entries.push(entry),
      onEffective: (info) => effective.push(info),
    },
  );

  const promptDetails = Object.fromEntries(entries[0].details.map((detail) => [detail.label, detail.value]));
  assert.equal(promptDetails['Requested settings'], 'temperature 0.4, max tokens 128, response length Shorter');
  const replyDetails = Object.fromEntries(entries[1].details.map((detail) => [detail.label, detail.value]));
  assert.equal(replyDetails['Effective response length'], 'Shorter (JaniTavern setting)');
  assert.equal(replyDetails['JanitorAI profile'], 'temperature 0.7, max tokens 400, response length Standard');
  assert.equal(effective[0].shortResponses, true);
});

test('starts and polls a character scan through /jani/characters/scan', async () => {
  const logs = [];
  const consoleEntries = [];
  let releaseScan = null;
  let scanCalls = 0;
  const jobs = new CharacterScanJobs({
    scan: async ({ onProgress }) => {
      scanCalls += 1;
      onProgress({
        phase: 'details',
        found: 3,
        processed: 1,
        total: 2,
        read: 1,
        failed: 0,
        current: 'Mira',
        message: 'Reading 2 of 2: Mira...',
      });
      await new Promise((resolve) => {
        releaseScan = resolve;
      });
      return {
        found: 3,
        read: 2,
        failed: 1,
        characters: [
          { id: 'c1', name: 'Mira' },
          { id: 'c2', name: 'Nova' },
        ],
        failures: [{ id: 'c3', name: 'Ghost', reason: 'HTTP 404' }],
        sources: { owned: { label: 'Your characters', found: 3, error: null } },
      };
    },
    onFinish: (job) => {
      logs.push({
        level: job.status === 'done' ? 'info' : 'error',
        message: job.status === 'done' ? 'Character scan finished: 3 found.' : `Character scan failed: ${job.error}`,
      });
    },
    createId: () => 'scan-job-1',
  });
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
    startCharacterScan: (options) => jobs.start(options),
    getCharacterScan: (jobId) => jobs.get(jobId),
    onLog: (level, message) => logs.push({ level, message }),
    onConsole: (entry) => consoleEntries.push(entry),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/jani/characters/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'quick' }),
    });
    assert.equal(res.status, 202);
    const started = await res.json();
    assert.equal(started.ok, true);
    assert.equal(started.jobId, 'scan-job-1');
    assert.equal(started.status, 'running');
    assert.equal(started.reused, false);
    assert.equal(started.progress.message, 'Starting quick character scan...');
    assert.ok(logs.some((entry) => entry.level === 'info' && /Started a JanitorAI character quick scan/.test(entry.message)));
    assert.equal(consoleEntries.find((entry) => entry.kind === 'characters').title, 'Quick character scan started');

    await new Promise((resolve) => setImmediate(resolve));
    res = await fetch(`${base}/jani/characters/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
    });
    assert.equal(res.status, 202);
    const reused = await res.json();
    assert.equal(reused.jobId, 'scan-job-1');
    assert.equal(reused.reused, true);
    assert.equal(scanCalls, 1);
    assert.equal(consoleEntries.filter((entry) => entry.kind === 'characters').length, 1);

    res = await fetch(`${base}/jani/characters/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'invalid' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, 'INVALID_SCAN_MODE');

    res = await fetch(`${base}/jani/characters/scan/scan-job-1`);
    assert.equal(res.status, 200);
    const running = await res.json();
    assert.equal(running.ok, true);
    assert.equal(running.status, 'running');
    assert.equal(running.progress.processed, 1);
    assert.equal(running.progress.current, 'Mira');
    assert.equal(running.result, undefined);

    releaseScan();
    await new Promise((resolve) => setImmediate(resolve));
    res = await fetch(`${base}/jani/characters/scan/scan-job-1`);
    const done = await res.json();
    assert.equal(done.status, 'done');
    assert.equal(done.result.found, 3);
    assert.equal(done.result.read, 2);
    assert.equal(done.result.failed, 1);
    assert.equal(done.result.failures[0].id, 'c3');
    assert.equal(done.progress.found, 3);
    assert.equal(done.progress.processed, 3);
    assert.equal(done.progress.read, 2);
    assert.equal(done.progress.failed, 1);
    assert.ok(logs.some((entry) => entry.level === 'info' && entry.message === 'Character scan finished: 3 found.'));

    res = await fetch(`${base}/jani/characters/scan/unknown-job`);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, 'CHARACTER_SCAN_NOT_FOUND');

    res = await fetch(`${base}/jani/characters/scan`);
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');

    res = await fetch(`${base}/jani/characters/scan/scan-job-1`, { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reports /jani/characters/scan as unavailable when no scanner is configured', async () => {
  await withServer(async () => ({ content: 'x', finishReason: 'stop' }), {}, async ({ base }) => {
    const res = await fetch(`${base}/jani/characters/scan`, { method: 'POST' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'CHARACTER_SCAN_UNAVAILABLE');

    const poll = await fetch(`${base}/jani/characters/scan/some-job`);
    assert.equal(poll.status, 503);
    assert.equal((await poll.json()).error.code, 'CHARACTER_SCAN_UNAVAILABLE');
  });
});

test('serves the persistent character sync cache through /jani/characters/cache', async () => {
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => ({ apiKey: '', syncGenerationSettings: false }),
    getCharacterCache: () => ({
      count: 1,
      updatedAt: '2026-12-29T00:00:00.000Z',
      characters: [{ id: 'c1', name: 'Mira', creatorName: 'Tester' }],
    }),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/jani/characters/cache`);
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.count, 1);
    assert.deepEqual(payload.characters, [{ id: 'c1', name: 'Mira', creatorName: 'Tester' }]);

    const wrongMethod = await fetch(`${base}/jani/characters/cache`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).error.code, 'method_not_allowed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('protects character scan endpoints from LAN without the API key', async () => {
  let settings = { apiKey: 'secret-token', allowLan: true, syncGenerationSettings: false };
  let scans = 0;
  const jobs = new CharacterScanJobs({
    scan: async () => {
      scans += 1;
      return { found: 1, read: 1, failed: 0, characters: [{ id: 'c1', name: 'Mira' }], failures: [], sources: {} };
    },
    createId: () => `scan-lan-${scans + 1}`,
  });
  const server = createOpenAiServer({
    bridge: { generate: async () => ({ content: 'unused', finishReason: 'stop' }) },
    getSettings: () => settings,
    startCharacterScan: () => jobs.start(),
    getCharacterScan: (jobId) => jobs.get(jobId),
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const lanOrigin = 'http://192.168.1.50:8000';
  try {
    let res = await fetch(`${base}/jani/characters/scan`, {
      method: 'POST',
      headers: { origin: lanOrigin },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');

    res = await fetch(`${base}/jani/characters/scan`, {
      method: 'POST',
      headers: { origin: lanOrigin, authorization: 'Bearer secret-token' },
    });
    assert.equal(res.status, 202);
    const started = await res.json();
    assert.equal(started.jobId, 'scan-lan-1');
    await new Promise((resolve) => setImmediate(resolve));

    res = await fetch(`${base}/jani/characters/scan/${started.jobId}`, {
      headers: { origin: lanOrigin },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_api_key');

    res = await fetch(`${base}/jani/characters/scan/${started.jobId}`, {
      headers: { origin: lanOrigin, authorization: 'Bearer secret-token' },
    });
    assert.equal(res.status, 200);
    const polled = await res.json();
    assert.equal(polled.status, 'done');
    assert.equal(scans, 1);

    settings = { ...settings, allowLan: false };
    res = await fetch(`${base}/jani/characters/scan`, {
      method: 'POST',
      headers: { origin: lanOrigin, authorization: 'Bearer secret-token' },
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, 'LOCAL_ONLY');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
