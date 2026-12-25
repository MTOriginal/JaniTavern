import test from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAiServer } from '../src/server/openai.js';
import { BridgeError } from '../src/bridge.js';
import { JanitorError } from '../src/janitor/client.js';

async function withServer(handler, opts = {}, run) {
  const bridge = { generate: handler };
  const settings = { apiKey: '', syncGenerationSettings: false, ...opts };
  const server = createOpenAiServer({ bridge, getSettings: () => settings });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    let res = await fetch(`${base}/jani/generation-settings`);
    assert.deepEqual(await res.json(), { ok: true, syncGenerationSettings: false, temperature: 1, maxNewTokens: 0 });

    res = await fetch(`${base}/jani/generation-settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ temperature: 0.35, maxTokens: 512 }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, syncGenerationSettings: true, temperature: 0.35, maxNewTokens: 512 });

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
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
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
