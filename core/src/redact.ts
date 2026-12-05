/**
 * Secret redaction for anything the server stores or broadcasts (tool labels,
 * conversation titles, agent messages). Pure, dependency-free: core depends on
 * nothing. Over-redacting a label is cheap; leaking a key to every viewer is not.
 */

export const REDACTED = '[redacted]';
export const REDACT_MAX_CHARS = 2000;

/** Name words that mark a value as secret: GITHUB_TOKEN, db_password, authToken, apiKey, --api-key.
 *  The word must start the name or follow a separator or a camelCase hump, and end the name or be
 *  followed by a separator, so `max_tokens`, `keyboard` and `hotkey` stay readable. Case-sensitive
 *  on purpose (the hump needs it), hence the spelled-out cases. */
const SECRET_WORD = String.raw`(?:[Tt]oken|TOKEN|[Ss]ecret|SECRET|[Pp]assw(?:or)?d|PASSW(?:OR)?D|[Aa]pi[_-]?[Kk]ey|API[_-]?KEY|apikey|APIKEY|[Kk]ey|KEY)`;
const NAME_BODY = String.raw`(?:[\w.-]*(?:[_.-]|[a-z0-9](?=[A-Z])))?${SECRET_WORD}(?:[_.-][\w.-]*)?`;
// The lookbehind starts matching only at a name start, so long words aren't rescanned (ReDoS).
const SECRET_NAME = String.raw`(?<![\w.-])${NAME_BODY}`;
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'&;|,]+)`;

const PATTERNS: Array<[RegExp, string]> = [
  // PEM private key blocks (an unterminated block is cut to the end).
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    REDACTED,
  ],
  // URLs with credentials: scheme://user:pass@host -> scheme://[redacted]@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, `$1${REDACTED}@`],
  // Authorization headers.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // Anthropic / OpenAI style keys (sk-ant-api03-..., sk-proj-..., sk-...).
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  // GitHub tokens.
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g, REDACTED],
  // AWS access key ids.
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  // Slack tokens.
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  // JWTs: three base64url parts, header starting with {" (eyJ).
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED],
  // --password value / --api-key "value" (the --name=value form is the next rule).
  [new RegExp(String.raw`(?<![\w.-])(--${NAME_BODY})[ \t]+(?!-)${VALUE}`, 'g'), `$1 ${REDACTED}`],
  // KEY=value, export KEY=value, token: value, "apiKey": "value"
  [new RegExp(String.raw`(${SECRET_NAME}["']?[ \t]*[=:][ \t]*)${VALUE}`, 'g'), `$1${REDACTED}`],
];

/** Redact secrets in one string, then cap it at REDACT_MAX_CHARS. */
export function redact(text: string): string {
  // Cut first so the patterns never scan huge input; anything past this is cut below anyway.
  let out = text.length > REDACT_MAX_CHARS * 2 ? text.slice(0, REDACT_MAX_CHARS * 2) : text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out.length > REDACT_MAX_CHARS || text.length > REDACT_MAX_CHARS * 2
    ? `${out.slice(0, REDACT_MAX_CHARS)}…[truncated]`
    : out;
}

/** redact() every string inside a JSON-shaped value (objects, arrays). Returns a copy. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
