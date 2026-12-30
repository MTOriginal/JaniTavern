const CHAT_DATA_PATTERN = /<script\b[^>]*id="janitavern-chat-data"[^>]*>([\s\S]*?)<\/script>/i;
const MESSAGE_ARTICLE_PATTERN = /<article\b([^>]*)>([\s\S]*?)<\/article>/gi;
const MESSAGE_TEXT_PATTERN = /<div\b[^>]*class="[^"]*\bmessage-text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, '&#10;');
}

function decodeHtml(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos' || lower === '#39') return "'";
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function parseAttributes(raw) {
  const attributes = {};
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*"([\s\S]*?)"/g;
  let match;
  while ((match = pattern.exec(raw))) {
    attributes[match[1].toLowerCase()] = decodeHtml(match[2]);
  }
  return attributes;
}

function personaLookup(view) {
  const lookup = new Map();
  const sources = [
    view?.personas,
    view?.source_snapshot?.personas,
    view?.chat?.personas,
  ];
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const persona of source) {
      if (!persona || persona.id == null) continue;
      const key = String(persona.id);
      if (!lookup.has(key)) lookup.set(key, persona);
    }
  }
  return lookup;
}

function messageText(message) {
  if (typeof message?.message === 'string') return message.message;
  if (typeof message?.text === 'string') return message.text;
  return null;
}

function messageCreatedAt(message) {
  const raw = message?.created_at ?? message?.createdAt ?? message?.send_date;
  if (typeof raw === 'string' && raw.trim()) return raw;
  return null;
}

function normalizeMessageText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Mirrors JanitorAI's message grouping: trailing bot messages are collected into
 * one or more oldest-first arrays, split at continuation markers.
 */
function groupTrailingBotMessages(messages) {
  const t = [...messages];
  const groups = [];
  let run = [];
  for (let index = t.length - 1; index > 0; index -= 1) {
    const [message] = t.splice(index, 1);
    if (Array.isArray(message) || !message?.is_bot) {
      t.push(message);
      break;
    }
    run.push(message);
    const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
    if (metadata.is_continuation === true) {
      groups.push(run.reverse());
      run = [];
    }
  }
  if (run.length > 0) groups.push(run.reverse());
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    t.push(groups[index]);
  }
  return t;
}

function pickGroupPrimaryIndex(messages, { isLastGroup, activeSwipe }) {
  const realIndexes = messages
    .map((message, index) => (message?.id > 0 ? index : -1))
    .filter((index) => index >= 0);
  const poolIndexes = realIndexes.length > 0 ? realIndexes : messages.map((_, index) => index);
  const activeId = activeSwipe?.activeId;
  if (activeId != null) {
    const byId = messages.findIndex((message) => message?.id != null && String(message.id) === String(activeId));
    if (byId >= 0) return byId;
  }
  if (
    isLastGroup &&
    Number.isInteger(activeSwipe?.activeIndex) &&
    activeSwipe.activeIndex >= 0 &&
    activeSwipe.activeIndex < messages.length
  ) {
    return activeSwipe.activeIndex;
  }
  const main = poolIndexes.find((index) => messages[index]?.is_main);
  if (main !== undefined) return main;
  // JanitorAI leaves is_main unset on the newest swipe group; the newest alternative is active.
  return poolIndexes.at(-1) ?? 0;
}

function greetingSwipes(view, primary, activeSwipe) {
  const firstMessages = Array.isArray(view?.character?.first_messages)
    ? view.character.first_messages.filter((item) => typeof item === 'string' && item.trim())
    : [];
  if (firstMessages.length <= 1) return null;
  const text = messageText(primary);
  let active = firstMessages.indexOf(text);
  if (active < 0) {
    const normalized = normalizeMessageText(text);
    active = firstMessages.findIndex((item) => normalizeMessageText(item) === normalized);
  }
  if (active < 0) return null;
  const selected = Number.isInteger(activeSwipe?.greetingIndex) ? activeSwipe.greetingIndex : -1;
  if (
    selected >= 0 &&
    selected < firstMessages.length &&
    normalizeMessageText(firstMessages[selected]) === normalizeMessageText(text)
  ) {
    active = selected;
  }
  return { swipes: firstMessages, swipeId: active };
}

