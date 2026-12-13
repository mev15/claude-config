/**
 * Shared privacy, redaction, and lightweight TOML lexical helpers used by both
 * `scripts/lint-skills.mjs` and `scripts/sync-config.mjs`.
 */

const TOKEN_METRIC_WORDS = new Set([
  'budget',
  'threshold',
  'limit',
  'count',
  'cap',
  'window',
  'usage',
  'max',
  'min',
  'pending',
  'context',
  'prompt',
  'output',
  'input',
]);

const SENSITIVE_SINGLE_WORDS = new Set([
  'authorization',
  'bearer',
  'token',
  'secret',
  'secrets',
  'password',
  'passwd',
  'pwd',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'apikey',
  'authkey',
  'authtoken',
  'accesstoken',
  'accesskey',
  'refreshtoken',
  'bearertoken',
  'privatekey',
  'clientsecret',
  'sessionkey',
  'signingkey',
  'headers',
]);

const SENSITIVE_WORD_PAIRS = [
  ['api', 'key'],
  ['auth', 'key'],
  ['private', 'key'],
  ['access', 'key'],
  ['secret', 'key'],
  ['session', 'key'],
  ['signing', 'key'],
  ['encryption', 'key'],
  ['http', 'headers'],
  ['x', 'auth'],
  ['proxy', 'auth'],
  ['basic', 'auth'],
  ['bearer', 'auth'],
  ['api', 'auth'],
  ['http', 'auth'],
];

const ENV_AUTH_KEY_RE = /^(?:[A-Z0-9]+_)*AUTH(?:_[A-Z0-9]+)*$/;

/**
 * Split camelCase / PascalCase / snake_case / kebab-case identifiers into
 * normalized lowercase semantic words.
 */
export function splitKeyWords(key) {
  return String(key || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Return true if a JSON/TOML/env key name is likely to hold credentials or auth headers.
 * Exempts only genuine token-metric names (e.g. `recallTokenBudget`, `commitTokenThreshold`).
 */
export function isSensitiveKeyName(key) {
  const raw = String(key || '').trim();
  const words = splitKeyWords(raw);
  if (words.length === 0) return false;

  // Standalone `auth` or UPPER_SNAKE env-style `*AUTH*` (without catching camelCase container objects like `customAuth`)
  if ((words.length === 1 && words[0] === 'auth') || ENV_AUTH_KEY_RE.test(raw)) {
    return true;
  }

  const isTokenMetric =
    words.includes('token')
    && words.some((w) => TOKEN_METRIC_WORDS.has(w))
    && !words.some((w) => ['auth', 'access', 'refresh', 'bearer', 'api', 'secret', 'password', 'private', 'session', 'id', 'oauth', 'github', 'custom', 'csrf'].includes(w));

  for (const w of words) {
    if (w === 'token' && isTokenMetric) continue;
    if (SENSITIVE_SINGLE_WORDS.has(w)) return true;
  }

  for (let i = 0; i < words.length - 1; i++) {
    for (const [a, b] of SENSITIVE_WORD_PAIRS) {
      if (words[i] === a && words[i + 1] === b) return true;
    }
  }
  return false;
}

/**
 * Matches hardcoded local user home paths, including inside permission rules
 * like `Read(/home/alice/private/**)` or standalone home directories.
 */
export const HARDCODED_HOME_PATH_RE =
  /(?:^|[\s"'=:,(\[{])(?:\/root(?:\/|$|[\s"'`),\]}])|\/home\/[A-Za-z0-9._-]+(?:\/|$|[\s"'`),\]}])|\/Users\/[A-Za-z0-9._-]+(?:\/|$|[\s"'`),\]}]))/;

