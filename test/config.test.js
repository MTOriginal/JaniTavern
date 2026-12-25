import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, SettingsStore } from '../src/config.js';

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
