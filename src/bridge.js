import { buildGenerateBody } from './janitor/payload.js';
import { JanitorError } from './janitor/client.js';
import { DEFAULT_GENERATION_SETTINGS } from './janitor/constants.js';
import { deriveAccountPlan } from './janitor/plan.js';

export class BridgeError extends Error {
  constructor(message, { code, status } = {}) {
    super(message);
    this.name = 'BridgeError';
    this.code = code ?? 'BRIDGE_ERROR';
    this.status = status;
  }
}

function normalizeProfile(raw) {
  const profile = raw && typeof raw === 'object' && raw.id == null && raw.profile ? raw.profile : raw;
  if (!profile || typeof profile !== 'object' || profile.id == null) {
    throw new BridgeError('Could not load your JanitorAI profile. Try signing in again.', { code: 'NO_PROFILE' });
  }
  return profile;
}

function ascending(messages) {
  // /chats/{id} returns messages newest first; the web client reverses them for display.
  return [...(messages ?? [])].reverse();
}

/**
 * Orchestrates one SillyTavern request into a fresh JanitorAI chat:
 * create chat -> load it -> save the prompt as a user message -> generateAlpha -> save reply.
 */
export class Bridge {
  constructor({ client, getTarget, getConfig, resolvePersona, onLog, onReplySaved }) {
    this.client = client;
    this.getTarget = getTarget;
    this.getConfig = getConfig;
    this.resolvePersona = resolvePersona;
    this.onLog = onLog ?? (() => {});
    this.onReplySaved = onReplySaved;
  }

