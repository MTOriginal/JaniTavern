import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChatExport,
  buildChatFileName,
  buildChatHtml,
  collectTranscriptMessages,
  convertChatHtmlToSillyTavernJson,
  parseChatHtml,
} from '../src/chat-export.js';

function sampleView() {
  return {
    chat: { id: 'chat-42', character_id: 'char-7', persona_id: 'persona-2' },
    character: { id: 'char-7', name: 'Mira' },
    personas: [
      { id: 'persona-1', name: 'Kit' },
      { id: 'persona-2', name: 'Nino' },
    ],
    // Newest-first, as /chats/{id} returns it.
    chatMessages: [
      {
        id: 9,
        is_bot: true,
        is_main: true,
        message: ' part two',
        metadata: { is_continuation: true },
        created_at: '2026-12-27T10:03:00Z',
      },
      {
        id: 8,
        is_bot: true,
        is_main: false,
        message: 'Unselected alternative',
        metadata: {},
        created_at: '2026-12-27T10:02:00Z',
      },
      {
        id: 7,
        is_bot: true,
        is_main: true,
        message: 'Hello <there> & welcome.',
        metadata: {},
        created_at: '2026-12-27T10:01:00Z',
      },
      {
        id: 6,
        is_message: false,
        is_bot: false,
        is_main: true,
        message: 'Hidden context',
        metadata: {},
      },
      {
        id: 5,
        is_bot: false,
        is_main: true,
        message: 'Hi Mira!\nSecond line.',
        metadata: { persona_id: 'persona-1' },
        created_at: '2026-12-27T10:00:00Z',
      },
      {
        id: 4,
        is_bot: false,
        is_main: true,
        message: 'Earlier greeting',
        metadata: {},
        created_at: '2026-12-27T09:59:00Z',
      },
      {
        id: 1,
        is_bot: true,
        is_main: true,
        message: 'Welcome!',
        metadata: {},
        created_at: '2026-12-27T09:58:00Z',
      },
    ],
  };
}

test('collectTranscriptMessages orders oldest-first and folds continuations', () => {
  const transcript = collectTranscriptMessages(sampleView());
  assert.deepEqual(
    transcript.map(({ role, name, text }) => ({ role, name, text })),
    [
      { role: 'assistant', name: 'Mira', text: 'Welcome!' },
      { role: 'user', name: 'Nino', text: 'Earlier greeting' },
      { role: 'user', name: 'Kit', text: 'Hi Mira!\nSecond line.' },
      { role: 'assistant', name: 'Mira', text: 'Hello <there> & welcome. part two' },
    ],
  );
  assert.equal(transcript[0].createdAt, '2026-12-27T09:58:00Z');
  assert.equal(transcript[2].personaId, 'persona-1');
});

test('collectTranscriptMessages keeps the newest bot reply even when JanitorAI has not marked it main yet', () => {
  const view = {
    chat: { id: 'chat-5', character_id: 'char-1', persona_id: 'persona-1' },
    character: { id: 'char-1', name: 'Mira' },
    personas: [{ id: 'persona-1', name: 'Nino' }],
    chatMessages: [
      { id: 5, is_bot: true, is_main: false, message: 'Latest reply', metadata: {} },
      { id: 4, is_bot: false, is_main: true, message: 'Second prompt', metadata: {} },
      { id: 3, is_bot: true, is_main: true, message: 'First reply', metadata: {} },
      { id: 2, is_bot: false, is_main: true, message: 'First prompt', metadata: {} },
      { id: 1, is_bot: true, is_main: true, message: 'Greeting', metadata: {} },
    ],
  };
  const transcript = collectTranscriptMessages(view);
  assert.deepEqual(
    transcript.map(({ role, text }) => ({ role, text })),
    [
      { role: 'assistant', text: 'Greeting' },
      { role: 'user', text: 'First prompt' },
      { role: 'assistant', text: 'First reply' },
      { role: 'user', text: 'Second prompt' },
      { role: 'assistant', text: 'Latest reply' },
    ],
  );
  assert.equal(buildChatExport(view, { chatId: 'chat-5' }).messageCount, 5);
});

test('HTML export round-trips message text through parsing and converts to SillyTavern JSON', () => {
  const view = sampleView();
  const html = buildChatHtml(view, { chatId: 'chat-42', exportedAt: new Date('2026-12-27T12:00:00Z') });
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /id="janitavern-chat-data"/);
  assert.match(html, /Hello &lt;there&gt; &amp; welcome\. part two/);

  const parsed = parseChatHtml(html);
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0].role, 'assistant');
  assert.equal(parsed[2].text, 'Hi Mira!\nSecond line.');
  assert.equal(parsed[3].text, 'Hello <there> & welcome. part two');
  assert.equal(parsed[2].personaId, 'persona-1');

  const json = convertChatHtmlToSillyTavernJson(html);
  assert.deepEqual(json, {
    messages: [
      { userId: 0, msg: 'Welcome!' },
      { userId: 1, msg: 'Earlier greeting' },
      { userId: 1, msg: 'Hi Mira!\nSecond line.' },
      {
        userId: 0,
        msg: 'Hello <there> & welcome. part two',
        swipes: ['Hello <there> & welcome. part two', 'Unselected alternative'],
        swipe_id: 0,
      },
    ],
  });
  const parsedReply = parseChatHtml(html)[3];
  assert.deepEqual(parsedReply.swipes, ['Hello <there> & welcome. part two', 'Unselected alternative']);
  assert.equal(parsedReply.swipeId, 0);
});

