import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGenerateBody, replaceMacros } from '../src/janitor/payload.js';

const profile = { id: 'user-1', name: 'Sam', user_name: 'sam' };
const chat = { id: 'chat-1', character_id: 'char-1', user_id: 'user-1', summary: '' };

test('replaceMacros replaces user, bot and pronoun tokens case-insensitively', () => {
  const out = replaceMacros('{{char}} hugs {{USER}} and {{obj}} smiles.', 'Alice', 'Bob', {
    subjective: 'she',
    objective: 'her',
    possessive: 'her',
    possessivePronoun: 'hers',
    reflexive: 'herself',
  });
  assert.equal(out, 'Bob hugs Alice and her smiles.');
});

test('buildGenerateBody mirrors the web NEW-chat request', () => {
  const botGreeting = { id: 'm0', chat_id: 'chat-1', character_id: 'char-1', is_bot: true, is_main: true, message: 'Hello {{user}}, I am {{char}}.', created_at: '2026-01-01T00:00:00.000Z' };
  const question = { id: 'm1', chat_id: 'chat-1', is_bot: false, is_main: true, message: 'Hi there', created_at: '2026-01-01T00:00:01.000Z', metadata: { persona_id: 'persona-1', persona_name: 'Kit' } };
  const body = buildGenerateBody({
    userConfig: { api: 'janitor', generation_settings: { temperature: 0.8, max_new_token: 300 } },
    profile,
    chat: { ...chat, persona_id: 'persona-1' },
    chatMessages: [botGreeting, question],
    newMessage: 'Hi there',
    personas: [{ id: 'persona-1', name: 'Kit', appearance: 'violet hair', pronouns: { subjective: 'she' } }],
    characterName: 'Bob',
  });

  assert.equal(body.generateMode, 'NEW');
  assert.equal(body.generateType, 'CHAT');
  assert.equal(body.clientPlatform, 'web');
  assert.equal(body.chat.id, 'chat-1');
  assert.equal(body.chat.character_id, 'char-1');
  assert.equal(body.chat.persona_id, 'persona-1');
  assert.equal(body.chatMessages.length, 2);
  assert.equal(body.chatMessages[0].message, 'Hello Kit, I am Bob.');
  assert.equal(body.chatMessages[0].character_id, 'char-1');

  const sentQuestion = body.chatMessages[1];
  assert.equal(sentQuestion.is_bot, false);
  assert.equal(sentQuestion.persona_id, 'persona-1');
  assert.equal(sentQuestion.character_id, undefined);
  assert.equal(sentQuestion.id, 'm1');

  assert.equal(body.userConfig.generation_settings.temperature, 0.8);
  assert.equal(body.userConfig.generation_settings.max_new_token, 300);
  assert.equal(body.userConfig.generation_settings.context_length, 50000);
  assert.equal(body.profile.id, 'user-1');
  assert.deepEqual(body.profiles, [{
    type: 'persona',
    id: 'persona-1',
    name: 'Kit',
    pronouns: { subjective: 'she' },
    appearance: 'violet hair',
  }]);
  assert.deepEqual(body.personas, [{
    id: 'persona-1',
    name: 'Kit',
    pronouns: { subjective: 'she' },
    appearance: 'violet hair',
    user_id: 'user-1',
  }]);
});

test('buildGenerateBody uses the profile when the prompt has no persona', () => {
  const body = buildGenerateBody({
    userConfig: {},
    profile: { id: 'user-1', name: 'Sam', user_name: 'sam', profile: 'green coat' },
    chat: { ...chat, persona_id: 'profile' },
    chatMessages: [],
    newMessage: 'Hello',
  });
  assert.equal(body.personas, undefined);
  assert.equal(body.profile.user_appearance, 'green coat');
  assert.equal(body.profile.user_name, 'sam');
  assert.deepEqual(body.profiles, [{
    type: 'profile',
    id: 'user-1',
    name: 'Sam',
    appearance: 'green coat',
    user_name: 'sam',
  }]);
  assert.equal(body.chatMessages.length, 1);
  assert.equal(body.chatMessages[0].message, 'Hello');
  assert.equal(body.chatMessages[0].persona_id, undefined);
});

test('buildGenerateBody appends the question when messages only hold the greeting', () => {
  const body = buildGenerateBody({
    userConfig: {},
    profile,
    chat,
    chatMessages: [{ id: 'm0', chat_id: 'chat-1', character_id: 'char-1', is_bot: true, is_main: true, message: 'Welcome.', created_at: '2026-01-01T00:00:00.000Z' }],
    newMessage: 'My question',
  });
  assert.equal(body.chatMessages.length, 2);
  assert.equal(body.chatMessages[1].message, 'My question');
  assert.equal(body.chatMessages[1].created_at, undefined);
});

test('buildGenerateBody merges adjacent same-sender messages with blank lines', () => {
  const body = buildGenerateBody({
    userConfig: {},
    profile,
    chat,
    chatMessages: [
      { id: 'm0', chat_id: 'chat-1', character_id: 'char-1', is_bot: true, is_main: true, message: 'One.', created_at: 't0' },
      { id: 'm1', chat_id: 'chat-1', character_id: 'char-1', is_bot: true, is_main: true, message: 'Two.', created_at: 't1' },
      { id: 'm2', chat_id: 'chat-1', is_bot: false, is_main: true, message: 'Question', created_at: 't2' },
    ],
    newMessage: 'Question',
  });
  assert.equal(body.chatMessages.length, 2);
  assert.equal(body.chatMessages[0].message, 'One.\n\nTwo.');
  assert.equal(body.chatMessages[1].message, 'Question');
});

test('buildGenerateBody keeps custom profile name out of the user message when persona is active', () => {
  const body = buildGenerateBody({
    userConfig: { api: 'openai' },
    profile,
    chat: { ...chat, persona_id: 'persona-1' },
    chatMessages: [{ id: 'm0', chat_id: 'chat-1', character_id: 'char-1', is_bot: true, is_main: true, message: 'Hi {{user}}', created_at: 't0' }],
    newMessage: 'Hi there',
    personas: [{ id: 'persona-1', name: 'Kit', appearance: 'violet hair' }],
    characterName: 'Bob',
  });
  assert.equal(body.chatMessages[0].message, 'Hi Kit');
  assert.equal(body.personas.length, 1);
  assert.equal(body.profile.user_appearance, undefined);
});