  async generate({ prompt, signal, overrides, onDelta } = {}) {
    const text = typeof prompt === 'string' ? prompt.trim() : '';
    if (!text) throw new BridgeError('The request has no user prompt.', { code: 'EMPTY_PROMPT', status: 400 });

    const target = this.getTarget();
    if (!target?.characterId) {
      throw new BridgeError(
        'No active JanitorAI chat. Open a character chat in the JanitorAI window so JaniTavern knows which bot to use.',
        { code: 'NO_TARGET', status: 409 },
      );
    }

    const settings = this.getConfig();
    const profile = normalizeProfile(await this.client.getProfile());
    const plan = deriveAccountPlan(profile);
    const liveConfig = profile.config && typeof profile.config === 'object' ? profile.config : {};
    const liveGeneration =
      liveConfig.generation_settings && typeof liveConfig.generation_settings === 'object'
        ? liveConfig.generation_settings
        : null;
    const baseGeneration = { ...DEFAULT_GENERATION_SETTINGS, ...(liveGeneration ?? {}) };
    const generation = { ...baseGeneration };
    const sources = {
      temperature: numberOrNull(liveGeneration?.temperature) != null ? 'janitorai-profile' : 'defaults',
      maxNewTokens: numberOrNull(liveGeneration?.max_new_token) != null ? 'janitorai-profile' : 'defaults',
      shortResponses:
        typeof liveGeneration?.enable_short_responses === 'boolean' ? 'janitorai-profile' : 'defaults',
      contextLength: 'janitorai-plan',
    };

    const localGeneration = settings.janitorConfig?.generation_settings ?? {};
    if (settings.syncGenerationSettings) {
      if (typeof localGeneration.temperature === 'number') {
        generation.temperature = localGeneration.temperature;
        sources.temperature = 'sillytavern-sync';
      }
      if (typeof localGeneration.max_new_token === 'number' && localGeneration.max_new_token > 0) {
        generation.max_new_token = localGeneration.max_new_token;
        sources.maxNewTokens = 'sillytavern-sync';
      }
    }
    const shortResponses =
      typeof settings.shortResponses === 'boolean'
        ? settings.shortResponses
        : localGeneration.enable_short_responses === true;
    generation.enable_short_responses = shortResponses;
    sources.shortResponses = 'janitavern-setting';
    if (overrides?.temperature != null) {
      generation.temperature = overrides.temperature;
      sources.temperature = 'sillytavern-request';
    }
    if (overrides?.maxNewTokens != null) {
      generation.max_new_token = overrides.maxNewTokens;
      sources.maxNewTokens = 'sillytavern-request';
    }

    const userConfig = {
      ...settings.janitorConfig,
      ...liveConfig,
      generation_settings: generation,
    };

    // The JanitorAI API context window comes from the account plan, not the proxy context_length slider.
    const usesJanitorApi = (userConfig.api ?? 'janitor') === 'janitor';
    const contextLength = usesJanitorApi
      ? plan.contextLimit
      : numberOrNull(baseGeneration.context_length) ?? plan.contextLimit;
    if (!usesJanitorApi) {
      sources.contextLength =
        numberOrNull(liveGeneration?.context_length) != null ? 'janitorai-profile' : 'defaults';
    }

    const personas = await this.client.getPersonas();
    // The persona picker only changes local page state, so read it from the open chat page.
    const livePersona = await this.resolvePersona?.(target);
    const selectedPersonaId = livePersona?.resolved ? livePersona.personaId : target.personaId ?? null;
    const personaIdForNewChat =
      selectedPersonaId && selectedPersonaId !== 'profile' ? selectedPersonaId : undefined;

    const created = await this.client.createChat(target.characterId, {
      personaId: personaIdForNewChat,
    });
    const chatId = created?.id ?? created?.chat?.id;
    if (chatId == null) {
      throw new BridgeError('JanitorAI did not return a chat id for the new chat.', { code: 'CHAT_NOT_CREATED' });
    }
    this.onLog('info', `New JanitorAI chat ${chatId} for character ${target.characterId}`);

    let chat = { ...created, id: chatId, character_id: created?.character_id ?? target.characterId };
    let characterName = target.characterName ?? '';
    let personaId = personaIdForNewChat ?? null;
    let messageCount = 0;
    try {
      const view = await this.client.getChat(chatId);
      chat = view?.chat ?? chat;
      characterName = view?.character?.name ?? characterName;
      const activePersona = chat.persona_id
        ? personas.find((p) => p.id === chat.persona_id) ??
          (view?.personas ?? []).find((p) => p.id === chat.persona_id)
        : undefined;
      personaId = activePersona?.id ?? chat.persona_id ?? personaIdForNewChat ?? null;
      const personaMetadata = activePersona
        ? { persona_avatar: activePersona.avatar, persona_id: activePersona.id, persona_name: activePersona.name }
        : { persona_id: null };

      // The web client masks appearance on shared source snapshots but keeps the rest for the profiles list.
      const snapshot = view?.source_snapshot;
      const snapshotPersonas = Array.isArray(snapshot?.personas)
        ? snapshot.share_persona
          ? snapshot.personas
          : snapshot.personas.map((p) => ({ ...p, appearance: null }))
        : [];

      const messages = ascending(view?.chatMessages);
      messageCount = messages.length;
      const localMessage = {
        character_id: chat.character_id,
        chat_id: chat.id,
        is_bot: false,
        is_main: true,
        message: text,
        metadata: personaMetadata,
      };
      let saved;
      try {
        saved = await this.client.saveMessage(chat.id, localMessage);
      } catch (err) {
        throw new BridgeError(`JanitorAI rejected the prompt message: ${err.message}`, { code: 'SAVE_FAILED' });
      }
      const question = { ...localMessage, ...(saved && typeof saved === 'object' ? saved : {}) };
      if (question.message == null) question.message = text;
      messages.push(question);
      messageCount = messages.length;

      const body = buildGenerateBody({
        userConfig,
        profile,
        chat,
        chatMessages: messages,
        newMessage: text,
        personas,
        snapshotPersonas,
        characterName,
      });
      const personaName = activePersona?.name ?? (chat.persona_id ? null : profile.user_name || profile.name || null);
      this.onLog('debug', `generateAlpha body: ${body.chatMessages.length} message(s), persona=${personaName ?? 'profile'}`);
      this.onLog(
        'info',
        `JanitorAI generation settings: temperature=${formatSetting(generation.temperature)} (${sources.temperature}), max_tokens=${formatSetting(generation.max_new_token)} (${sources.maxNewTokens}), response_length=${shortResponses ? 'shorter' : 'standard'} (${sources.shortResponses})`,
      );

      let content = '';
      let thinking = '';
      let finishReason = null;
      let generationRequestId = null;
      let modelVersion = null;
      for await (const event of this.client.streamGenerate({ body, signal })) {
        if (event.type === 'content') {
          content += event.text;
          if (typeof onDelta === 'function') onDelta(event.text);
        } else if (event.type === 'thinking') thinking += event.text;
        else if (event.type === 'finish') finishReason = event.reason;
        else if (event.type === 'meta') {
          generationRequestId = event.generationRequestId ?? generationRequestId;
          modelVersion = event.modelVersion ?? modelVersion;
        }
      }
      this.onLog('info', `Reply received (${content.length} chars, finish=${finishReason ?? 'none'})`);

      let replySaved = false;
      if (content.trim()) {
        // Best effort: keep the fresh JanitorAI chat consistent when the user opens it.
        try {
          await this.client.saveMessage(chat.id, {
            character_id: chat.character_id,
            chat_id: chat.id,
            is_bot: true,
            is_main: true,
            message: content,
            rating: null,
            ...(generationRequestId || modelVersion
              ? { metadata: botMetadata(generationRequestId, modelVersion) }
              : {}),
          });
          replySaved = true;
        } catch (err) {
          this.onLog('warn', `Could not save the bot reply to chat ${chat.id}: ${err.message}`);
        }
      }
      if (replySaved) messageCount += 1;

      return {
        content,
        thinking,
        finishReason: normalizeFinishReason(finishReason),
        chatId: chat.id,
        characterName,
        personaName,
        generationRequestId,
        modelVersion,
        generation: {
          temperature: numberOrNull(generation.temperature),
          maxNewTokens: numberOrNull(generation.max_new_token),
          shortResponses,
          contextLength,
          profile: {
            temperature: numberOrNull(baseGeneration.temperature),
            maxNewTokens: numberOrNull(baseGeneration.max_new_token),
            shortResponses: baseGeneration.enable_short_responses === true,
            contextLength,
          },
          sources,
          requestOverrides: {
            temperature: overrides?.temperature ?? null,
            maxNewTokens: overrides?.maxNewTokens ?? null,
          },
          liveProfileConfig: Boolean(liveGeneration),
        },
      };
    } finally {
      // A new chat already exists, so switch the page to it even if generation was
      // cancelled or failed before the reply could be saved.
      if (typeof this.onReplySaved === 'function') {
        try {
          await this.onReplySaved({
            chatId: String(chat.id),
            characterId: chat.character_id ?? target.characterId,
            characterName,
            personaId,
            messageCount,
          });
        } catch (err) {
          this.onLog('warn', `Could not switch the JanitorAI page to chat ${chat.id}: ${err.message}`);
        }
      }
    }
  }
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function formatSetting(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'unset';
}

const MODEL_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// Mirrors the metadata the web client attaches to a saved bot reply.
function botMetadata(generationRequestId, modelVersion) {
  const metadata = {};
  if (generationRequestId && REQUEST_ID_PATTERN.test(generationRequestId)) {
    metadata.generation_request_ids = [generationRequestId];
  }
  const validModel = typeof modelVersion === 'string' && MODEL_VERSION_PATTERN.test(modelVersion);
  metadata.jllm_model_version = validModel ? modelVersion : null;
  metadata.jllm_model_request_id =
    validModel && typeof generationRequestId === 'string' && REQUEST_ID_PATTERN.test(generationRequestId)
      ? generationRequestId
      : null;
  return metadata;
}

function normalizeFinishReason(reason) {
  if (!reason) return 'stop';
  if (['stop', 'length', 'content_filter', 'tool_calls'].includes(reason)) return reason;
  if (reason === 'max_tokens' || reason === 'max_output_tokens') return 'length';
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  return 'stop';
}

export function isAuthFailure(err) {
  return err instanceof JanitorError && (err.status === 401 || err.status === 403 || err.code === 'NOT_AUTHENTICATED');
}
