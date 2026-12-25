import test from 'node:test';
import assert from 'node:assert/strict';
import { SUPABASE_STORAGE_KEY } from '../src/janitor/constants.js';
import { sessionFromCookies, sessionFromJson } from '../src/janitor/session.js';

const payload = {
  access_token: 'access-1',
  refresh_token: 'refresh-1',
  expires_at: 1893456000,
  user: { id: 'user-1' },
};

test('sessionFromJson parses plain, base64-prefixed, and malformed payloads', () => {
  assert.deepEqual(sessionFromJson(JSON.stringify(payload)), {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: 1893456000,
    userId: 'user-1',
  });
  assert.deepEqual(sessionFromJson(`base64-${Buffer.from(JSON.stringify(payload)).toString('base64')}`), {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: 1893456000,
    userId: 'user-1',
  });
  assert.equal(sessionFromJson('not json'), null);
  assert.equal(sessionFromJson(JSON.stringify({ user: { id: 'user-1' } })), null);
  assert.equal(sessionFromJson(null), null);
});

test('sessionFromCookies reassembles Supabase cookies chunked across numbered names', () => {
  const encoded = `base64-${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
  const cut = Math.floor(encoded.length / 2);
  const cookies = [
    { name: '__cf_bm', value: 'ignored' },
    { name: `${SUPABASE_STORAGE_KEY}.0`, value: encoded.slice(0, cut) },
    { name: `${SUPABASE_STORAGE_KEY}.1`, value: encoded.slice(cut) },
  ];
  assert.deepEqual(sessionFromCookies(cookies), {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: 1893456000,
    userId: 'user-1',
  });

  const plain = JSON.stringify(payload);
  const plainChunks = [
    { name: `${SUPABASE_STORAGE_KEY}.0`, value: plain.slice(0, 20) },
    { name: `${SUPABASE_STORAGE_KEY}.1`, value: plain.slice(20) },
  ];
  assert.equal(sessionFromCookies(plainChunks).accessToken, 'access-1');
});

test('sessionFromCookies reads a whole cookie and rejects incomplete chunks', () => {
  assert.equal(sessionFromCookies([{ name: SUPABASE_STORAGE_KEY, value: JSON.stringify(payload) }]).accessToken, 'access-1');

  const partial = JSON.stringify(payload).slice(0, 30);
  assert.equal(sessionFromCookies([{ name: `${SUPABASE_STORAGE_KEY}.0`, value: partial }]), null);
  assert.equal(sessionFromCookies([{ name: `${SUPABASE_STORAGE_KEY}.1`, value: 'orphan' }]), null);
  assert.equal(sessionFromCookies([]), null);

  // A malformed whole cookie must not hide a valid chunked session.
  const encoded = `base64-${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
  const mixed = [
    { name: SUPABASE_STORAGE_KEY, value: 'broken' },
    { name: `${SUPABASE_STORAGE_KEY}.0`, value: encoded },
  ];
  assert.equal(sessionFromCookies(mixed).accessToken, 'access-1');
});
