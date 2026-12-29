import fs from 'node:fs';
import path from 'node:path';

const CACHE_VERSION = 1;

function emptyData() {
  return { version: CACHE_VERSION, updatedAt: null, characters: {} };
}

function normalizeEntry(id, value) {
  if (!value || typeof value !== 'object') return null;
  const key = String(value.id ?? id ?? '').trim();
  if (!key) return null;
  const text = (field) => (field === undefined || field === null ? '' : String(field));
  const entry = {
    id: key,
    name: text(value.name),
    avatar: text(value.avatar),
    creatorId: text(value.creatorId),
    creatorName: text(value.creatorName),
    definitionHidden: value.definitionHidden === true,
  };
  if (typeof value.syncedAt === 'string' && value.syncedAt) entry.syncedAt = value.syncedAt;
  if (typeof value.lastSyncedAt === 'string' && value.lastSyncedAt) entry.lastSyncedAt = value.lastSyncedAt;
  return entry;
}

/**
 * Persistent store of characters read from previous JanitorAI scans.
 * Quick scans use it to skip characters that were already synced.
 */
export class CharacterCache {
  constructor(file, { now = () => new Date().toISOString() } = {}) {
    this.file = file;
    this.now = now;
    this.data = this.load();
  }

  load() {
    if (!this.file) return emptyData();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object' || !raw.characters || typeof raw.characters !== 'object' || Array.isArray(raw.characters)) {
        return emptyData();
      }
      const characters = {};
      for (const [id, value] of Object.entries(raw.characters)) {
        const entry = normalizeEntry(id, value);
        if (entry) characters[entry.id] = entry;
      }
      return {
        version: CACHE_VERSION,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
        characters,
      };
    } catch {
      return emptyData();
    }
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const payload = JSON.stringify(this.data, null, 2);
    const temp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, payload);
      fs.renameSync(temp, this.file);
    } catch {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Ignore cleanup failures; the direct write below is what matters.
      }
      fs.writeFileSync(this.file, payload);
    }
  }

  has(id) {
    const key = id == null ? '' : String(id).trim();
    return Boolean(key && Object.prototype.hasOwnProperty.call(this.data.characters, key));
  }

  get(id) {
    const key = id == null ? '' : String(id).trim();
    return key ? this.data.characters[key] || null : null;
  }

  values() {
    return Object.values(this.data.characters);
  }

  get count() {
    return Object.keys(this.data.characters).length;
  }

  get updatedAt() {
    return this.data.updatedAt;
  }

  setMany(characters) {
    if (!Array.isArray(characters) || characters.length === 0) return false;
    const stamp = this.now();
    let changed = false;
    for (const character of characters) {
      if (!character || typeof character !== 'object') continue;
      const id = character.id == null ? '' : String(character.id).trim();
      if (!id) continue;
      const previous = this.data.characters[id];
      this.data.characters[id] = normalizeEntry(id, {
        ...character,
        id,
        syncedAt: previous?.syncedAt || stamp,
        lastSyncedAt: stamp,
      });
      if (!this.data.characters[id]) continue;
      changed = true;
    }
    if (!changed) return false;
    this.data.version = CACHE_VERSION;
    this.data.updatedAt = stamp;
    this.save();
    return true;
  }

  summary() {
    return {
      count: this.count,
      updatedAt: this.updatedAt,
      characters: this.values().map((character) => ({
        id: character.id,
        name: character.name || '',
        avatar: character.avatar || '',
        creatorId: character.creatorId || '',
        creatorName: character.creatorName || '',
        definitionHidden: character.definitionHidden === true,
        syncedAt: character.syncedAt || null,
      })),
    };
  }
}
