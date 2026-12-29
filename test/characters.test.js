import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JanitorClient, JanitorError } from '../src/janitor/client.js';
import { CharacterScanJobs, characterImageUrl, htmlToText, scanCharacters } from '../src/janitor/characters.js';
import { CharacterCache } from '../src/janitor/character-cache.js';

test('JanitorClient character endpoints use the right HAMPTER paths and auth', async () => {
  const calls = [];
  const client = new JanitorClient({
    getSession: async () => ({ accessToken: 'tok-123' }),
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  await client.listOwnedCharacters({ page: 2 });
  await client.getFavoriteCharacters();
  await client.getChatCharacters();
  await client.getChatCharacters({ page: 2, pageSize: 30 });
  await client.listCharacterChats('char/with space', { page: 2, pageSize: 10, sortDirection: 'asc' });
  await client.getCharacter('char/with space');

  assert.deepEqual(
    calls.map((call) => `${call.init.method} ${call.url}`),
    [
      'GET https://janitorai.com/hampter/characters/v2/mine?page=2',
      'GET https://janitorai.com/hampter/favorites/myfavorites',
      'GET https://janitorai.com/hampter/chats/character-chats?sortBy=latest&includePublishedCount=true',
      'GET https://janitorai.com/hampter/chats/character-chats?page=2&pageSize=30&sortBy=latest&includePublishedCount=true',
      'GET https://janitorai.com/hampter/chats/character/char%2Fwith%20space/chats?page=2&pageSize=10&sortDirection=asc',
      'GET https://janitorai.com/hampter/characters/char%2Fwith%20space',
    ],
  );
  for (const call of calls) {
    assert.equal(call.init.headers.authorization, 'Bearer tok-123');
    assert.equal(call.init.headers.apikey.length > 20, true);
  }
});

test('htmlToText converts JanitorAI HTML descriptions and decodes entities', () => {
  assert.equal(
    htmlToText('<p>Hello &amp; welcome</p><ul><li>One</li><li>Two</li></ul>'),
    'Hello & welcome\n- One\n- Two',
  );
  assert.equal(htmlToText('A &lt; B &amp; C &#39;quoted&#39;'), "A < B & C 'quoted'");
  assert.equal(htmlToText('<p>Line<br>Break</p><p>Next</p>'), 'Line\nBreak\nNext');
  assert.equal(htmlToText('  plain text\n\n\nkept  '), 'plain text\n\nkept');
  assert.equal(htmlToText('<script>alert(1)</script><p>Safe</p>'), 'Safe');
  assert.equal(htmlToText(null), '');
});

test('characterImageUrl builds JanitorAI CDN URLs', () => {
  assert.equal(characterImageUrl('abc.webp'), 'https://ella.janitorai.com/bot-avatars/abc.webp?width=600');
  assert.equal(characterImageUrl('file name.webp', 400), 'https://ella.janitorai.com/bot-avatars/file%20name.webp?width=400');
  assert.equal(characterImageUrl('https://example.com/a.png'), 'https://example.com/a.png');
  assert.equal(characterImageUrl(''), '');
  assert.equal(characterImageUrl(null), '');
});

function createScanClient(details) {
  const calls = [];
  return {
    calls,
    async listOwnedCharacters({ page } = {}) {
      calls.push(['owned', page]);
      if (page === 1) {
        return {
          data: [
            {
              id: 'a',
              name: 'Alice',
              avatar: 'a.webp',
              description: '<p>List desc</p>',
              creator_id: 'u1',
              creator_name: 'Maker',
              is_public: true,
              is_nsfw: false,
              tags: [{ id: 1, name: '👨 Male' }],
              custom_tags: ['custom'],
            },
            {
              id: 'b',
              name: 'Bob',
              avatar: 'b.webp',
              description: '<p>Private desc</p>',
              is_public: false,
              tags: [],
            },
          ],
          size: 2,
          total: 3,
        };
      }
      if (page === 2) {
        return {
          data: [
            {
              id: 'f',
              name: 'Failed Detail',
              avatar: 'f.webp',
              description: '<p>Still readable</p>',
              is_public: true,
            },
          ],
          size: 2,
          total: 3,
        };
      }
      return { data: [], size: 2, total: 3 };
    },
    async getFavoriteCharacters() {
      calls.push(['favorites']);
      return {
        favorites: [
          { character: { id: 'a', name: 'Alice', avatar: 'a.webp', description: 'dupe' } },
          { character_id: 'c' },
          { name: 'No Id' },
        ],
      };
    },
    async getChatCharacters() {
      calls.push(['chats']);
      return {
        characters: [
          { character_id: 'a', name: 'Alice Chat', avatar: 'a.webp' },
          { character_id: 'd', name: 'Deleted One', avatar: 'd.webp', is_deleted: true },
          { character_id: 'e', name: 'Missing Details', avatar: 'e.webp' },
        ],
        totalChats: 3,
      };
    },
    async getCharacter(id) {
      calls.push(['detail', id]);
      const entry = details[id];
      if (entry instanceof Error) throw entry;
      return entry;
    },
  };
}

test('scanCharacters gathers owned, favorite, and chat characters with per-character errors', async () => {
  const details = {
    a: {
      id: 'a',
      name: 'Alice',
      avatar: 'a.webp',
      description: '<p>Detail desc</p>',
      creator_id: 'u1',
      creator_name: 'Maker',
      is_public: true,
      is_nsfw: false,
      tags: [{ name: '👨 Male' }],
      custom_tags: ['custom', 'extra'],
      personality: '<p>Kind</p>',
      scenario: 'S',
      first_messages: ['Hello there', 'Alt hi'],
      first_message: 'Legacy first message',
      example_dialogs: '<p>Ex</p>',
    },
    b: {
      id: 'b',
      name: 'Bob',
      avatar: 'b.webp',
      description: '<p>Private &amp; hidden</p>',
      is_public: false,
      is_nsfw: true,
      tags: [{ name: 'Tag' }],
      custom_tags: [],
      personality: null,
      scenario: null,
      first_message: null,
      first_messages: null,
      example_dialogs: null,
    },
    f: new Error('JanitorAI returned 500'),
    c: { id: 'c', name: 'Fav Only', avatar: 'c.webp', description: 'Fav desc', is_public: true, tags: [] },
    d: new Error('JanitorAI returned 404'),
    e: new Error('Temporary failure'),
  };
  const client = createScanClient(details);
  const progress = [];
  const result = await scanCharacters(client, { onProgress: (patch) => progress.push(patch) });

  assert.equal(result.found, 7);
  assert.equal(result.read, 4);
  assert.equal(result.failed, 3);
  assert.equal(result.characters.length, 4);
  assert.deepEqual(result.characters.map((item) => item.id), ['a', 'b', 'f', 'c']);
  assert.deepEqual(result.failures.map((item) => item.id), [null, 'd', 'e']);
  assert.deepEqual(result.sources, {
    owned: { label: 'Your characters', found: 3, error: null },
    favorites: { label: 'Favorites', found: 2, error: null },
    chats: { label: 'Chat characters', found: 3, error: null },
  });
  assert.ok(Date.parse(result.generatedAt) > 0);

  const alice = result.characters[0];
  assert.equal(alice.name, 'Alice');
  assert.equal(alice.avatar, 'a.webp');
  assert.equal(alice.imageUrl, 'https://ella.janitorai.com/bot-avatars/a.webp?width=600');
  assert.equal(alice.description, 'Detail desc');
  assert.equal(alice.personality, 'Kind');
  assert.equal(alice.scenario, 'S');
  assert.equal(alice.firstMessage, 'Hello there');
  assert.deepEqual(alice.alternateGreetings, ['Alt hi']);
  assert.equal(alice.exampleDialogs, 'Ex');
  assert.deepEqual(alice.tags, ['👨 Male', 'custom', 'extra']);
  assert.deepEqual(alice.sources, ['owned', 'favorites', 'chats']);
  assert.equal(alice.owned, true);
  assert.equal(alice.creatorName, 'Maker');
  assert.equal(alice.status, 'ready');
  assert.equal(alice.warning, null);

  const bob = result.characters[1];
  assert.equal(bob.description, 'Private & hidden');
  assert.equal(bob.isPublic, false);
  assert.equal(bob.isNsfw, true);
  assert.equal(bob.personality, '');
  assert.equal(bob.firstMessage, '');
  assert.equal(bob.owned, true);
  assert.deepEqual(bob.sources, ['owned']);
  assert.deepEqual(bob.tags, ['Tag']);

  const partial = result.characters[2];
  assert.equal(partial.id, 'f');
  assert.equal(partial.status, 'partial');
  assert.equal(partial.description, 'Still readable');
  assert.match(partial.warning, /JanitorAI returned 500/);

  const favoriteOnly = result.characters[3];
  assert.equal(favoriteOnly.id, 'c');
  assert.equal(favoriteOnly.owned, false);
  assert.deepEqual(favoriteOnly.sources, ['favorites']);
  assert.equal(favoriteOnly.description, 'Fav desc');
  assert.equal(favoriteOnly.imageUrl, 'https://ella.janitorai.com/bot-avatars/c.webp?width=600');

  assert.deepEqual(result.failures[0], {
    id: null,
    name: 'No Id',
    sources: ['favorites'],
    reason: 'JanitorAI did not return a character id.',
  });
  assert.equal(result.failures[1].id, 'd');
  assert.equal(result.failures[1].name, 'Deleted One');
  assert.match(result.failures[1].reason, /marked as deleted.*JanitorAI returned 404/);
  assert.equal(result.failures[2].id, 'e');
  assert.equal(result.failures[2].reason, 'Temporary failure');

  assert.deepEqual(
    client.calls.filter(([type]) => type === 'detail').map(([, id]) => id),
    ['a', 'b', 'f', 'c', 'd', 'e'],
  );
  assert.deepEqual(
    client.calls.filter(([type]) => type === 'owned').map(([, page]) => page),
    [1, 2],
  );

  const detailReports = progress.filter((patch) => patch.phase === 'details');
  assert.equal(detailReports[0].found, 7);
  assert.equal(detailReports[0].total, 6);
  assert.equal(detailReports[0].processed, 0);
  assert.equal(detailReports[0].failed, 1);
  assert.ok(detailReports.some((patch) => patch.message === 'Reading 2 of 6: Bob...'));
  const done = progress.at(-1);
  assert.equal(done.phase, 'done');
  assert.equal(done.found, 7);
  assert.equal(done.processed, 6);
  assert.equal(done.total, 6);
  assert.equal(done.read, 4);
  assert.equal(done.failed, 3);
  assert.equal(done.message, 'Scan complete.');
});

test('scanCharacters reads favorite id lists and pages through chat characters', async () => {
  const calls = [];
  const details = {
    f1: {
      id: 'f1',
      name: 'Fav One',
      avatar: 'f1.webp',
      description: '<p>Fav bio</p>',
      personality: '<p>Fav persona</p>',
      is_public: true,
      first_messages: ['Hello', 'Alt hi'],
      first_message: 'Legacy hello',
    },
    f2: {
      id: 'f2',
      name: 'Fav Two',
      avatar: 'f2.webp',
      description: '',
      personality: '',
      is_public: false,
      first_messages: ['Hi'],
    },
    c1: { id: 'c1', name: 'Chat One', avatar: 'c1.webp', description: 'Chat bio', is_public: true },
    c2: { id: 'c2', name: 'Chat Two', avatar: 'c2.webp', description: 'Chat bio' },
    c3: { id: 'c3', name: 'Chat Three', avatar: 'c3.webp', description: 'Chat bio' },
  };
  const client = {
    async listOwnedCharacters() {
      return { data: [], size: 30, total: 0 };
    },
    async getFavoriteCharacters() {
      calls.push(['favorites']);
      return { favorite_character_ids: ['f1', 'f2', 'f1', 'gone'] };
    },
    async getChatCharacters({ page, pageSize } = {}) {
      calls.push(['chats', page, pageSize]);
      if (page === 1) {
        return {
          characters: [
            { character_id: 'c1', name: 'Chat One', avatar: 'c1.webp', is_public: true },
            { character_id: 'c2', name: 'Chat Two', avatar: 'c2.webp' },
          ],
          page: 1,
          hasMore: true,
          totalCharacters: 3,
          totalChats: 5,
        };
      }
      return {
        characters: [{ character_id: 'c3', name: 'Chat Three', avatar: 'c3.webp' }],
        page: 2,
        hasMore: false,
        totalCharacters: 3,
        totalChats: 5,
      };
    },
    async getCharacter(id) {
      calls.push(['detail', id]);
      if (id === 'gone') throw new JanitorError('JanitorAI returned 404', { status: 404, code: 'HTTP_404' });
      return details[id];
    },
  };

  const result = await scanCharacters(client);

  assert.equal(result.found, 6);
  assert.equal(result.read, 5);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.sources, {
    owned: { label: 'Your characters', found: 0, error: null },
    favorites: { label: 'Favorites', found: 3, error: null },
    chats: { label: 'Chat characters', found: 3, error: null },
  });
  assert.deepEqual(result.characters.map((item) => item.id), ['f1', 'f2', 'c1', 'c2', 'c3']);
  assert.deepEqual(result.failures, [
    {
      id: 'gone',
      name: 'Character gone',
      sources: ['favorites'],
      reason: 'JanitorAI returned 404',
    },
  ]);
  const fav = result.characters[0];
  assert.equal(fav.owned, false);
  assert.deepEqual(fav.sources, ['favorites']);
  assert.equal(fav.description, 'Fav bio');
  assert.equal(fav.personality, 'Fav persona');
  assert.equal(fav.firstMessage, 'Hello');
  assert.deepEqual(fav.alternateGreetings, ['Alt hi']);
  assert.deepEqual(result.characters[2].sources, ['chats']);
  assert.equal(result.characters[2].owned, false);
  assert.deepEqual(
    calls.filter(([type]) => type === 'chats'),
    [
      ['chats', 1, 30],
      ['chats', 2, 30],
    ],
  );
  assert.deepEqual(
    calls.filter(([type]) => type === 'detail').map(([, id]) => id),
    ['f1', 'f2', 'gone', 'c1', 'c2', 'c3'],
  );
});

test('scanCharacters stops paging on duplicate pages and respects maxPages', async () => {
  const repeated = [];
  const repeatedClient = {
    async listOwnedCharacters({ page }) {
      repeated.push(page);
      return {
        data: [{ id: 'x', name: 'Same', avatar: 'x.webp', description: 'desc' }],
      };
    },
    async getFavoriteCharacters() {
      return [];
    },
    async getChatCharacters() {
      return { characters: [] };
    },
    async getCharacter(id) {
      return { id, name: 'Same', avatar: 'x.webp', description: 'desc' };
    },
  };
  const repeatedResult = await scanCharacters(repeatedClient);
  assert.deepEqual(repeated, [1, 2]);
  assert.equal(repeatedResult.found, 1);
  assert.equal(repeatedResult.read, 1);

  const capped = [];
  const cappedClient = {
    async listOwnedCharacters({ page }) {
      capped.push(page);
      return {
        data: [{ id: `id-${page}`, name: `Char ${page}`, avatar: `c${page}.webp`, description: 'desc' }],
        size: 1,
      };
    },
    async getFavoriteCharacters() {
      return [];
    },
    async getChatCharacters() {
      return { characters: [] };
    },
    async getCharacter(id) {
      return { id, name: id, avatar: `${id}.webp`, description: 'desc' };
    },
  };
  const cappedResult = await scanCharacters(cappedClient, { maxPages: 2 });
  assert.deepEqual(capped, [1, 2]);
  assert.equal(cappedResult.found, 2);
});

test('scanCharacters keeps readable sources when one source fails', async () => {
  const client = {
    async listOwnedCharacters() {
      throw new JanitorError('Owned characters are unavailable.', { code: 'HTTP_500' });
    },
    async getFavoriteCharacters() {
      return [{ id: 'c', name: 'Fav', avatar: 'c.webp', description: 'Fav desc' }];
    },
    async getChatCharacters() {
      throw new JanitorError('Chat characters are unavailable.', { code: 'HTTP_502' });
    },
    async getCharacter(id) {
      return { id, name: 'Fav', avatar: 'c.webp', description: 'Fav desc' };
    },
  };
  const result = await scanCharacters(client);
  assert.equal(result.found, 1);
  assert.equal(result.read, 1);
  assert.equal(result.sources.owned.error, 'Owned characters are unavailable.');
  assert.equal(result.sources.favorites.error, null);
  assert.equal(result.sources.chats.error, 'Chat characters are unavailable.');
  assert.equal(result.characters[0].id, 'c');
});

test('scanCharacters rejects when signed out or every source fails', async () => {
  const signedOut = {
    async listOwnedCharacters() {
      throw new JanitorError('Not signed in to JanitorAI.', { code: 'NOT_AUTHENTICATED' });
    },
    async getFavoriteCharacters() {
      throw new JanitorError('Not signed in to JanitorAI.', { code: 'NOT_AUTHENTICATED' });
    },
    async getChatCharacters() {
      throw new JanitorError('Not signed in to JanitorAI.', { code: 'NOT_AUTHENTICATED' });
    },
    async getCharacter() {
      throw new Error('unused');
    },
  };
  await assert.rejects(() => scanCharacters(signedOut), (err) => err.code === 'NOT_AUTHENTICATED');

  const broken = {
    async listOwnedCharacters() {
      throw new Error('owned down');
    },
    async getFavoriteCharacters() {
      throw new Error('favorites down');
    },
    async getChatCharacters() {
      throw new Error('chats down');
    },
    async getCharacter() {
      throw new Error('unused');
    },
  };
  await assert.rejects(() => scanCharacters(broken), /Could not scan JanitorAI characters: owned down/);
});

test('scanCharacters tolerates empty results and throwing progress listeners', async () => {
  const client = {
    async listOwnedCharacters() {
      return { data: [], size: 20, total: 0 };
    },
    async getFavoriteCharacters() {
      return { data: [] };
    },
    async getChatCharacters() {
      return { characters: [] };
    },
    async getCharacter() {
      throw new Error('unused');
    },
  };
  const result = await scanCharacters(client, {
    onProgress: () => {
      throw new Error('listener failed');
    },
  });
  assert.equal(result.found, 0);
  assert.equal(result.read, 0);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.characters, []);
  assert.deepEqual(result.failures, []);
});

