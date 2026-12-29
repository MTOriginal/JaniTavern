import { randomUUID } from 'node:crypto';

const MAX_LIST_PAGES = 50;
const CHAT_PAGE_SIZE = 30;
const BOT_AVATAR_CDN = 'https://ella.janitorai.com/bot-avatars';
const JOB_TTL_MS = 15 * 60_000;

const SOURCE_LABELS = {
  owned: 'Your characters',
  favorites: 'Favorites',
  chats: 'Chat characters',
};

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
};

export function characterImageUrl(avatar, width = 600) {
  const raw = typeof avatar === 'string' ? avatar.trim() : '';
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  const file = raw.replace(/^\/+/, '');
  return `${BOT_AVATAR_CDN}/${encodeURIComponent(file)}?width=${encodeURIComponent(String(width))}`;
}

function decodeHtmlEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const key = entity.toLowerCase();
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : match;
  });
}

export function htmlToText(value) {
  if (typeof value !== 'string') return '';
  let text = value.replace(/\r\n?/g, '\n');
  if (/<\/?[a-z][^>]*>/i.test(text)) {
    text = text
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*li\b[^>]*>/gi, '- ')
      .replace(/<\s*\/\s*(p|div|li|ul|ol|h[1-6]|tr|table|blockquote|section|article)\s*>/gi, '\n')
      .replace(/<[^>]*>/g, '');
  }
  return decodeHtmlEntities(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanError(err) {
  const raw = typeof err === 'string' ? err : err?.message || 'Unknown error';
  const text = String(raw).replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 297)}...` : text || 'Unknown error';
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function normalizeTags(...values) {
  const tags = [];
  for (const value of values) {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    for (const item of list) {
      const name = typeof item === 'string' ? item : item?.name ?? item?.slug ?? '';
      const cleaned = String(name ?? '').replace(/\s+/g, ' ').trim();
      if (cleaned && !tags.includes(cleaned)) tags.push(cleaned);
    }
  }
  return tags;
}

function mergeTags(existing, incoming) {
  const merged = Array.isArray(existing) ? [...existing] : [];
  for (const tag of incoming || []) {
    if (!merged.includes(tag)) merged.push(tag);
  }
  return merged;
}

function asList(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  for (const key of ['data', 'items', 'characters', 'favorites', 'results', 'list']) {
    if (Array.isArray(value[key])) return value[key];
  }
  if (value.data && typeof value.data === 'object') return asList(value.data);
  return [];
}

function asEntry(value) {
  if (typeof value === 'string') {
    const id = value.trim();
    return id ? { id } : null;
  }
  return value && typeof value === 'object' ? value : null;
}

function favoriteEntries(payload) {
  if (Array.isArray(payload)) return payload.map(asEntry).filter(Boolean);
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.favorite_character_ids)) {
    return payload.favorite_character_ids.map(asEntry).filter(Boolean);
  }
  if (Array.isArray(payload.favorites)) {
    return payload.favorites.map(asEntry).filter(Boolean);
  }
  return asList(payload).map(asEntry).filter(Boolean);
}

function chatEntries(payload) {
  if (Array.isArray(payload)) return payload.map(asEntry).filter(Boolean);
  if (Array.isArray(payload?.characters)) return payload.characters.map(asEntry).filter(Boolean);
  if (Array.isArray(payload?.data?.characters)) return payload.data.characters.map(asEntry).filter(Boolean);
  return asList(payload).map(asEntry).filter(Boolean);
}

function extractSummary(raw) {
  const outer = raw && typeof raw === 'object' ? raw : {};
  const inner = outer.character && typeof outer.character === 'object' ? outer.character : outer;
  const idValue = inner.id ?? inner.character_id ?? outer.id ?? outer.character_id;
  const isPublicValue = inner.is_public ?? outer.is_public;
  const isNsfwValue = inner.is_nsfw ?? outer.is_nsfw;
  const isDeletedValue = inner.is_deleted ?? outer.is_deleted;
  return {
    id: idValue == null ? '' : String(idValue),
    name: firstText(inner.name, inner.chat_name, outer.name, outer.character_name),
    avatar: firstText(inner.avatar, inner.raw_avatar, outer.avatar),
    descriptionRaw: firstString(inner.description, outer.description),
    creatorId: firstText(inner.creator_id, outer.creator_id),
    creatorName: firstText(inner.creator_name, outer.creator_name),
    isPublic: typeof isPublicValue === 'boolean' ? isPublicValue : null,
    isNsfw: typeof isNsfwValue === 'boolean' ? isNsfwValue : null,
    isDeleted: typeof isDeletedValue === 'boolean' ? isDeletedValue : false,
    tags: normalizeTags(inner.tags, inner.custom_tags, outer.tags, outer.custom_tags),
  };
}

function createEntry(summary, sourceKey) {
  return { ...summary, tags: [...summary.tags], sources: [sourceKey] };
}

function mergeSummary(target, incoming, sourceKey) {
  if (!target.sources.includes(sourceKey)) target.sources.push(sourceKey);
  if (!target.name) target.name = incoming.name;
  if (!target.avatar) target.avatar = incoming.avatar;
  if (target.descriptionRaw === undefined && incoming.descriptionRaw !== undefined) {
    target.descriptionRaw = incoming.descriptionRaw;
  }
  if (!target.creatorId) target.creatorId = incoming.creatorId;
  if (!target.creatorName) target.creatorName = incoming.creatorName;
  if (target.isPublic == null && incoming.isPublic != null) target.isPublic = incoming.isPublic;
  if (target.isNsfw == null && incoming.isNsfw != null) target.isNsfw = incoming.isNsfw;
  if (incoming.isDeleted) target.isDeleted = true;
  target.tags = mergeTags(target.tags, incoming.tags);
  return target;
}

function extractDetail(raw) {
  const outer = raw && typeof raw === 'object' ? raw : {};
  const node =
    outer.character && typeof outer.character === 'object' && outer.character.name
      ? outer.character
      : outer.data && typeof outer.data === 'object' && !outer.name
        ? outer.data
        : outer;
  const firstMessages = Array.isArray(node.first_messages)
    ? node.first_messages.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    : [];
  const legacyFirstMessage = firstText(node.first_message);
  const greetings = firstMessages.length ? firstMessages : legacyFirstMessage ? [legacyFirstMessage] : [];
  const firstMessage = greetings[0] || legacyFirstMessage;
  const alternateGreetings = greetings.slice(1);
  const isPublicValue = node.is_public;
  const isNsfwValue = node.is_nsfw;
  const isDeletedValue = node.is_deleted;
  return {
    name: firstText(node.name, node.chat_name),
    avatar: firstText(node.avatar, node.raw_avatar),
    descriptionRaw: typeof node.description === 'string' ? node.description : undefined,
    creatorId: firstText(node.creator_id),
    creatorName: firstText(node.creator_name),
    isPublic: typeof isPublicValue === 'boolean' ? isPublicValue : null,
    isNsfw: typeof isNsfwValue === 'boolean' ? isNsfwValue : null,
    isDeleted: typeof isDeletedValue === 'boolean' ? isDeletedValue : false,
    tags: normalizeTags(node.tags, node.custom_tags),
    personality: firstText(node.personality),
    scenario: firstText(node.scenario),
    firstMessage,
    alternateGreetings,
    exampleDialogs: firstText(node.example_dialogs, node.mes_example),
    showDefinition: typeof node.showdefinition === 'boolean' ? node.showdefinition : null,
    showDefinitionOverride: typeof node.showDefinitionOverride === 'boolean' ? node.showDefinitionOverride : null,
  };
}

function applyDetail(summary, detail) {
  if (!detail) return summary;
  if (detail.name) summary.name = detail.name;
  if (detail.avatar) summary.avatar = detail.avatar;
  if (detail.descriptionRaw !== undefined) summary.descriptionRaw = detail.descriptionRaw;
  if (detail.creatorId) summary.creatorId = detail.creatorId;
  if (detail.creatorName) summary.creatorName = detail.creatorName;
  if (detail.isPublic != null) summary.isPublic = detail.isPublic;
  if (detail.isNsfw != null) summary.isNsfw = detail.isNsfw;
  if (detail.isDeleted) summary.isDeleted = true;
  summary.tags = mergeTags(summary.tags, detail.tags);
  if (detail.personality) summary.personality = detail.personality;
  if (detail.scenario) summary.scenario = detail.scenario;
  if (detail.firstMessage) summary.firstMessage = detail.firstMessage;
  if (detail.exampleDialogs) summary.exampleDialogs = detail.exampleDialogs;
  if (detail.alternateGreetings.length) summary.alternateGreetings = detail.alternateGreetings;
  return summary;
}

export async function scanCharacters(client, { onProgress = () => {}, maxPages = MAX_LIST_PAGES, mode = 'full', cache = null } = {}) {
  if (!client || typeof client !== 'object') throw new TypeError('scanCharacters needs a JanitorAI client.');
  const quick = mode === 'quick';
  const activeCache = cache && typeof cache.has === 'function' && typeof cache.setMany === 'function' ? cache : null;
  const report = (patch) => {
    try {
      onProgress(patch);
    } catch {
      // A broken progress listener must not abort the scan.
    }
  };

  const found = new Map();
  const failures = [];
  const sourceIds = { owned: new Set(), favorites: new Set(), chats: new Set() };
  const sourceErrors = { owned: null, favorites: null, chats: null };
  let authError = null;

  const sourceSnapshot = () => {
    const sources = {};
    for (const key of Object.keys(SOURCE_LABELS)) {
      sources[key] = { label: SOURCE_LABELS[key], found: sourceIds[key].size, error: sourceErrors[key] };
    }
    return sources;
  };
  const reportDiscovery = (phase, message) =>
    report({
      phase,
      found: found.size + failures.length,
      processed: 0,
      total: found.size,
      read: 0,
      failed: failures.length,
      skipped: 0,
      current: '',
      message,
      sources: sourceSnapshot(),
    });
  const noteAuth = (err) => {
    if (err?.code === 'NOT_AUTHENTICATED' && !authError) authError = err;
  };
  const addEntries = (items, sourceKey) => {
    for (const raw of items) {
      const summary = extractSummary(raw);
      if (!summary.id) {
        const name = summary.name || 'Unnamed character';
        const duplicate = failures.some(
          (failure) =>
            failure.id === null &&
            failure.name === name &&
            failure.reason === 'JanitorAI did not return a character id.',
        );
        if (!duplicate) {
          failures.push({
            id: null,
            name,
            sources: [sourceKey],
            reason: 'JanitorAI did not return a character id.',
          });
        }
        continue;
      }
      sourceIds[sourceKey].add(summary.id);
      const existing = found.get(summary.id);
      if (existing) mergeSummary(existing, summary, sourceKey);
      else found.set(summary.id, createEntry(summary, sourceKey));
    }
  };

  reportDiscovery('owned', 'Reading your characters...');
  try {
    let pageSize = 0;
    for (let page = 1; page <= maxPages; page += 1) {
      const payload = await client.listOwnedCharacters({ page });
      const items = asList(payload);
      if (items.length === 0) break;
      const before = found.size;
      addEntries(items, 'owned');
      if (!pageSize) {
        const reportedSize = Number(payload?.size);
        pageSize = Number.isFinite(reportedSize) && reportedSize > 0 ? reportedSize : items.length;
      }
      reportDiscovery('owned', `Reading your characters (page ${page})...`);
      if (items.length < pageSize) break;
      if (page > 1 && found.size === before) break;
      const total = Number(payload?.total);
      if (Number.isFinite(total) && total > 0 && sourceIds.owned.size >= total) break;
    }
  } catch (err) {
    noteAuth(err);
    sourceErrors.owned = cleanError(err);
  }

  reportDiscovery('favorites', 'Reading favorites...');
  try {
    const payload = await client.getFavoriteCharacters();
    addEntries(favoriteEntries(payload), 'favorites');
  } catch (err) {
    noteAuth(err);
    sourceErrors.favorites = cleanError(err);
  }

  reportDiscovery('chats', 'Reading characters from your chats...');
  try {
    for (let page = 1; page <= maxPages; page += 1) {
      const payload = await client.getChatCharacters({ page, pageSize: CHAT_PAGE_SIZE });
      const items = chatEntries(payload);
      if (items.length === 0) break;
      const before = sourceIds.chats.size;
      addEntries(items, 'chats');
      reportDiscovery('chats', `Reading characters from your chats (page ${page})...`);
      const total = Number(payload?.totalCharacters);
      if (Number.isFinite(total) && total > 0 && sourceIds.chats.size >= total) break;
      const hasMore = typeof payload?.hasMore === 'boolean' ? payload.hasMore : null;
      if (hasMore === false) break;
      if (hasMore == null) {
        const reportedSize = Number(payload?.pageSize);
        const effectiveSize = Number.isFinite(reportedSize) && reportedSize > 0 ? reportedSize : CHAT_PAGE_SIZE;
        if (items.length < effectiveSize) break;
      }
      if (page > 1 && sourceIds.chats.size === before) break;
    }
  } catch (err) {
    noteAuth(err);
    sourceErrors.chats = cleanError(err);
  }

  if (found.size === 0 && failures.length === 0) {
    if (authError) throw authError;
    const firstError = Object.values(sourceErrors).find(Boolean);
    if (firstError) throw new Error(`Could not scan JanitorAI characters: ${firstError}`);
  }

  const discovered = found.size + failures.length;
  const skippedIds = new Set();
  if (quick && activeCache) {
    for (const id of [...found.keys()]) {
      if (activeCache.has(id)) {
        skippedIds.add(id);
        found.delete(id);
      }
    }
  }
  const skipped = skippedIds.size;
  const total = found.size;
  const preFailures = failures.length;
  const baseFound = total + preFailures;
  const characters = [];
  let processed = 0;
  let read = 0;
  let failedCount = preFailures;
  const quickNote = skipped > 0 ? ` (${skipped} previously synced skipped)` : '';
  report({
    phase: 'details',
    found: baseFound,
    processed: 0,
    total,
    read: 0,
    failed: failedCount,
    skipped,
    current: '',
    message: total > 0
      ? `Reading ${total} character${total === 1 ? '' : 's'}${quickNote}...`
      : skipped > 0
        ? `All ${skipped} character${skipped === 1 ? '' : 's'} already synced (${skipped} previously synced skipped).`
        : 'No characters found.',
    sources: sourceSnapshot(),
  });

  for (const summary of found.values()) {
    processed += 1;
    const label = summary.name || `Character ${summary.id}`;
    report({
      phase: 'details',
      found: baseFound,
      processed: processed - 1,
      total,
      read,
      failed: failedCount,
      skipped,
      current: label,
      message: `Reading ${processed} of ${total}: ${label}...`,
      sources: sourceSnapshot(),
    });

    let detail = null;
    let detailError = null;
    try {
      detail = extractDetail(await client.getCharacter(summary.id));
    } catch (err) {
      detailError = cleanError(err);
    }
    const owned = summary.sources.includes('owned');
    const definitionHidden = Boolean(
      detail
      && !owned
      && (detail.showDefinition === false || detail.showDefinitionOverride === false)
      && detail.showDefinition !== true
      && detail.showDefinitionOverride !== true,
    );
    applyDetail(summary, detail);

    const name = summary.name || label;
    const avatar = summary.avatar || '';
    const usable = Boolean(summary.name && avatar && summary.descriptionRaw !== undefined);
    if (!usable) {
      failedCount += 1;
      const reason = detailError
        ? summary.isDeleted
          ? `Character is marked as deleted on JanitorAI (${detailError}).`
          : detailError
        : 'JanitorAI did not return the character name, image, and description.';
      failures.push({ id: summary.id, name, sources: [...summary.sources], reason });
    } else {
      read += 1;
      characters.push({
        id: summary.id,
        name,
        avatar,
        imageUrl: characterImageUrl(avatar),
        description: htmlToText(summary.descriptionRaw),
        creatorId: summary.creatorId || '',
        creatorName: summary.creatorName || '',
        isPublic: summary.isPublic,
        isNsfw: summary.isNsfw,
        owned,
        sources: [...summary.sources],
        tags: [...summary.tags],
        personality: htmlToText(summary.personality || ''),
        scenario: htmlToText(summary.scenario || ''),
        firstMessage: htmlToText(summary.firstMessage || ''),
        exampleDialogs: htmlToText(summary.exampleDialogs || ''),
        alternateGreetings: (summary.alternateGreetings || []).map((item) => htmlToText(item)).filter(Boolean),
        definitionHidden,
        status: detailError ? 'partial' : 'ready',
        warning: detailError
          ? `Full character details could not be read (${detailError}); using list data instead.`
          : null,
      });
    }

    report({
      phase: 'details',
      found: baseFound,
      processed,
      total,
      read,
      failed: failedCount,
      skipped,
      current: label,
      message: `Read ${processed} of ${total} character${total === 1 ? '' : 's'}...`,
      sources: sourceSnapshot(),
    });
  }

  if (activeCache && characters.length > 0) {
    try {
      activeCache.setMany(characters);
    } catch {
      // Cache persistence must never discard a completed scan.
    }
  }

  const cacheSize = activeCache && typeof activeCache.count === 'number' ? activeCache.count : undefined;
  const result = {
    generatedAt: new Date().toISOString(),
    mode: quick ? 'quick' : 'full',
    discovered,
    skipped,
    ...(cacheSize !== undefined ? { cacheSize } : {}),
    found: characters.length + failures.length,
    read: characters.length,
    failed: failures.length,
    characters,
    failures,
    sources: sourceSnapshot(),
  };
  report({
    phase: 'done',
    found: result.found,
    processed: total,
    total,
    read: result.read,
    failed: result.failed,
    skipped,
    current: '',
    message: 'Scan complete.',
    sources: result.sources,
  });
  return result;
}

export class CharacterScanJobs {
  constructor({ scan, onFinish = () => {}, ttlMs = JOB_TTL_MS, now = () => Date.now(), createId = () => randomUUID() } = {}) {
    if (typeof scan !== 'function') throw new TypeError('CharacterScanJobs needs a scan function.');
    this.scan = scan;
    this.onFinish = onFinish;
    this.ttlMs = ttlMs;
    this.now = now;
    this.createId = createId;
    this.jobs = new Map();
  }

  cleanup(now = this.now()) {
    for (const [id, job] of this.jobs) {
      if (job.status === 'running') continue;
      const finishedAt = job.finishedAt ?? job.updatedAt ?? job.startedAt;
      if (now - finishedAt >= this.ttlMs) this.jobs.delete(id);
    }
  }

  start(options = {}) {
    const now = this.now();
    this.cleanup(now);
    for (const job of this.jobs.values()) {
      if (job.status === 'running') return { ...this.snapshot(job), reused: true };
    }
    const scanOptions = options && typeof options === 'object' && !Array.isArray(options) ? { ...options } : {};
    const quick = scanOptions.mode === 'quick';

    const job = {
      id: this.createId(),
      status: 'running',
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      progress: {
        phase: 'starting',
        found: 0,
        processed: 0,
        total: 0,
        read: 0,
        failed: 0,
        skipped: 0,
        current: '',
        message: quick ? 'Starting quick character scan...' : 'Starting character scan...',
      },
      result: null,
      error: null,
    };
    this.jobs.set(job.id, job);

    Promise.resolve()
      .then(() =>
        this.scan({
          ...scanOptions,
          onProgress: (patch) => {
            if (job.status !== 'running' || !patch || typeof patch !== 'object') return;
            const next = { ...job.progress };
            for (const [key, value] of Object.entries(patch)) {
              if (value !== undefined) next[key] = value;
            }
            job.progress = next;
            job.updatedAt = this.now();
          },
        }),
      )
      .then((result) => {
        if (job.status !== 'running') return;
        job.status = 'done';
        job.result = result ?? null;
        job.finishedAt = this.now();
        job.updatedAt = job.finishedAt;
        const summary = result && typeof result === 'object' ? result : {};
        const found = Number(summary.found) || 0;
        const read = Number(summary.read) || 0;
        const failed = Number(summary.failed) || 0;
        const skipped = Number(summary.skipped) || 0;
        job.progress = {
          ...job.progress,
          phase: 'done',
          found,
          processed: read + failed,
          total: found,
          read,
          failed,
          skipped,
          current: '',
          message: 'Scan complete.',
        };
        this.notifyFinish(job);
      })
      .catch((err) => {
        if (job.status !== 'running') return;
        job.status = 'error';
        job.error = cleanError(err) || 'Character scan failed.';
        job.finishedAt = this.now();
        job.updatedAt = job.finishedAt;
        job.progress = { ...job.progress, phase: 'error', message: job.error };
        this.notifyFinish(job);
      });

    return { ...this.snapshot(job), reused: false };
  }

  get(jobId) {
    const key = jobId == null ? '' : String(jobId);
    if (!key) return null;
    this.cleanup();
    const job = this.jobs.get(key);
    return job ? this.snapshot(job) : null;
  }

  notifyFinish(job) {
    try {
      this.onFinish(this.snapshot(job));
    } catch {
      // Completion observers must not break job state.
    }
  }

  snapshot(job) {
    const snapshot = {
      jobId: job.id,
      status: job.status,
      progress: { ...job.progress },
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
    };
    if (job.status === 'done') snapshot.result = job.result;
    if (job.status === 'error') snapshot.error = job.error;
    return snapshot;
  }
}
