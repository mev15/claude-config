/**
 * Shared privacy, redaction, and lightweight TOML lexical helpers used by both
 * `scripts/lint-skills.mjs` and `scripts/sync-config.mjs`.
 */

const TOKEN_NON_SECRET_RE = /(?:^|[_-])(?:tokens|token[_-]?(?:budget|threshold|limit|count|cap|window|usage))(?:$|[_-])/i;
const SENSITIVE_KEY_EXACT = new Set([
  'authorization',
  'bearer',
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'apikey',
  'api_key',
  'api-key',
  'x-api-key',
  'x_api_key',
  'privatekey',
  'private_key',
  'private-key',
  'accesskey',
  'access_key',
  'access-key',
  'authtoken',
  'auth_token',
  'auth-token',
  'accesstoken',
  'access_token',
  'access-token',
  'refreshtoken',
  'refresh_token',
  'refresh-token',
  'bearertoken',
  'bearer_token',
  'bearer-token',
  'clientsecret',
  'client_secret',
  'client-secret',
  'sessionkey',
  'session_key',
  'session-key',
  'credential',
  'credentials',
  'cookie',
  'cookies',
  'http_headers',
  'headers',
]);

const SENSITIVE_KEY_SEGMENT_RE =
  /(?:^|[_-])(?:api[_-]?key|x[_-]?api[_-]?key|auth(?:orization)?|token|secret|password|passwd|pwd|bearer|private[_-]?key|access[_-]?key|credential|cookie|http[_-]?headers)(?:$|[_-])/i;

const CAMEL_SENSITIVE_RE =
  /(?:apiKey|authToken|accessToken|refreshToken|bearerToken|privateKey|accessKey|clientSecret|sessionKey|password|secret|authorization)/i;

/**
 * Return true if a JSON/TOML/env key name is likely to hold credentials or auth headers.
 * Carefully avoids false positives on token-budget / token-threshold metrics.
 */
export function isSensitiveKeyName(key) {
  const raw = String(key || '').trim();
  if (!raw) return false;
  if (TOKEN_NON_SECRET_RE.test(raw)) return false;
  const lower = raw.toLowerCase();
  if (SENSITIVE_KEY_EXACT.has(lower)) return true;
  if (SENSITIVE_KEY_SEGMENT_RE.test(raw)) return true;
  if (CAMEL_SENSITIVE_RE.test(raw)) return true;
  return false;
}

/**
 * Matches hardcoded local user home paths, including inside permission rules
 * like `Read(/home/alice/private/**)` or standalone home directories.
 */
export const HARDCODED_HOME_PATH_RE =
  /(?:^|[\s"'=:,(\[{])(?:\/root(?:\/|$|[\s"'`),\]}])|\/home\/[A-Za-z0-9._-]+(?:\/|$|[\s"'`),\]}])|\/Users\/[A-Za-z0-9._-]+(?:\/|$|[\s"'`),\]}]))/;

const URL_USERINFO_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s"'@:]+(?::[^/\s"'@]+)?)(@)/g;
const INLINE_SECRET_VALUE_RE =
  /(?:\bsk-(?:ant-)?[A-Za-z0-9_-]{10,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+(?!<)[A-Za-z0-9._-]{12,}\b|\b(?:Authorization|X-API-Key)\s*:\s*(?!<)\S+|--(?:api[-_]?key|token|secret|password|auth(?:orization)?)(?:=|\s+)(?!<)\S+|\b(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|PASSWORD|SECRET)=\S+)/i;

/**
 * Redact credential-bearing URLs or inline secret flags inside string values.
 */
export function sanitizeDisplayString(value) {
  if (typeof value !== 'string') return value;
  let out = value.replace(URL_USERINFO_RE, '$1<redacted>$3');
  if (INLINE_SECRET_VALUE_RE.test(out)) {
    return '<redacted>';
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

/**
 * Parse a single TOML bare or quoted key starting at `pos` inside `str`.
 * Returns `{ key, raw, nextPos }` or `null`.
 */
export function readTomlKeyToken(str, startPos) {
  let i = startPos;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
  if (i >= str.length) return null;

  if (str[i] === '"') {
    let j = i + 1;
    let escaped = false;
    let unescaped = '';
    while (j < str.length) {
      const ch = str[j];
      if (escaped) {
        if (ch === 'n') unescaped += '\n';
        else if (ch === 't') unescaped += '\t';
        else if (ch === 'r') unescaped += '\r';
        else unescaped += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        return { key: unescaped, raw: str.slice(i, j + 1), nextPos: j + 1 };
      } else {
        unescaped += ch;
      }
      j++;
    }
    return null;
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
 * Handles brackets and `#` inside quoted key segments.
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
      i++;
      let esc = false;
      while (i < line.length) {
        if (esc) esc = false;
        else if (line[i] === '\\') esc = true;
        else if (line[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    i++;
  }

  return { quote, bracketDepth, braceDepth };
}

/**
 * Extract top-level key names inside a single-line TOML inline table `{ a = 1, "b" = 2 }`.
 */
export function extractTomlInlineTableKeys(rawValue) {
  const keys = [];
  const trimmed = String(rawValue || '').trim();
  if (!trimmed.startsWith('{')) return keys;

  let i = 1;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t' || trimmed[i] === ',')) i++;
    if (i >= trimmed.length || trimmed[i] === '}') break;

    const lhs = readTomlKeyPath(trimmed, i, '=');
    if (!lhs) break;
    keys.push(...lhs.segments);
    i = lhs.nextPos + 1;

    const valStart = i;
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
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
      } else if (ch === '{' || ch === '[') {
        depth++;
      } else if (ch === '}' || ch === ']') {
        if (depth === 0) break;
        depth--;
      } else if (ch === ',' && depth === 0) {
        break;
      }
      i++;
    }
    const valSlice = trimmed.slice(valStart, i).trim();
    if (valSlice.startsWith('{')) {
      keys.push(...extractTomlInlineTableKeys(valSlice));
    }
    if (i < trimmed.length && trimmed[i] === ',') i++;
  }
  return keys;
}