test('CharacterScanJobs tracks progress, reuses a running scan, and expires finished jobs', async () => {
  let now = 1000;
  let scanCalls = 0;
  const finished = [];
  const jobs = new CharacterScanJobs({
    scan: async ({ onProgress }) => {
      scanCalls += 1;
      onProgress({ phase: 'details', found: 2, processed: 1, total: 2, read: 1, failed: 0, message: 'Reading 2 of 2: Bob...' });
      await Promise.resolve();
      return {
        found: 2,
        read: 1,
        failed: 1,
        characters: [{ id: 'a' }],
        failures: [{ id: 'b', reason: 'Nope' }],
        sources: {},
      };
    },
    onFinish: (job) => finished.push({ status: job.status, result: job.result }),
    ttlMs: 5000,
    now: () => now,
    createId: () => 'job-1',
  });

  const first = jobs.start();
  assert.equal(first.jobId, 'job-1');
  assert.equal(first.reused, false);
  assert.equal(first.status, 'running');
  assert.equal(first.progress.phase, 'starting');

  const second = jobs.start();
  assert.equal(second.reused, true);
  assert.equal(second.jobId, 'job-1');
  assert.equal(scanCalls, 0);

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scanCalls, 1);
  const done = jobs.get('job-1');
  assert.equal(done.status, 'done');
  assert.equal(done.progress.phase, 'done');
  assert.equal(done.progress.found, 2);
  assert.equal(done.progress.processed, 2);
  assert.equal(done.progress.read, 1);
  assert.equal(done.progress.failed, 1);
  assert.equal(done.progress.message, 'Scan complete.');
  assert.equal(done.result.read, 1);
  assert.equal(done.result.failures[0].id, 'b');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'done');
  assert.equal(jobs.get('missing'), null);

  now += 4999;
  assert.equal(jobs.get('job-1').status, 'done');
  now += 1;
  assert.equal(jobs.get('job-1'), null);
});