const URL_USERINFO_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'@:]+(?::[^/\s"'@]+)?)(@)/g;
const URL_SENSITIVE_QUERY_RE =
  /([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|token|auth|key|secret|password|sig|signature)=)(?!<)([^&#\s"'`]+)/gi;

const INLINE_SECRET_VALUE_RE =
  /(?:\bsk-(?:ant-)?[A-Za-z0-9_-]{10,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+(?!<)[A-Za-z0-9._-]{12,}\b)/i;

const SENSITIVE_ARG_FLAG_RE =
  /^(?:-H|--header|--(?:[a-z0-9_-]*-)?(?:api[-_]?key|token|secret|password|auth(?:orization)?))$/i;

const ENV_ASSIGN_IN_STR_RE = /(?:^|[\s;|&(])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s"'`;|&]+)/g;
const HEADER_KV_IN_STR_RE = /(?:^|[\s"';])([A-Za-z][A-Za-z0-9_-]*)\s*:\s*([^\s"';]+)/g;
const CLI_FLAG_IN_STR_RE = /(?:^|\s)--([A-Za-z][A-Za-z0-9_-]*)(?:=|\s+)("[^"]*"|'[^']*'|[^\s"'`;|&]+)/g;
const SHORT_HEADER_FLAG_RE = /(?:^|\s)-H\s+("[^"]*"|'[^']*'|[^\s"'`;|&]+)/g;

function isPlaceholderVal(raw) {
  const unquoted = String(raw || '').replace(/^["']|["']$/g, '').trim();
  return !unquoted || unquoted.startsWith('<');
}

function hasDynamicSensitivePattern(value) {
  // 1. Inline env assignments like `env AUTH=SYNTH helper` or `SERVICE_AUTH=SYNTH`
  ENV_ASSIGN_IN_STR_RE.lastIndex = 0;
  let m;
  while ((m = ENV_ASSIGN_IN_STR_RE.exec(value)) !== null) {
    if (!isPlaceholderVal(m[2]) && isSensitiveKeyName(m[1])) return true;
  }

  // 2. Inline header name:value pairs like `"X-Auth: SYNTH"`, `Authorization: ...`
  HEADER_KV_IN_STR_RE.lastIndex = 0;
  while ((m = HEADER_KV_IN_STR_RE.exec(value)) !== null) {
    const headerName = m[1];
    const headerVal = m[2];
    if (headerVal.startsWith('//')) continue; // skip URL schemes like https://
    if (!isPlaceholderVal(headerVal) && isSensitiveKeyName(headerName)) return true;
  }

  // 3. Long CLI flags like `--token SYNTH`, `--access-token SYNTH`, `--header "X-Auth: SYNTH"`, `--header=...`
  CLI_FLAG_IN_STR_RE.lastIndex = 0;
  while ((m = CLI_FLAG_IN_STR_RE.exec(value)) !== null) {
    const flagName = m[1];
    const flagVal = m[2];
    if (isPlaceholderVal(flagVal)) continue;
    if (flagName.toLowerCase() === 'header') {
      const inner = flagVal.replace(/^["']|["']$/g, '');
      const colonIdx = inner.indexOf(':');
      if (colonIdx > 0) {
        const hName = inner.slice(0, colonIdx).trim();
        const hVal = inner.slice(colonIdx + 1).trim();
        if (!isPlaceholderVal(hVal) && isSensitiveKeyName(hName)) return true;
      }
      continue;
    }
    if (isSensitiveKeyName(flagName)) return true;
  }

  // 4. Short `-H "X-Auth: SYNTH"` headers
  SHORT_HEADER_FLAG_RE.lastIndex = 0;
  while ((m = SHORT_HEADER_FLAG_RE.exec(value)) !== null) {
    const inner = m[1].replace(/^["']|["']$/g, '');
    const colonIdx = inner.indexOf(':');
    if (colonIdx > 0) {
      const hName = inner.slice(0, colonIdx).trim();
      const hVal = inner.slice(colonIdx + 1).trim();
      if (!isPlaceholderVal(hVal) && isSensitiveKeyName(hName)) return true;
    }
  }

  return false;
}

/**
 * Return true if a string value embeds URL credentials, sensitive query params,
 * secret tokens, inline env secret assignments, sensitive headers, or secret CLI flags.
 */
export function containsSensitiveValue(value) {
  if (typeof value !== 'string' || !value) return false;
  if (URL_USERINFO_RE.test(value)) {
    URL_USERINFO_RE.lastIndex = 0;
    return true;
  }
  URL_USERINFO_RE.lastIndex = 0;
  if (URL_SENSITIVE_QUERY_RE.test(value)) {
    URL_SENSITIVE_QUERY_RE.lastIndex = 0;
    return true;
  }
  URL_SENSITIVE_QUERY_RE.lastIndex = 0;
  if (INLINE_SECRET_VALUE_RE.test(value)) return true;
  return hasDynamicSensitivePattern(value);
}

/**
 * Return true if an argument array passes a credential value right after a
 * secret-carrying CLI flag (e.g. `["--token", "SYNTH"]`).
 */
export function containsSensitiveArgPair(arr) {
  if (!Array.isArray(arr)) return false;
  for (let i = 0; i < arr.length - 1; i++) {
    const flag = arr[i];
    const next = arr[i + 1];
    if (typeof flag === 'string' && typeof next === 'string' && SENSITIVE_ARG_FLAG_RE.test(flag)) {
      if (!next.startsWith('<')) return true;
    }
  }
  return false;
}

/**
 * Redact credential-bearing URLs, query params, inline env vars, or secret flags
 * inside string values for display/diff output.
 */
export function sanitizeDisplayString(value) {
  if (typeof value !== 'string') return value;
  let out = value.replace(URL_USERINFO_RE, '$1<redacted>$3');
  out = out.replace(URL_SENSITIVE_QUERY_RE, '$1<redacted>');
  if (INLINE_SECRET_VALUE_RE.test(out) || hasDynamicSensitivePattern(out)) {
    return '<redacted>';
  }
  return out;
}

/**
 * Redact secret values passed in split CLI argument arrays like `["--token", "SYNTH"]`.
 */
export function redactDisplayArray(arr, itemRedactor = (x) => x) {
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const prev = i > 0 ? arr[i - 1] : null;
    if (
      typeof prev === 'string'
      && SENSITIVE_ARG_FLAG_RE.test(prev)
      && typeof arr[i] === 'string'
      && !arr[i].startsWith('<')
    ) {
      out.push('<redacted>');
    } else {
      out.push(itemRedactor(arr[i]));
    }
  }
  return out;
}

/**
 * Extract only safe location metadata from a JSON.parse SyntaxError so raw file
 * snippets (which may contain credentials) are never echoed to stdout/stderr.
 */
export function safeJsonErrorSummary(err) {
  const msg = String(err?.message || '');
  const lineCol = msg.match(/\bline\s+(\d+)\s+column\s+(\d+)\b/i);
  if (lineCol) return `invalid JSON syntax at line ${lineCol[1]}, column ${lineCol[2]}`;
  const pos = msg.match(/\bposition\s+(\d+)\b/i);
  if (pos) return `invalid JSON syntax at position ${pos[1]}`;
  return 'invalid JSON syntax';
}

function decodeBasicString(str, startQuoteIdx) {
  let j = startQuoteIdx + 1;
  let out = '';
  while (j < str.length) {
    const ch = str[j];
    if (ch === '\\') {
      const next = str[j + 1];
      if (next === undefined) return null;
      if (next === 'b') { out += '\b'; j += 2; continue; }
      if (next === 't') { out += '\t'; j += 2; continue; }
      if (next === 'n') { out += '\n'; j += 2; continue; }
      if (next === 'f') { out += '\f'; j += 2; continue; }
      if (next === 'r') { out += '\r'; j += 2; continue; }
      if (next === '"' || next === '\\') { out += next; j += 2; continue; }
      if (next === 'u') {
        const hex = str.slice(j + 2, j + 6);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
        const cp = parseInt(hex, 16);
        if (cp >= 0xD800 && cp <= 0xDFFF) return null;
        out += String.fromCodePoint(cp);
        j += 6;
        continue;
      }
      if (next === 'U') {
        const hex = str.slice(j + 2, j + 10);
        if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return null;
        const cp = parseInt(hex, 16);
        if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return null;
        out += String.fromCodePoint(cp);
        j += 10;
        continue;
      }
      return null;
    }
    if (ch === '"') {
      return { value: out, raw: str.slice(startQuoteIdx, j + 1), nextPos: j + 1 };
    }
    out += ch;
    j++;
  }
  return null;
}

/**
 * Parse a single TOML bare or quoted key starting at `pos` inside `str`.
 * Properly decodes basic string escapes including `\uXXXX` and `\UXXXXXXXX`.
 */
export function readTomlKeyToken(str, startPos) {
  let i = startPos;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
  if (i >= str.length) return null;

  if (str[i] === '"') {
    const decoded = decodeBasicString(str, i);
    if (!decoded) return null;
    return { key: decoded.value, raw: decoded.raw, nextPos: decoded.nextPos };
  }

  if (str[i] === "'") {
    const end = str.indexOf("'", i + 1);
    if (end < 0) return null;
    return { key: str.slice(i + 1, end), raw: str.slice(i, end + 1), nextPos: end + 1 };
  }

  const m = str.slice(i).match(/^[A-Za-z0-9_-]+/);
  if (!m) return null;
  return { key: m[0], raw: m[0], nextPos: i + m[0].length };
}

/**
 * Parse a dotted TOML key path from `str` starting at `startPos` until `stopChar`
 * (`]` or `=`). Returns `{ segments, rawKey, nextPos }` or `null`.
 */
export function readTomlKeyPath(str, startPos, stopChar) {
  const segments = [];
  let pos = startPos;
  while (pos < str.length && (str[pos] === ' ' || str[pos] === '\t')) pos++;
  const firstStart = pos;
  let lastEnd = pos;

  while (true) {
    const tok = readTomlKeyToken(str, pos);
    if (!tok) return null;
    segments.push(tok.key);
    lastEnd = tok.nextPos;
    pos = tok.nextPos;
    while (pos < str.length && (str[pos] === ' ' || str[pos] === '\t')) pos++;
    if (pos < str.length && str[pos] === '.') {
      pos++;
      continue;
    }
    if (pos < str.length && str[pos] === stopChar) {
      return {
        segments,
        rawKey: str.slice(firstStart, lastEnd),
        nextPos: pos,
      };
    }
    return null;
  }
}

/**
 * Parse a TOML table header line (`[a.b."c[0]"]` or `[[arr]]`).
 * Handles brackets, `#`, and unicode escapes inside quoted key segments.
 */
export function parseTomlHeaderLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;

  const isArrayTable = trimmed.startsWith('[[');
  const start = isArrayTable ? 2 : 1;
  const parsed = readTomlKeyPath(trimmed, start, ']');
  if (!parsed) return null;

  let after = parsed.nextPos + 1;
  if (isArrayTable) {
    if (trimmed[after] !== ']') return null;
    after++;
  }
  const rest = trimmed.slice(after).trim();
  if (rest && !rest.startsWith('#')) return null;

  return {
    isArrayTable,
    segments: parsed.segments,
    rawHeader: trimmed.slice(0, after),
  };
}

/**
 * Parse a TOML `key = value` line into normalized key segments, raw left-hand
 * key text, raw value (without trailing comment), and trailing comment suffix.
 */
export function parseTomlAssignmentLine(line) {
  const indentMatch = line.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : '';
  const body = line.slice(indent.length);
  if (!body || body.startsWith('#') || body.startsWith('[')) return null;

  const lhs = readTomlKeyPath(body, 0, '=');
  if (!lhs) return null;

  const afterEq = body.slice(lhs.nextPos + 1);
  const { value, trailing } = splitTomlValueAndComment(afterEq);
  return {
    indent,
    segments: lhs.segments,
    rawKey: lhs.rawKey,
    value,
    trailing,
    rawAfterEq: afterEq,
  };
}

/**
 * Split the right-hand side of a TOML assignment into trimmed value and
 * preserved trailing comment (including leading whitespace before `#`).
 */
export function splitTomlValueAndComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      if (raw.slice(i, i + 3) === '"""') return { value: raw.trim(), trailing: '' };
      inDouble = true;
    } else if (ch === "'") {
      if (raw.slice(i, i + 3) === "'''") return { value: raw.trim(), trailing: '' };
      inSingle = true;
    } else if (ch === '#') {
      const before = raw.slice(0, i);
      const value = before.trim();
      const wsMatch = before.match(/(\s*)$/);
      const trailing = `${wsMatch ? wsMatch[1] : ' '}${raw.slice(i)}`;
      return { value, trailing };
    }
  }
  return { value: raw.trim(), trailing: '' };
}

/**
 * Parse a simple single-line TOML literal (string, bool, number, or flat array
 * of simple literals). Returns `{ ok: true, value }` or `{ ok: false }`.
 */
export function parseSimpleTomlValue(rawValue) {
  const s = String(rawValue || '').trim();
  if (!s) return { ok: false };
  if (s === 'true') return { ok: true, value: true };
  if (s === 'false') return { ok: true, value: false };
  if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/.test(s)) {
    const n = Number(s.replace(/_/g, ''));
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
  }
  if (s.startsWith('"') && !s.startsWith('"""')) {
    const decoded = decodeBasicString(s, 0);
    if (decoded && decoded.nextPos === s.length) return { ok: true, value: decoded.value };
    return { ok: false };
  }
  if (s.startsWith("'") && !s.startsWith("'''")) {
    const end = s.indexOf("'", 1);
    if (end === s.length - 1) return { ok: true, value: s.slice(1, -1) };
    return { ok: false };
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return { ok: true, value: [] };
    const items = splitTopLevelTomlList(inner);
    if (!items) return { ok: false };
    const values = [];
    for (const part of items) {
      const parsed = parseSimpleTomlValue(part);
      if (!parsed.ok) return { ok: false };
      values.push(parsed.value);
    }
    return { ok: true, value: values };
  }
  return { ok: false };
}

const TOML_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$|^\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/**
 * Validate whether a single-line TOML value expression is syntactically valid
 * (primitives, RFC3339 date/time, arrays, or inline tables with valid nested values).
 */
export function isValidTomlSingleLineValue(rawValue) {
  const s = String(rawValue || '').trim();
  if (!s) return false;
  if (parseSimpleTomlValue(s).ok) return true;
  if (TOML_DATETIME_RE.test(s)) return true;

  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return true;
    const items = splitTopLevelTomlList(inner);
    if (!items) return false;
    return items.every((item) => isValidTomlSingleLineValue(item));
  }

  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return true;
    // TOML inline tables forbid trailing commas
    const pairs = splitTopLevelTomlList(inner, { allowTrailingComma: false });
    if (!pairs) return false;
    const seen = new Set();
    for (const pair of pairs) {
      const lhs = readTomlKeyPath(pair, 0, '=');
      if (!lhs) return false;
      const sig = JSON.stringify(lhs.segments);
      if (seen.has(sig)) return false;
      seen.add(sig);
      const rhs = pair.slice(lhs.nextPos + 1).trim();
      if (!isValidTomlSingleLineValue(rhs)) return false;
    }
    return true;
  }

  return false;
}

function splitTopLevelTomlList(inner, { allowTrailingComma = true } = {}) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      if (depth === 0) return null;
      depth--;
    } else if (ch === ',' && depth === 0) {
      const chunk = inner.slice(start, i).trim();
      if (!chunk) return null; // Reject leading or consecutive commas like [, "a"] or ["a",, "b"]
      parts.push(chunk);
      start = i + 1;
    }
  }
  if (inSingle || inDouble || depth !== 0) return null;
  const tail = inner.slice(start).trim();
  if (tail) {
    parts.push(tail);
  } else if (parts.length > 0 && !allowTrailingComma) {
    return null;
  }
  return parts;
}

/**
 * Scan a TOML line while tracking multiline string / bracket / brace depth so
 * callers can tell whether subsequent lines are inside a multiline value.
 */
export function advanceTomlMultilineState(line, state) {
  let { quote, bracketDepth, braceDepth } = state;
  let i = 0;
  let escaped = false;

  while (i < line.length) {
    if (quote === '"""') {
      if (escaped) {
        escaped = false;
        i++;
        continue;
      }
      if (line[i] === '\\') {
        escaped = true;
        i++;
        continue;
      }
      if (line.slice(i, i + 3) === '"""') {
        quote = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    if (quote === "'''") {
      if (line.slice(i, i + 3) === "'''") {
        quote = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (ch === '#') break;
    if (line.slice(i, i + 3) === '"""') {
      quote = '"""';
      i += 3;
      continue;
    }
    if (line.slice(i, i + 3) === "'''") {
      quote = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      const decoded = decodeBasicString(line, i);
      if (!decoded) {
        // Mark as unterminated quote so callers reject malformed lines
        return { quote: '"', bracketDepth, braceDepth };
      }
      i = decoded.nextPos;
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return { quote: "'", bracketDepth, braceDepth };
      i = end + 1;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    i++;
  }

  return { quote, bracketDepth, braceDepth };
}

/**
 * Recursively collect all nested key paths and string literals from a TOML
 * inline table `{ ... }` or array `[...]` (including arrays of inline tables).
 */
export function inspectTomlComplexValue(rawValue, prefixSegments = []) {
  const keyPaths = [];
  const stringValues = [];
  const trimmed = String(rawValue || '').trim();

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    const pairs = inner ? splitTopLevelTomlList(inner, { allowTrailingComma: false }) : [];
    if (pairs === null) return { ok: false, keyPaths, stringValues };
    for (const pair of pairs) {
      const lhs = readTomlKeyPath(pair, 0, '=');
      if (!lhs) return { ok: false, keyPaths, stringValues };
      const fullPath = [...prefixSegments, ...lhs.segments];
      keyPaths.push(fullPath);
      const rhs = pair.slice(lhs.nextPos + 1).trim();
      const nested = inspectTomlComplexValue(rhs, fullPath);
      if (!nested.ok) return { ok: false, keyPaths, stringValues };
      keyPaths.push(...nested.keyPaths);
      stringValues.push(...nested.stringValues);
    }
    return { ok: true, keyPaths, stringValues };
  }

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    const items = inner ? splitTopLevelTomlList(inner) : [];
    if (items === null) return { ok: false, keyPaths, stringValues };
    for (const item of items) {
      const nested = inspectTomlComplexValue(item, prefixSegments);
      if (!nested.ok) return { ok: false, keyPaths, stringValues };
      keyPaths.push(...nested.keyPaths);
      stringValues.push(...nested.stringValues);
    }
    return { ok: true, keyPaths, stringValues };
  }

  const parsed = parseSimpleTomlValue(trimmed);
  if (parsed.ok) {
    if (typeof parsed.value === 'string') stringValues.push(parsed.value);
    return { ok: true, keyPaths, stringValues };
  }
  return { ok: false, keyPaths, stringValues };
}