function swipeView(options = {}) {
  return {
    chat: { id: 'chat-swipes', character_id: 'char-1', persona_id: 'persona-1' },
    character: {
      id: 'char-1',
      name: 'Mira',
      first_messages: options.firstMessages ?? ['Greeting one', 'Greeting two'],
    },
    personas: [{ id: 'persona-1', name: 'Nino' }],
    // Newest-first, with three consecutive bot alternatives for the latest reply.
    chatMessages: [
      { id: 13, is_bot: true, is_main: false, message: 'Third reply', metadata: {}, created_at: '2026-12-30T08:03:00Z' },
      { id: 12, is_bot: true, is_main: false, message: 'Second reply', metadata: {}, created_at: '2026-12-30T08:02:00Z' },
      { id: 11, is_bot: true, is_main: false, message: 'First reply', metadata: {}, created_at: '2026-12-30T08:01:00Z' },
      { id: 10, is_bot: false, is_main: true, message: 'User prompt', metadata: {}, created_at: '2026-12-30T08:00:00Z' },
      { id: 9, is_bot: true, is_main: true, message: 'Greeting one', metadata: {}, created_at: '2026-12-30T07:55:00Z' },
    ],
  };
}

test('collectTranscriptMessages keeps every reply alternative and greeting swipe', () => {
  const view = swipeView();
  const transcript = collectTranscriptMessages(view);
  assert.equal(transcript.length, 3);
  assert.deepEqual(transcript[0].swipes, ['Greeting one', 'Greeting two']);
  assert.equal(transcript[0].swipeId, 0);
  assert.equal(transcript[2].text, 'Third reply');
  assert.deepEqual(transcript[2].swipes, ['First reply', 'Second reply', 'Third reply']);
  assert.deepEqual(transcript[2].swipeIds, [11, 12, 13]);
  assert.equal(transcript[2].swipeId, 2);
  assert.equal(transcript[2].id, 13);

  const byIndex = collectTranscriptMessages(view, { activeSwipe: { activeIndex: 1 } });
  assert.equal(byIndex[2].text, 'Second reply');
  assert.equal(byIndex[2].swipeId, 1);

  const byId = collectTranscriptMessages(view, { activeSwipe: { activeId: 11 } });
  assert.equal(byId[2].text, 'First reply');
  assert.equal(byId[2].swipeId, 0);
  assert.equal(byId[2].id, 11);
});

test('chat export keeps reply alternatives as SillyTavern swipes with the active swipe', () => {
  const view = swipeView({ firstMessages: ['Greeting one'] });
  const result = buildChatExport(view, {
    chatId: 'chat-swipes',
    exportedAt: new Date('2026-12-30T09:00:00Z'),
    activeSwipe: { activeIndex: 1 },
  });
  assert.equal(result.messageCount, 3);
  assert.deepEqual(result.json.messages, [
    { userId: 0, msg: 'Greeting one' },
    { userId: 1, msg: 'User prompt' },
    {
      userId: 0,
      msg: 'Second reply',
      swipes: ['First reply', 'Second reply', 'Third reply'],
      swipe_id: 1,
    },
  ]);
});

test('parseChatHtml falls back to the embedded data block', () => {
  const html = '<script type="application/json" id="janitavern-chat-data">'
    + JSON.stringify({ messages: [
      { role: 'user', name: 'Sam', text: 'One' },
      { role: 'assistant', name: 'Bot', text: 'Two' },
    ] })
    + '</script>';
  const parsed = parseChatHtml(html);
  assert.deepEqual(parsed.map((message) => [message.role, message.name, message.text]), [
    ['user', 'Sam', 'One'],
    ['assistant', 'Bot', 'Two'],
  ]);
});

test('buildChatExport returns the HTML transcript, JSON chat, count, and a safe file name', () => {
  const exportedAt = new Date('2026-12-27T12:34:56.789Z');
  const result = buildChatExport(sampleView(), { chatId: 'chat-42', exportedAt });
  assert.equal(result.chatId, 'chat-42');
  assert.equal(result.characterId, 'char-7');
  assert.equal(result.characterName, 'Mira');
  assert.equal(result.messageCount, 4);
  assert.equal(result.fileName, 'Mira - 2026-12-27T12-34-56Z.json');
  assert.equal(result.json.messages.length, 4);
  assert.match(result.html, /Mira - JanitorAI chat/);

  assert.equal(buildChatFileName('Bad/Name: "Test"?', exportedAt), 'Bad Name Test - 2026-12-27T12-34-56Z.json');
});