test('scanCharacters marks hidden non-owned definitions without hiding owned or shared definitions', async () => {
  const details = {
    owned: {
      id: 'owned',
      name: 'Owned',
      avatar: 'owned.webp',
      description: 'Owned bio',
      personality: 'Owned persona',
      showdefinition: false,
      showDefinitionOverride: true,
    },
    visible: {
      id: 'visible',
      name: 'Visible',
      avatar: 'visible.webp',
      description: 'Visible bio',
      personality: 'Visible persona',
      showdefinition: true,
      showDefinitionOverride: false,
    },
    hidden: {
      id: 'hidden',
      name: 'Hidden',
      avatar: 'hidden.webp',
      description: 'Hidden bio',
      personality: '',
      first_messages: [null],
      showdefinition: false,
      showDefinitionOverride: false,
    },
    override: {
      id: 'override',
      name: 'Override',
      avatar: 'override.webp',
      description: 'Override bio',
      personality: 'Override persona',
      showdefinition: false,
      showDefinitionOverride: true,
    },
  };
  const client = {
    async listOwnedCharacters() {
      return { data: [{ id: 'owned', name: 'Owned', avatar: 'owned.webp', description: 'Owned bio' }], size: 30, total: 1 };
    },
    async getFavoriteCharacters() {
      return { favorite_character_ids: ['visible', 'override'] };
    },
    async getChatCharacters() {
      return { characters: [{ character_id: 'hidden', name: 'Hidden', avatar: 'hidden.webp' }], totalCharacters: 1, hasMore: false };
    },
    async getCharacter(id) {
      return details[id];
    },
  };
  const result = await scanCharacters(client);
  const byId = Object.fromEntries(result.characters.map((character) => [character.id, character]));
  assert.equal(byId.owned.definitionHidden, false);
  assert.equal(byId.visible.definitionHidden, false);
  assert.equal(byId.override.definitionHidden, false);
  assert.equal(byId.hidden.definitionHidden, true);
  assert.equal(byId.hidden.personality, '');
  assert.equal(byId.hidden.firstMessage, '');
  assert.equal(byId.hidden.description, 'Hidden bio');
});

