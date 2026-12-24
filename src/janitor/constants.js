export const ORIGIN = 'https://janitorai.com';
export const HAMPTER_BASE = `${ORIGIN}/hampter`;
export const GENERATE_URL = `${ORIGIN}/generateAlpha`;

// Sent as x-app-version; the web bundle ships this value in its constants chunk.
export const APP_VERSION = '10.0.0.264';

export const SUPABASE_URL = 'https://mcmzxtzommpnxkynddbo.supabase.co';
export const SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1jbXp4dHpvbW1wbnhreW5kZGJvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3MjgzNzA3NDAsImV4cCI6MjA0Mzk0Njc0MH0.UfRPni4ga9Lmin8j0JjV5ouuK9bXp8tsqPJ8pMTDDAI';
export const SUPABASE_STORAGE_KEY = 'sb-mcmzxtzommpnxkynddbo-auth-token';

export const DEFAULT_GENERATION_SETTINGS = {
  context_length: 50000,
  enable_reasoning: true,
  enable_reasoning_chat: false,
  enable_router_temperature: false,
  enable_short_responses: false,
  max_new_token: 0,
  prefill_enabled: false,
  prefill_text: '',
  temperature: 1,
};

// Mirrors the defaults the JanitorAI web app keeps in its persisted user config.
export const JANITOR_DEFAULT_CONFIG = {
  api: 'janitor',
  allow_mobile_nsfw: false,
  bad_words: [],
  generation_settings: { ...DEFAULT_GENERATION_SETTINGS },
  llm_prompt: '',
  text_streaming: true,
};

export const DEFAULT_PRONOUNS = {
  subjective: 'they',
  objective: 'them',
  possessive: 'their',
  possessivePronoun: 'theirs',
  reflexive: 'themselves',
};
