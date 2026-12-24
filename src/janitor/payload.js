import { DEFAULT_GENERATION_SETTINGS, DEFAULT_PRONOUNS, JANITOR_DEFAULT_CONFIG } from './constants.js';

export function personaIdOf(message) {
  const value = message?.metadata?.persona_id;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function personaNameOf(message) {
  const value = message?.metadata?.persona_name;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function replaceMacros(text, userName, botName = '', pronouns) {
  const p = pronouns ?? DEFAULT_PRONOUNS;
  const map = {
    '{{bot}}': botName,
    '{{CHAR}}': botName,
    '{{char}}': botName,
    '{{USER}}': userName || 'Anon',
    '{{user}}': userName || 'Anon',
    '{char}': botName,
    '{user}': userName || 'Anon',
    '</response>': '',
    '</s>': '',
    '<|im_end|>': '',
    '<|im_start|>': '',
    '<bot>': botName,
    '<END>': '',
    '<response>': '',
    '<START>': '',
    '<user>': userName || 'Anon',
    '{{sub}}': p.subjective,
    '{{SUB}}': p.subjective,
    '{sub}': p.subjective,
    '{{obj}}': p.objective,
    '{{OBJ}}': p.objective,
    '{obj}': p.objective,
    '{{poss}}': p.possessive,
    '{{POSS}}': p.possessive,
    '{poss}': p.possessive,
    '{{poss_p}}': p.possessivePronoun,
    '{{POSS_P}}': p.possessivePronoun,
    '{poss_p}': p.possessivePronoun,
    '{{ref}}': p.reflexive,
    '{{REF}}': p.reflexive,
    '{ref}': p.reflexive,
  };
  let out = text;
  for (const [token, value] of Object.entries(map)) {
    out = out.replaceAll(new RegExp(escapeRegExp(token), 'gi'), value);
  }
  return out;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mergeAdjacent(messages) {
  const out = [];
  let previous;
  for (const message of messages) {
    if (previous && previous.is_bot === message.is_bot) {
      previous.message += `\n\n${message.message}`;
    } else {
      const copy = { ...message };
      out.push(copy);
      previous = copy;
    }
  }
  return out;
}

function trimHistory(messages, budget) {
  const kept = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    total += messages[i].message.length;
    if (total > budget) break;
    kept.push(messages[i]);
  }
  if (kept.length === 0) {
    throw new Error(`Your latest message was too large, please shorten it and try again (${budget} chars long)`);
  }
  return kept.reverse();
}

function buildProfilesList(messages, profile, personas, snapshotPersonas) {
  const result = [];
  const byId = new Map((personas ?? []).filter((p) => p.id).map((p) => [p.id, p]));
  const snapshotById = new Map((snapshotPersonas ?? []).filter((p) => p.id).map((p) => [p.id, p]));
  const names = new Map();
  const referenced = new Set();
  let usesProfile = false;

  for (const message of messages) {
    if (message.is_bot) continue;
    const id = personaIdOf(message);
    if (id) {
      referenced.add(id);
      const name = personaNameOf(message);
      if (name) names.set(id, name);
    } else {
      usesProfile = true;
    }
  }

  if (usesProfile || referenced.size === 0) {
    result.push({
      type: 'profile',
      id: profile.id,
      name: profile.name,
      ...(profile.profile ? { appearance: profile.profile } : {}),
      ...(profile.user_name ? { user_name: profile.user_name } : {}),
    });
  }

  for (const id of referenced) {
    const persona = byId.get(id);
    if (persona) {
      result.push({
        type: 'persona',
        id: persona.id,
        name: persona.name,
        ...(persona.pronouns != null ? { pronouns: persona.pronouns } : {}),
        ...(persona.appearance ? { appearance: persona.appearance } : {}),
      });
      continue;
    }
    const snapshot = snapshotById.get(id);
    if (snapshot) {
      result.push({
        type: 'persona',
        id,
        name: snapshot.name,
        pronouns: snapshot.pronouns,
        ...(snapshot.appearance ? { appearance: snapshot.appearance } : {}),
      });
      continue;
    }
    result.push({ type: 'persona', id, name: names.get(id) || 'Unknown persona' });
  }

  return result;
}

export function normalizeUserConfig(config) {
  const merged = { ...JANITOR_DEFAULT_CONFIG, ...(config ?? {}) };
  merged.generation_settings = {
    ...DEFAULT_GENERATION_SETTINGS,
    ...(config?.generation_settings ?? {}),
  };
  if (!Array.isArray(merged.bad_words)) merged.bad_words = [];
  if (merged.llm_prompt == null) merged.llm_prompt = '';
  return merged;
}

/**
 * Rebuilds the request body that the JanitorAI web client sends to
 * POST /generateAlpha for a fresh (NEW) chat message.
 */
export function buildGenerateBody({
  userConfig,
  profile,
  chat,
  chatMessages,
  newMessage,
  personas = [],
  snapshotPersonas = [],
  characterName = '',
}) {
  const config = normalizeUserConfig(userConfig);
  const settings = config.generation_settings;
  const api = config.api ?? 'janitor';
  const isProxy = api === 'openai' && config.open_ai_mode === 'proxy';
  const hasPremium = Array.isArray(profile.entitlements) && profile.entitlements.includes('premium_chat');
  const generous = api === 'openai' || api === 'claude' || hasPremium || isProxy || config.janitor_router_enabled === true;
  const charBudget = 4 * (generous ? 1_000_000 : 20_000);
  const textLimit = Math.floor(0.7 * charBudget);

  const mainMessages = chatMessages.filter((m) => m.is_main);
  const activePersona = chat.persona_id ? personas.find((p) => p.id === chat.persona_id) : undefined;

  let list = mainMessages;
  const last = list[list.length - 1];
  if (last?.is_bot || (last && last.message !== newMessage)) {
    list = list.concat({ is_bot: false, is_main: true, message: newMessage, chat_id: chat.id });
  } else if (!last) {
    list = [{ is_bot: false, is_main: true, message: newMessage, chat_id: chat.id }];
  }

  const merged = mergeAdjacent(list);
  const trimmed = trimHistory(merged, charBudget);
  const displayName = activePersona?.name ?? profile.name ?? '';

  const body = {
    chat: {
      character_id: chat.character_id,
      ...(chat.conversation_locale != null ? { conversation_locale: chat.conversation_locale } : {}),
      id: chat.id,
      ...(chat.persona_id != null ? { persona_id: chat.persona_id } : {}),
      summary: (chat.summary ?? '').substring(0, textLimit),
      ...(chat.summary_chat_id != null ? { summary_chat_id: chat.summary_chat_id } : {}),
      user_id: chat.user_id,
    },
    chatMessages: trimmed.map((message, index) => {
      let text = message.message;
      if (index === 0) {
        text = replaceMacros(text, displayName, characterName, activePersona?.pronouns);
      }
      return {
        ...(message.is_bot ? { character_id: chat.character_id } : {}),
        chat_id: message.chat_id ?? chat.id,
        created_at: message.created_at,
        id: message.id,
        is_bot: message.is_bot,
        is_main: message.is_main,
        message: text,
        ...(!message.is_bot ? { persona_id: personaIdOf(message) } : {}),
      };
    }),
    clientPlatform: 'web',
    generateMode: 'NEW',
    generateType: 'CHAT',
    ...(activePersona
      ? {
          personas: [
            {
              appearance: activePersona.appearance || undefined,
              id: activePersona.id,
              name: activePersona.name,
              pronouns: activePersona.pronouns ?? undefined,
              user_id: profile.id,
            },
          ],
        }
      : {}),
    profile: {
      id: profile.id,
      name: profile.name,
      user_appearance: (activePersona ? undefined : profile.profile) || undefined,
      user_name: profile.user_name || undefined,
    },
    profiles: buildProfilesList(trimmed, profile, personas, snapshotPersonas),
    userConfig: {
      ...pickUserConfig(config),
      llm_prompt: (config.llm_prompt ?? '').substring(0, textLimit),
    },
  };

  // Stringify round-trip drops undefined optional fields, keeping the wire shape clean.
  return JSON.parse(JSON.stringify(body));
}

function pickUserConfig(config) {
  return {
    allow_mobile_nsfw: config.allow_mobile_nsfw,
    api: config.api ?? 'janitor',
    bad_words: config.bad_words,
    claude_jailbreak_prompt: config.claude_jailbreak_prompt,
    claudeApiKey: config.claudeApiKey,
    claudeModel: config.claudeModel,
    generation_settings: config.generation_settings,
    janitor_router_enabled: config.janitor_router_enabled,
    open_ai_jailbreak_prompt: config.open_ai_jailbreak_prompt,
    open_ai_mode: config.open_ai_mode,
    open_ai_reverse_proxy: config.open_ai_reverse_proxy,
    openAIKey: config.openAIKey,
    openAiModel: config.openAiModel,
    proxy_global_prompt: config.proxy_global_prompt,
    proxy_reasoning: config.proxy_reasoning,
    reverseProxyKey: config.reverseProxyKey,
    text_streaming: config.text_streaming,
  };
}
