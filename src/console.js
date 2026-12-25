import { clipText, redact } from './lib/redact.js';

const TEXT_FIELDS = ['prompt', 'reply', 'thinking', 'error', 'title'];

export function createConsoleStore({ limit = 80, onEntry = () => {} } = {}) {
  const entries = [];
  let sequence = 0;

  function add(entry) {
    const safe = redact({
      ...entry,
      id: `console-${++sequence}`,
      at: Date.now(),
    });
    for (const field of TEXT_FIELDS) {
      if (typeof safe[field] === 'string') safe[field] = clipText(safe[field]);
    }
    if (Array.isArray(safe.details)) {
      safe.details = safe.details
        .filter((detail) => detail && detail.label != null && detail.value != null)
        .map((detail) => ({
          label: clipText(detail.label, 200),
          value: clipText(detail.value, 4000),
        }));
    }
    entries.push(safe);
    if (entries.length > limit) entries.splice(0, entries.length - limit);
    onEntry(safe);
    return safe;
  }

  function list() {
    return entries.map((entry) => ({ ...entry }));
  }

  function clear() {
    entries.length = 0;
  }

  return { add, list, clear };
}
