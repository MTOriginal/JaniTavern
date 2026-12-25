import test from 'node:test';
import assert from 'node:assert/strict';
import { createConsoleStore } from '../src/console.js';
import { clipText, redact, redactText } from '../src/lib/redact.js';

test('redactText hides bearer tokens, JWTs, API keys, and labeled secrets', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue12345';
  const text = redactText(
    [
      'Authorization: Bearer top-secret-token',
      `session ${jwt}`,
      'key sk-abcdefghijklmnop',
      'reverseProxyKey="proxy-secret-value"',
      'openAIKey: another-secret',
      '{"apiKey":"json-secret","temperature":0.7}',
      'access_token=plain-access-token',
      'The token count was 128.',
    ].join('\n'),
  );

  assert.doesNotMatch(text, /top-secret-token/);
  assert.doesNotMatch(text, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(text, /sk-abcdefghijklmnop/);
  assert.doesNotMatch(text, /proxy-secret-value/);
  assert.doesNotMatch(text, /another-secret/);
  assert.doesNotMatch(text, /json-secret/);
  assert.doesNotMatch(text, /plain-access-token/);
  assert.match(text, /Authorization: Bearer \[redacted\]/);
  assert.match(text, /\[redacted-token\]/);
  assert.match(text, /\[redacted-key\]/);
  assert.match(text, /"temperature":0\.7/);
  assert.match(text, /The token count was 128\./);
});

test('redact hides secret object fields without hiding ordinary fields', () => {
  const result = redact({
    authorization: 'Bearer abc',
    reverseProxyKey: 'proxy',
    apiKey: 'api',
    nested: { openAIKey: 'open', refreshToken: 'refresh', temperature: 0.7, monkey: 'kept' },
    headers: { cookie: 'session=abc' },
    label: 'reverseProxyKey=inline-secret',
    list: ['sk-abcdefghijklmnop'],
  });

  assert.equal(result.authorization, '[redacted]');
  assert.equal(result.reverseProxyKey, '[redacted]');
  assert.equal(result.apiKey, '[redacted]');
  assert.equal(result.nested.openAIKey, '[redacted]');
  assert.equal(result.nested.refreshToken, '[redacted]');
  assert.equal(result.nested.temperature, 0.7);
  assert.equal(result.nested.monkey, 'kept');
  assert.equal(result.headers, '[redacted]');
  assert.equal(result.label, 'reverseProxyKey=[redacted]');
  assert.deepEqual(result.list, ['[redacted-key]']);
});

test('console store redacts, clips, limits, and clears entries', () => {
  const emitted = [];
  const store = createConsoleStore({ limit: 2, onEntry: (entry) => emitted.push(entry) });
  store.add({
    kind: 'prompt',
    title: 'Prompt',
    prompt: `${'a'.repeat(30010)} Bearer secret-token`,
    details: [
      { label: 'Authorization', value: 'Bearer secret-token' },
      { label: 'Note', value: 'reverseProxyKey=proxy-secret' },
      { label: 'Missing', value: null },
    ],
  });
  store.add({ kind: 'reply', title: 'Reply', reply: 'First reply' });
  store.add({ kind: 'reply', title: 'Reply', reply: 'Second reply' });

  const entries = store.list();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((entry) => entry.reply), ['First reply', 'Second reply']);
  assert.equal(entries[0].id, 'console-2');
  assert.equal(emitted.length, 3);

  const full = store.add({ kind: 'error', title: 'Error', error: `boom ${'b'.repeat(30005)}` });
  assert.match(full.error, /\[truncated 10 characters\]$/);
  assert.equal(store.list().length, 2);

  store.clear();
  assert.deepEqual(store.list(), []);
  const first = store.add({ kind: 'notice', title: 'After clear' });
  assert.equal(first.id, 'console-5');
});

test('clipped prompt entries keep redaction results intact', () => {
  const emitted = [];
  const store = createConsoleStore({ onEntry: (entry) => emitted.push(entry) });
  const entry = store.add({
    kind: 'prompt',
    prompt: `hello Bearer super-secret ${'x'.repeat(30020)}`,
    details: [{ label: 'Token', value: `sk-abcdefghijklmnop ${'y'.repeat(5000)}` }],
  });

  assert.doesNotMatch(entry.prompt, /super-secret/);
  assert.match(entry.prompt, /Bearer \[redacted\]/);
  assert.match(entry.prompt, /\[truncated \d+ characters\]$/);
  assert.doesNotMatch(entry.details[0].value, /abcdefghijklmnop/);
  assert.match(entry.details[0].value, /\[redacted-key\]/);
  assert.match(entry.details[0].value, /\[truncated \d+ characters\]$/);
  assert.equal(emitted.length, 1);
  assert.equal(clipText('short', 10), 'short');
});