/**
 * Turns JanitorAI's newest-first chatMessages into chronological transcript entries.
 * Every alternative in a trailing reply group is preserved as a swipe; the active
 * alternative is chosen from the open page when known, otherwise from is_main or
 * the newest alternative. Continuation chunks are folded into the reply they continue.
 */
export function collectTranscriptMessages(view, options = {}) {
  const rawMessages = [];
  if (Array.isArray(view?.chatMessages)) {
    for (const message of [...view.chatMessages].reverse()) {
      if (!message || typeof message !== 'object') continue;
      if (message.is_message === false) continue;
      rawMessages.push(message);
    }
  }
  const grouped = groupTrailingBotMessages(rawMessages);
  const personas = personaLookup(view);
  const chatPersona = view?.chat?.persona_id != null ? personas.get(String(view.chat.persona_id)) : null;
  const characterName = view?.character?.name || view?.chat?.character_name || 'Character';
  const activeSwipe = options?.activeSwipe && typeof options.activeSwipe === 'object' ? options.activeSwipe : null;
  const transcript = [];

  for (let groupIndex = 0; groupIndex < grouped.length; groupIndex += 1) {
    const entry = grouped[groupIndex];
    const isArray = Array.isArray(entry);
    const isLastGroup = groupIndex === grouped.length - 1;
    const groupMessages = isArray ? entry : entry ? [entry] : [];
    const altMessages = groupMessages.filter((message) => message && typeof messageText(message) === 'string');
    if (altMessages.length === 0) continue;
    if (!isArray && !isLastGroup && !entry?.is_main) continue;

    const primaryIndex = isArray
      ? pickGroupPrimaryIndex(altMessages, { isLastGroup, activeSwipe })
      : 0;
    const message = altMessages[primaryIndex] ?? altMessages[0];
    const text = messageText(message);
    if (text == null) continue;

    const isBot = message.is_bot === true;
    const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
    const isContinuation = metadata.is_continuation === true || message.is_continuation === true;

    if (isContinuation) {
      const previous = transcript.at(-1);
      if (previous && previous.role === 'assistant') {
        previous.text += text;
        if (
          Array.isArray(previous.swipes) &&
          Number.isInteger(previous.swipeId) &&
          typeof previous.swipes[previous.swipeId] === 'string'
        ) {
          previous.swipes[previous.swipeId] += text;
        }
        continue;
      }
    }

    const personaId = metadata.persona_id ?? message.persona_id ?? (isBot ? null : view?.chat?.persona_id ?? null);
    const persona = personaId != null ? personas.get(String(personaId)) : null;
    const userName =
      metadata.persona_name ??
      message.persona_name ??
      persona?.name ??
      (!isBot ? chatPersona?.name : null) ??
      null;

    const item = {
      role: isBot ? 'assistant' : 'user',
      name: isBot ? characterName : userName || 'User',
      text,
      id: message.id ?? null,
      personaId: personaId != null ? String(personaId) : null,
      createdAt: messageCreatedAt(message),
    };
    if (isArray && altMessages.length > 1) {
      item.swipes = altMessages.map((alternative) => messageText(alternative));
      item.swipeId = primaryIndex;
      item.swipeIds = altMessages.map((alternative) => alternative.id ?? null);
    }
    if (isBot && transcript.length === 0) {
      const greeting = greetingSwipes(view, message, activeSwipe);
      if (greeting) {
        item.swipes = greeting.swipes;
        item.swipeId = greeting.swipeId;
        item.swipeIds = greeting.swipes.map((_, index) => (index === greeting.swipeId ? item.id : null));
      }
    }
    transcript.push(item);
  }

  return transcript;
}

