import { SUPABASE_STORAGE_KEY } from './constants.js';

export function sessionFromJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    let text = raw;
    // @supabase/ssr prefixes non-plain cookie payloads with "base64-".
    if (text.startsWith('base64-')) text = Buffer.from(text.slice('base64-'.length), 'base64').toString('utf8');
    const data = JSON.parse(text);
    if (!data?.access_token) return null;
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt: typeof data.expires_at === 'number' ? data.expires_at : 0,
      userId: data.user?.id ?? null,
    };
  } catch {
    return null;
  }
}

// JanitorAI stores its Supabase session in host cookies, chunked across numbered names.
export function sessionFromCookies(cookies, key = SUPABASE_STORAGE_KEY) {
  const byName = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
  const whole = sessionFromJson(byName.get(key));
  if (whole) return whole;
  let combined = '';
  for (let i = 0; i < 16; i += 1) {
    const part = byName.get(`${key}.${i}`);
    if (part == null) break;
    combined += part;
  }
  return combined ? sessionFromJson(combined) : null;
}
