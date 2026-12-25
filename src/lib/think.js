export function splitThinkContent(raw) {
  let text = String(raw ?? '');
  const thoughts = [];
  text = text.replace(/<think\b[^>]*>([\s\S]*?)<\/think>/gi, (_match, inner) => {
    const thought = inner.trim();
    if (thought) thoughts.push(thought);
    return '';
  });
  text = text.replace(/<think\b[^>]*>([\s\S]*)$/gi, (_match, inner) => {
    const thought = inner.trim();
    if (thought) thoughts.push(thought);
    return '';
  });
  text = text.replace(/<\/?think\b[^>]*>/gi, '');
  return { content: text.trim(), thinking: thoughts.join('\n\n') };
}

const WORD_CHAR = /[A-Za-z0-9_]/;

// Visible reply from a still-growing cumulative stream. Holds back partial
// think tags and trailing whitespace until more text proves they are visible,
// so forwarded deltas stay a prefix of the final visible reply.
export function streamThinkContent(raw) {
  const text = String(raw ?? '');
  const lower = text.toLowerCase();
  let out = '';
  let index = 0;
  let thinking = false;
  while (index < text.length) {
    if (thinking) {
      const close = lower.indexOf('</think', index);
      if (close < 0) break;
      const after = close + 7;
      if (after >= lower.length) break;
      if (WORD_CHAR.test(lower[after])) {
        index = after;
        continue;
      }
      const gt = lower.indexOf('>', after);
      if (gt < 0) break;
      thinking = false;
      index = gt + 1;
      continue;
    }

    const lt = lower.indexOf('<', index);
    if (lt < 0) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, lt);
    index = lt;
    const rest = lower.slice(index);
    if (rest.length < 7 && ('<think'.startsWith(rest) || '</think'.startsWith(rest))) break;

    if (rest.startsWith('<think')) {
      if (rest.length === 6) break;
      if (WORD_CHAR.test(lower[index + 6])) {
        out += text[index];
        index += 1;
        continue;
      }
      const gt = lower.indexOf('>', index + 6);
      if (gt < 0) break;
      thinking = true;
      index = gt + 1;
      continue;
    }

    if (rest.startsWith('</think')) {
      if (rest.length === 7) break;
      if (WORD_CHAR.test(lower[index + 7])) {
        out += text[index];
        index += 1;
        continue;
      }
      const gt = lower.indexOf('>', index + 7);
      if (gt < 0) break;
      index = gt + 1;
      continue;
    }

    out += text[index];
    index += 1;
  }
  return out.trim();
}
