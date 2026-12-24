import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSse } from '../src/lib/sse.js';

function streamOf(...chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test('parses events split across chunk boundaries', async () => {
  const events = [];
  for await (const event of parseSse(streamOf('event: error\nda', 'ta: {"message":"no"}\n\n', 'data: [DONE]\n\n'))) {
    events.push(event);
  }
  assert.deepEqual(events, [
    { event: 'error', data: '{"message":"no"}' },
    { event: 'message', data: '[DONE]' },
  ]);
});

test('joins multi-line data, strips comments and handles CRLF', async () => {
  const events = [];
  const stream = streamOf(': keepalive\r\n\r\ndata: {"a":1}\r\ndata: {"b":2}\r\n\r\n');
  for await (const event of parseSse(stream)) events.push(event);
  assert.deepEqual(events, [{ event: 'message', data: '{"a":1}\n{"b":2}' }]);
});

test('emits trailing event without final blank line', async () => {
  const events = [];
  for await (const event of parseSse(streamOf('data: tail'))) events.push(event);
  assert.deepEqual(events, [{ event: 'message', data: 'tail' }]);
});

test('handles multi-byte characters split between chunks', async () => {
  const bytes = new TextEncoder().encode('data: {"t":"café ☕"}\n\n');
  const split = bytes.indexOf(0xc3) + 1;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, split));
      controller.enqueue(bytes.slice(split));
      controller.close();
    },
  });
  const events = [];
  for await (const event of parseSse(stream)) events.push(event);
  assert.equal(JSON.parse(events[0].data).t, 'café ☕');
});