test('CharacterCache persists synced characters to disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'janitavern-cache-'));
  try {
    const file = path.join(dir, 'character-cache.json');
    let tick = 0;
    const cache = new CharacterCache(file, { now: () => `2026-12-29T00:00:0${tick += 1}.000Z` });
    assert.equal(cache.count, 0);
    assert.equal(cache.has('c1'), false);
    assert.equal(cache.setMany([]), false);
    assert.equal(
      cache.setMany([
        { id: 'c1', name: 'Mira', avatar: 'mira.webp', creatorName: 'Tester', description: 'Bio' },
        { id: 'c2', name: 'Nova', avatar: 'nova.webp' },
        { name: 'No id' },
      ]),
      true,
    );
    assert.equal(cache.count, 2);
    assert.equal(cache.has('c1'), true);
    assert.equal(cache.get('c2').name, 'Nova');
    assert.equal(cache.get('c2').syncedAt, '2026-12-29T00:00:01.000Z');
    assert.equal(cache.updatedAt, '2026-12-29T00:00:01.000Z');

    const reloaded = new CharacterCache(file, { now: () => '2026-12-29T00:00:04.000Z' });
    assert.equal(reloaded.count, 2);
    assert.equal(reloaded.get('c1').creatorName, 'Tester');
    assert.equal(reloaded.get('c1').description, undefined);
    assert.equal(reloaded.get('c1').syncedAt, '2026-12-29T00:00:01.000Z');
    assert.deepEqual(reloaded.summary().characters.map((item) => item.id).sort(), ['c1', 'c2']);
    assert.equal(/description|Bio/.test(fs.readFileSync(file, 'utf8')), false);

    reloaded.setMany([{ id: 'c1', name: 'Mira Updated', avatar: 'mira.webp' }]);
    assert.equal(reloaded.get('c1').name, 'Mira Updated');
    assert.equal(reloaded.get('c1').syncedAt, '2026-12-29T00:00:01.000Z');
    assert.equal(reloaded.get('c1').lastSyncedAt, '2026-12-29T00:00:04.000Z');

    fs.writeFileSync(file, '{broken json');
    const recovered = new CharacterCache(file);
    assert.equal(recovered.count, 0);
    assert.deepEqual(recovered.summary(), { count: 0, updatedAt: null, characters: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quick scans skip cached characters and only full scans refresh previously synced ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'janitavern-quick-'));
  try {
    const cache = new CharacterCache(path.join(dir, 'character-cache.json'));
    const detailCalls = [];
    let favoriteIds = ['c'];
    const entries = {
      a: { id: 'a', name: 'Alice', avatar: 'a.webp', description: 'A', personality: 'PA', showdefinition: true },
      b: { id: 'b', name: 'Bob', avatar: 'b.webp', description: 'B', personality: 'PB', showdefinition: true },
      c: { id: 'c', name: 'Cara', avatar: 'c.webp', description: 'C', personality: 'PC', showdefinition: true },
      d: { id: 'd', name: 'Dana', avatar: 'd.webp', description: 'D', personality: 'PD', showdefinition: true },
      e: { id: 'e', name: 'Evan', avatar: 'e.webp', description: 'E', personality: 'PE', showdefinition: true },
    };
    const client = {
      async listOwnedCharacters() {
        return {
          data: [
            { id: 'a', name: 'Alice', avatar: 'a.webp', description: 'A' },
            { id: 'b', name: 'Bob', avatar: 'b.webp', description: 'B' },
          ],
          size: 2,
          total: 2,
        };
      },
      async getFavoriteCharacters() {
        return { favorite_character_ids: favoriteIds };
      },
      async getChatCharacters() {
        return { characters: [{ character_id: 'd', name: 'Dana', avatar: 'd.webp' }], totalCharacters: 1, hasMore: false };
      },
      async getCharacter(id) {
        detailCalls.push(id);
        return entries[id];
      },
    };

    const progress = [];
    const full = await scanCharacters(client, { cache, onProgress: (patch) => progress.push(patch) });
    assert.equal(full.mode, 'full');
    assert.equal(full.discovered, 4);
    assert.equal(full.skipped, 0);
    assert.equal(full.found, 4);
    assert.equal(full.read, 4);
    assert.equal(full.cacheSize, 4);
    assert.deepEqual(detailCalls, ['a', 'b', 'c', 'd']);
    assert.equal(cache.count, 4);

    detailCalls.length = 0;
    const quickProgress = [];
    const quickEmpty = await scanCharacters(client, {
      mode: 'quick',
      cache,
      onProgress: (patch) => quickProgress.push(patch),
    });
    assert.equal(quickEmpty.mode, 'quick');
    assert.equal(quickEmpty.discovered, 4);
    assert.equal(quickEmpty.skipped, 4);
    assert.equal(quickEmpty.found, 0);
    assert.equal(quickEmpty.read, 0);
    assert.equal(quickEmpty.characters.length, 0);
    assert.equal(quickEmpty.cacheSize, 4);
    assert.deepEqual(detailCalls, []);
    assert.ok(quickProgress.some((patch) => patch.skipped === 4 && /previously synced skipped/.test(patch.message || '')));

    favoriteIds = ['c', 'e'];
    detailCalls.length = 0;
    const quickNew = await scanCharacters(client, { mode: 'quick', cache });
    assert.equal(quickNew.discovered, 5);
    assert.equal(quickNew.skipped, 4);
    assert.equal(quickNew.found, 1);
    assert.equal(quickNew.read, 1);
    assert.deepEqual(quickNew.characters.map((item) => item.id), ['e']);
    assert.deepEqual(detailCalls, ['e']);
    assert.equal(cache.count, 5);
    assert.equal(cache.has('e'), true);

    detailCalls.length = 0;
    const fullAgain = await scanCharacters(client, { mode: 'full', cache });
    assert.equal(fullAgain.mode, 'full');
    assert.equal(fullAgain.discovered, 5);
    assert.equal(fullAgain.skipped, 0);
    assert.equal(fullAgain.found, 5);
    assert.deepEqual(detailCalls, ['a', 'b', 'c', 'e', 'd']);
    assert.equal(cache.count, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CharacterScanJobs passes scan options through to the scanner', async () => {
  let received = null;
  const jobs = new CharacterScanJobs({
    scan: async (options) => {
      received = options;
      return { found: 0, read: 0, failed: 0, characters: [], failures: [], sources: {} };
    },
    createId: () => 'job-options',
  });
  const started = jobs.start({ mode: 'quick' });
  assert.equal(started.progress.message, 'Starting quick character scan...');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(received.mode, 'quick');
  assert.equal(typeof received.onProgress, 'function');
});

test('CharacterScanJobs records scan failures as job errors', async () => {
  const finished = [];
  const jobs = new CharacterScanJobs({
    scan: async () => {
      throw new JanitorError('Not signed in to JanitorAI.', { code: 'NOT_AUTHENTICATED' });
    },
    onFinish: (job) => finished.push(job),
    createId: () => 'job-err',
  });
  const started = jobs.start();
  assert.equal(started.status, 'running');
  await new Promise((resolve) => setImmediate(resolve));
  const failed = jobs.get('job-err');
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'Not signed in to JanitorAI.');
  assert.equal(failed.progress.phase, 'error');
  assert.equal(failed.progress.message, 'Not signed in to JanitorAI.');
  assert.equal(failed.result, undefined);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, 'error');
  assert.equal(finished[0].error, 'Not signed in to JanitorAI.');
});
