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

function pickGroupedMessage(entry) {
  // Mirrors JanitorAI's Ar helper: prefer the selected real message, else the first real one.
  const real = entry.filter((message) => message?.id > 0);
  const pool = real.length > 0 ? real : entry;
  return pool.find((message) => message?.is_main) ?? pool[0] ?? null;
}

function selectDisplayedMessages(grouped) {
  const displayed = [];
  for (let index = 0; index < grouped.length; index += 1) {
    const entry = grouped[index];
    const isLast = index === grouped.length - 1;
    if (Array.isArray(entry)) {
      if (isLast) {
        const chosen = pickGroupedMessage(entry);
        if (chosen) displayed.push(chosen);
      } else {
        const mains = entry.filter((message) => message?.is_main);
        if (mains.length > 0) {
          for (const message of mains) displayed.push(message);
        } else {
          const chosen = pickGroupedMessage(entry);
          if (chosen) displayed.push(chosen);
        }
      }
    } else if (entry && (isLast || entry.is_main)) {
      displayed.push(entry);
    }
  }
  return displayed;
}

/**
 * Turns JanitorAI's newest-first chatMessages into chronological transcript entries.
 * Earlier reply alternatives keep only the selected (is_main) entry, while the
 * newest reply group is kept even when its reply is not marked is_main yet.
 * Continuation chunks are folded into the reply they continue.
 */
export function collectTranscriptMessages(view) {
  const rawMessages = [];
  if (Array.isArray(view?.chatMessages)) {
    for (const message of [...view.chatMessages].reverse()) {
      if (!message || typeof message !== 'object') continue;
      if (message.is_message === false) continue;
      rawMessages.push(message);
    }
  }
  const displayedMessages = selectDisplayedMessages(groupTrailingBotMessages(rawMessages));
  const personas = personaLookup(view);
  const chatPersona = view?.chat?.persona_id != null ? personas.get(String(view.chat.persona_id)) : null;
  const characterName = view?.character?.name || view?.chat?.character_name || 'Character';
  const transcript = [];

  for (const message of displayedMessages) {
    const text = messageText(message);
    if (text == null) continue;

    const isBot = message.is_bot === true;
    const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
    const isContinuation = metadata.is_continuation === true || message.is_continuation === true;

    if (isContinuation) {
      const previous = transcript.at(-1);
      if (previous && previous.role === 'assistant') {
        previous.text += text;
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

    transcript.push({
      role: isBot ? 'assistant' : 'user',
      name: isBot ? characterName : userName || 'User',
      text,
      id: message.id ?? null,
      personaId: personaId != null ? String(personaId) : null,
      createdAt: messageCreatedAt(message),
    });
  }

  return transcript;
}

export function buildChatHtml(view, { chatId = null, exportedAt = new Date() } = {}) {
  const transcript = collectTranscriptMessages(view);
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
    messages.push({
      role,
      name: attributes['data-name'] ?? (role === 'user' ? 'User' : 'Character'),
      text: decodeHtml(textMatch ? textMatch[1] : ''),
      id: attributes['data-id'] ?? null,
      personaId: attributes['data-persona-id'] ?? null,
      createdAt: attributes['data-created-at'] ?? null,
    });
  }

  if (messages.length === 0) {
    const embedded = CHAT_DATA_PATTERN.exec(text);
    if (embedded) {
      try {
        const data = JSON.parse(embedded[1]);
        if (Array.isArray(data?.messages)) {
          for (const message of data.messages) {
            if (!message || typeof message !== 'object') continue;
            messages.push({
              role: message.role === 'user' ? 'user' : 'assistant',
              name: message.name ?? (message.role === 'user' ? 'User' : 'Character'),
              text: typeof message.text === 'string' ? message.text : '',
              id: message.id ?? null,
              personaId: message.personaId ?? null,
              createdAt: message.createdAt ?? null,
            });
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
 */
export function convertChatHtmlToSillyTavernJson(html) {
  const messages = parseChatHtml(html);
  return {
    messages: messages.map((message) => ({
      userId: message.role === 'user' ? 1 : 0,
      msg: message.text,
    })),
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

export function buildChatExport(view, { chatId = null, exportedAt = new Date() } = {}) {
  const exportedDate = exportedAt instanceof Date ? exportedAt : new Date(exportedAt);
  const html = buildChatHtml(view, { chatId, exportedAt: exportedDate });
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
