const SECRET_KEY_PATTERN =
  /^(?:authorization|cookie|set-cookie|headers|apikey|api_key|x-api-key|token|accesstoken|access_token|refreshtoken|refresh_token|password|secret|client_secret|reverseproxykey|openaikey|claudeapikey)$/i;

const SECRET_TEXT_KEY =
  '(?:reverseProxyKey|openAIKey|claudeApiKey|apiKey|api_key|apikey|x-api-key|authorization|cookie|set-cookie|access_token|refresh_token|accessToken|refreshToken|password|secret)';

function isSecretKey(key) {
  const original = String(key);
  const lower = original.toLowerCase();
  return (
    SECRET_KEY_PATTERN.test(lower) ||
    /Key$/.test(original) ||
    lower.endsWith('_key') ||
    lower === 'key' ||
    lower.includes('secret') ||
    lower.includes('password') ||
    lower.endsWith('token') ||
    lower.endsWith('_token')
  );
}

export function redactText(value) {
  return String(value)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-token]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, '[redacted-key]')
    .replace(
      new RegExp(
        `(["']?${SECRET_TEXT_KEY}["']?\\s*[:=]\\s*)(?!(?:Bearer|Basic)\\s+\\[redacted\\])(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}\\]]+)`,
        'gi',
      ),
      '$1[redacted]',
    );
}

export function redact(value, seen = new WeakSet()) {
  if (value == null) return value;
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, seen));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (isSecretKey(key)) {
      out[key] = '[redacted]';
    } else {
      out[key] = redact(item, seen);
    }
  }
  return out;
}

export function clipText(value, max = 30000) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[truncated ${text.length - max} characters]`;
}
