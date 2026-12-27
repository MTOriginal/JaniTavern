import fs from 'node:fs';
import path from 'node:path';
import { JANITOR_DEFAULT_CONFIG } from './janitor/constants.js';

export const DEFAULT_SETTINGS = {
  apiKey: '',
  port: 7777,
  allowLan: false,
  syncGenerationSettings: false,
  sendNewChat: true,
  sendWholePrompt: false,
  redirectToNewChat: true,
  shortResponses: false,
  janitorConfig: JANITOR_DEFAULT_CONFIG,
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function mergeSettings(base, patch) {
  const out = { ...clone(base), ...clone(patch ?? {}) };
  out.janitorConfig = {
    ...clone(JANITOR_DEFAULT_CONFIG),
    ...clone(base.janitorConfig ?? {}),
    ...clone(patch?.janitorConfig ?? {}),
    generation_settings: {
      ...clone(JANITOR_DEFAULT_CONFIG.generation_settings),
      ...clone(base.janitorConfig?.generation_settings ?? {}),
      ...clone(patch?.janitorConfig?.generation_settings ?? {}),
    },
  };
  out.shortResponses = out.shortResponses === true;
  out.janitorConfig.generation_settings.enable_short_responses = out.shortResponses;
  return out;
}

export function sanitizeSettingsPatch(patch) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (typeof patch.apiKey === 'string') out.apiKey = patch.apiKey.trim();
  if (Number.isInteger(patch.port) && patch.port >= 1024 && patch.port <= 65535) out.port = patch.port;
  if (typeof patch.allowLan === 'boolean') out.allowLan = patch.allowLan;
  if (typeof patch.syncGenerationSettings === 'boolean') out.syncGenerationSettings = patch.syncGenerationSettings;
  if (typeof patch.sendNewChat === 'boolean') out.sendNewChat = patch.sendNewChat;
  if (typeof patch.sendWholePrompt === 'boolean') out.sendWholePrompt = patch.sendWholePrompt;
  if (typeof patch.redirectToNewChat === 'boolean') out.redirectToNewChat = patch.redirectToNewChat;
  if (typeof patch.shortResponses === 'boolean') out.shortResponses = patch.shortResponses;
  return out;
}

export class SettingsStore {
  constructor(file) {
    this.file = file;
    this.data = this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return mergeSettings(DEFAULT_SETTINGS, raw);
    } catch {
      return mergeSettings(DEFAULT_SETTINGS, {});
    }
  }

  get() {
    return this.data;
  }

  update(patch) {
    this.data = mergeSettings(this.data, patch);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    return this.data;
  }
}
