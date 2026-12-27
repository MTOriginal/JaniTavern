import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, SettingsStore, sanitizeSettingsPatch } from '../src/config.js';

test('Settings default to loopback only and persist allowLan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'janitavern-'));
  try {
    const file = path.join(dir, 'settings.json');
    const store = new SettingsStore(file);
    assert.equal(DEFAULT_SETTINGS.allowLan, false);
    assert.equal(store.get().allowLan, false);

    store.update({ allowLan: true });
    const reloaded = new SettingsStore(file);
    assert.equal(reloaded.get().allowLan, true);
    assert.equal(reloaded.get().port, DEFAULT_SETTINGS.port);

    reloaded.update({ allowLan: false });
    assert.equal(new SettingsStore(file).get().allowLan, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Settings keep new-chat and page-switch behavior on by default, keep whole-prompt off, and persist toggles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'janitavern-'));
  try {
    const file = path.join(dir, 'settings.json');
    const store = new SettingsStore(file);
    assert.equal(DEFAULT_SETTINGS.sendNewChat, true);
    assert.equal(DEFAULT_SETTINGS.sendWholePrompt, false);
    assert.equal(DEFAULT_SETTINGS.redirectToNewChat, true);
    assert.equal(DEFAULT_SETTINGS.shortResponses, false);
    assert.equal(store.get().sendNewChat, true);
    assert.equal(store.get().sendWholePrompt, false);
    assert.equal(store.get().redirectToNewChat, true);
    assert.equal(store.get().shortResponses, false);
    assert.equal(store.get().janitorConfig.generation_settings.enable_short_responses, false);

    store.update({ sendNewChat: false, sendWholePrompt: true, redirectToNewChat: false, shortResponses: true });
    const reloaded = new SettingsStore(file);
    assert.equal(reloaded.get().sendNewChat, false);
    assert.equal(reloaded.get().sendWholePrompt, true);
    assert.equal(reloaded.get().redirectToNewChat, false);
    assert.equal(reloaded.get().shortResponses, true);
    assert.equal(reloaded.get().janitorConfig.generation_settings.enable_short_responses, true);

    reloaded.update({ redirectToNewChat: true, sendWholePrompt: false, shortResponses: false });
    const saved = new SettingsStore(file).get();
    assert.equal(saved.sendNewChat, false);
    assert.equal(saved.sendWholePrompt, false);
    assert.equal(saved.redirectToNewChat, true);
    assert.equal(saved.shortResponses, false);
    assert.equal(saved.janitorConfig.generation_settings.enable_short_responses, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeSettingsPatch accepts only valid chat behavior booleans', () => {
  assert.deepEqual(
    sanitizeSettingsPatch({
      sendNewChat: false,
      sendWholePrompt: true,
      redirectToNewChat: false,
      shortResponses: true,
      port: 8080,
      allowLan: true,
      syncGenerationSettings: true,
      apiKey: '  key  ',
      ignored: 'value',
    }),
    {
      apiKey: 'key',
      port: 8080,
      allowLan: true,
      syncGenerationSettings: true,
      sendNewChat: false,
      sendWholePrompt: true,
      redirectToNewChat: false,
      shortResponses: true,
    },
  );
  assert.deepEqual(
    sanitizeSettingsPatch({ sendNewChat: 'no', sendWholePrompt: 1, redirectToNewChat: 0, shortResponses: 'yes', port: 80 }),
    {},
  );
  assert.deepEqual(sanitizeSettingsPatch(null), {});
});