export function buildChatHtml(view, { chatId = null, exportedAt = new Date(), activeSwipe = null } = {}) {
  const transcript = collectTranscriptMessages(view, { activeSwipe });
  const exportedIso = exportedAt instanceof Date ? exportedAt.toISOString() : String(exportedAt);
  const characterName = view?.character?.name || view?.chat?.character_name || 'Character';
  const resolvedChatId = String(chatId ?? view?.chat?.id ?? '');
  const title = `${characterName} - JanitorAI chat`;
  const dataPayload = {
    chatId: resolvedChatId,
    characterId: view?.chat?.character_id ?? view?.character?.id ?? null,
    characterName,
    exportedAt: exportedIso,
    messages: transcript,
  };

  const messagesHtml = transcript
    .map((message) => {
      const attributes = [
        `class="message message-${message.role}"`,
        `data-role="${escapeHtml(message.role)}"`,
        `data-name="${escapeHtml(message.name)}"`,
        message.id != null ? `data-id="${escapeHtml(message.id)}"` : '',
        message.personaId != null ? `data-persona-id="${escapeHtml(message.personaId)}"` : '',
        message.createdAt ? `data-created-at="${escapeHtml(message.createdAt)}"` : '',
        Array.isArray(message.swipes) && message.swipes.length > 1
          ? `data-swipes="${escapeHtml(JSON.stringify(message.swipes))}"`
          : '',
        Number.isInteger(message.swipeId) && Array.isArray(message.swipes) && message.swipes.length > 1
          ? `data-swipe-id="${escapeHtml(message.swipeId)}"`
          : '',
      ]
        .filter(Boolean)
        .join(' ');
      const roleLabel = message.role === 'user' ? 'User' : characterName;
      return [
        `<article ${attributes}>`,
        `<div class="message-meta"><span class="message-name">${escapeHtml(message.name)}</span><span class="message-role">${escapeHtml(roleLabel)}</span></div>`,
        `<div class="message-text">${escapeHtml(message.text)}</div>`,
        '</article>',
      ].join('\n');
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="generator" content="JaniTavern">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body { margin: 0; padding: 24px; background: #f6f4ef; color: #222; font-family: system-ui, sans-serif; }
.chat-export { max-width: 860px; margin: 0 auto; }
.export-header { margin-bottom: 20px; }
.export-header h1 { margin: 0 0 4px; font-size: 1.4rem; }
.export-meta { margin: 0; color: #666; font-size: 0.9rem; }
.messages { display: flex; flex-direction: column; gap: 12px; }
.message { padding: 12px 14px; border: 1px solid #d8d2c6; border-radius: 10px; background: #fff; }
.message-user { border-left: 4px solid #6a7f9b; }
.message-assistant { border-left: 4px solid #9b6a7f; }
.message-meta { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 6px; font-size: 0.82rem; color: #666; }
.message-name { font-weight: 700; color: #333; }
.message-text { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
</style>
</head>
<body>
<main class="chat-export" data-chat-id="${escapeHtml(resolvedChatId)}" data-character-id="${escapeHtml(dataPayload.characterId ?? '')}" data-character-name="${escapeHtml(characterName)}" data-exported-at="${escapeHtml(exportedIso)}">
<header class="export-header">
<h1>${escapeHtml(title)}</h1>
<p class="export-meta">Exported from JanitorAI by JaniTavern on ${escapeHtml(exportedIso)}. ${transcript.length} message(s).</p>
</header>
<section class="messages">
${messagesHtml}
</section>
</main>
<script type="application/json" id="janitavern-chat-data">${JSON.stringify(dataPayload).replace(/</g, '\\u003c')}</script>
</body>
</html>`;
}

function parseSwipeFields(swipes, swipeId) {
  if (!Array.isArray(swipes)) return null;
  const texts = swipes.filter((item) => typeof item === 'string');
  if (texts.length === 0) return null;
  const id = Number.isInteger(swipeId) && swipeId >= 0 && swipeId < texts.length ? swipeId : 0;
  return { swipes: texts, swipeId: id };
}

export function parseChatHtml(html) {
  const text = String(html ?? '');
  const messages = [];
  MESSAGE_ARTICLE_PATTERN.lastIndex = 0;
  let match;
  while ((match = MESSAGE_ARTICLE_PATTERN.exec(text))) {
    const attributes = parseAttributes(match[1]);
    const body = match[2];
    const textMatch = MESSAGE_TEXT_PATTERN.exec(body);
    const role = attributes['data-role'] === 'user' ? 'user' : 'assistant';
    const message = {
      role,
      name: attributes['data-name'] ?? (role === 'user' ? 'User' : 'Character'),
      text: decodeHtml(textMatch ? textMatch[1] : ''),
      id: attributes['data-id'] ?? null,
      personaId: attributes['data-persona-id'] ?? null,
      createdAt: attributes['data-created-at'] ?? null,
    };
    if (attributes['data-swipes']) {
      try {
        const rawSwipes = JSON.parse(attributes['data-swipes']);
        const rawSwipeId = attributes['data-swipe-id'];
        const swipeId = rawSwipeId != null && /^\d+$/.test(rawSwipeId) ? Number(rawSwipeId) : 0;
        const parsed = parseSwipeFields(rawSwipes, swipeId);
        if (parsed) {
          message.swipes = parsed.swipes;
          message.swipeId = parsed.swipeId;
        }
      } catch {
        // Ignore malformed swipe metadata and keep the visible text.
      }
    }
    messages.push(message);
  }

  if (messages.length === 0) {
    const embedded = CHAT_DATA_PATTERN.exec(text);
    if (embedded) {
      try {
        const data = JSON.parse(embedded[1]);
        if (Array.isArray(data?.messages)) {
          for (const message of data.messages) {
            if (!message || typeof message !== 'object') continue;
            const parsed = {
              role: message.role === 'user' ? 'user' : 'assistant',
              name: message.name ?? (message.role === 'user' ? 'User' : 'Character'),
              text: typeof message.text === 'string' ? message.text : '',
              id: message.id ?? null,
              personaId: message.personaId ?? null,
              createdAt: message.createdAt ?? null,
            };
            const swipeFields = parseSwipeFields(message.swipes, message.swipeId);
            if (swipeFields) {
              parsed.swipes = swipeFields.swipes;
              parsed.swipeId = swipeFields.swipeId;
            }
            messages.push(parsed);
          }
        }
      } catch {
        // Fall through to the empty transcript.
      }
    }
  }

  return messages;
}

/**
 * Restructures the HTML transcript into the JSON chat shape SillyTavern's
 * /api/chats/import accepts with file_type=json (Agnai-style messages).
 * Replies with multiple alternatives also carry their swipes and active index.
 */
export function convertChatHtmlToSillyTavernJson(html) {
  const messages = parseChatHtml(html);
  return {
    messages: messages.map((message) => {
      const entry = {
        userId: message.role === 'user' ? 1 : 0,
        msg: message.text,
      };
      if (Array.isArray(message.swipes) && message.swipes.length > 1) {
        const swipes = message.swipes.slice();
        const swipeId = Number.isInteger(message.swipeId) && message.swipeId >= 0 && message.swipeId < swipes.length
          ? message.swipeId
          : 0;
        if (typeof swipes[swipeId] !== 'string') swipes[swipeId] = message.text;
        entry.swipes = swipes;
        entry.swipe_id = swipeId;
      }
      return entry;
    }),
  };
}

export function buildChatFileName(characterName, date = new Date()) {
  const safeName = String(characterName || 'JanitorAI chat')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'JanitorAI chat';
  const stamp = date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[:]/g, '-');
  return `${safeName} - ${stamp}.json`;
}

export function buildChatExport(view, { chatId = null, exportedAt = new Date(), activeSwipe = null } = {}) {
  const exportedDate = exportedAt instanceof Date ? exportedAt : new Date(exportedAt);
  const html = buildChatHtml(view, { chatId, exportedAt: exportedDate, activeSwipe });
  const parsed = parseChatHtml(html);
  const json = convertChatHtmlToSillyTavernJson(html);
  const characterName = view?.character?.name || view?.chat?.character_name || 'Character';
  const resolvedChatId = String(chatId ?? view?.chat?.id ?? '');
  return {
    chatId: resolvedChatId,
    characterId: view?.chat?.character_id ?? view?.character?.id ?? null,
    characterName,
    messageCount: parsed.length,
    fileName: buildChatFileName(characterName, exportedDate),
    html,
    json,
  };
}
