import test from 'node:test';
import assert from 'node:assert/strict';
import { splitThinkContent, streamThinkContent } from '../src/lib/think.js';

const OPEN = '<thi' + 'nk>';
const CLOSE = '</thi' + 'nk>';

test('splitThinkContent returns plain replies unchanged', () => {
  assert.deepEqual(splitThinkContent('  Hello there.  '), {
    content: 'Hello there.',
    thinking: '',
  });
  assert.deepEqual(splitThinkContent(null), { content: '', thinking: '' });
});

test('splitThinkContent separates complete think blocks from the visible reply', () => {
  assert.deepEqual(
    splitThinkContent(`Before ${OPEN}first thought${CLOSE} middle ${OPEN}second thought${CLOSE} after`),
    {
      content: 'Before  middle  after',
      thinking: 'first thought\n\nsecond thought',
    },
  );
});

test('splitThinkContent handles an unclosed think block and case variations', () => {
  assert.deepEqual(splitThinkContent(`Visible ${OPEN.toUpperCase()}still thinking`), {
    content: 'Visible',
    thinking: 'still thinking',
  });
  assert.deepEqual(splitThinkContent(`${CLOSE}clean`), {
    content: 'clean',
    thinking: '',
  });
});

test('streamThinkContent yields visible text while holding partial tags and whitespace', () => {
  assert.equal(streamThinkContent('  Hel'), 'Hel');
  assert.equal(streamThinkContent('  Hello  '), 'Hello');
  assert.equal(streamThinkContent('Hello <thi'), 'Hello');
  assert.equal(streamThinkContent('Hello <think'), 'Hello');
  assert.equal(streamThinkContent(`Hello ${OPEN}secret`), 'Hello');
  assert.equal(streamThinkContent(`Hello ${OPEN}secret</thi`), 'Hello');
  assert.equal(streamThinkContent(`Hello ${OPEN}secret${CLOSE} world`), 'Hello  world');
  assert.equal(streamThinkContent('Hello <thing'), 'Hello <thing');
  assert.equal(streamThinkContent(`Hello${CLOSE} world`), 'Hello world');
});

test('streamThinkContent matches splitThinkContent once a reply finishes', () => {
  const fixtures = [
    '  Plain reply with  spaces  ',
    `Before ${OPEN}first thought${CLOSE} middle ${OPEN.toUpperCase()}second thought${CLOSE} after`,
    `Visible ${OPEN}still thinking`,
    `${CLOSE}clean`,
    `A <THINK class="x">hidden</THINK> B`,
    'Literal <thing> and <t partial',
    `Hello ${OPEN}unfinished without closing bracket`,
    `Hello${CLOSE}world`,
  ];
  for (const raw of fixtures) {
    const finalContent = splitThinkContent(raw).content;
    let streamed = '';
    for (let end = 0; end <= raw.length; end += 1) {
      const next = streamThinkContent(raw.slice(0, end));
      if (next.length > streamed.length && next.startsWith(streamed)) {
        streamed = next;
      }
    }
    // Prefixes can hold back partial tags, but every emitted prefix must be a
    // prefix of the final visible reply.
    assert.ok(finalContent.startsWith(streamed), `streamed "${streamed}" should prefix "${finalContent}"`);
    assert.equal(streamThinkContent(raw), finalContent);
  }
});
