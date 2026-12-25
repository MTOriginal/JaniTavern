import test from 'node:test';
import assert from 'node:assert/strict';
import { splitThinkContent } from '../src/lib/think.js';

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
