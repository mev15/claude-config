/**
 * Shared privacy, redaction, and lightweight TOML lexical helpers used by both
 * `scripts/lint-skills.mjs` and `scripts/sync-config.mjs`.
 */
import fs from 'node:fs';

const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * Verify a JS string contains only valid Unicode scalar values (no lone UTF-16 surrogates).
 */
export function assertValidUnicodeScalars(str, label = 'string') {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        i++;
        continue;
      }
      throw new Error(`Invalid Unicode: unpaired high surrogate in ${label}`);
    }
    if (code >= 0xDC00 && code <= 0xDFFF) {
      throw new Error(`Invalid Unicode: unpaired low surrogate in ${label}`);
    }
  }
}

/**
 * Recursively verify all keys and string values in a parsed JSON object have
 * valid Unicode scalar values (no unpaired UTF-16 surrogates).
 */
export function assertValidJsonUnicode(node, label = 'JSON') {
  if (typeof node === 'string') {
    assertValidUnicodeScalars(node, label);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) assertValidJsonUnicode(item, label);
    return;
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      assertValidUnicodeScalars(k, label);
      assertValidJsonUnicode(v, label);
    }
  }
}

function parseDecimalToExact(raw) {
  const s = raw.trim();
  const neg = s.startsWith('-');
  const body = neg || s.startsWith('+') ? s.slice(1) : s;
  const [mantissaRaw, expRaw] = body.split(/[eE]/);
  const exp = expRaw ? parseInt(expRaw, 10) : 0;
  const dotIdx = mantissaRaw.indexOf('.');
  let digitsStr;
  let fracLen;
  if (dotIdx >= 0) {
    digitsStr = mantissaRaw.slice(0, dotIdx) + mantissaRaw.slice(dotIdx + 1);
    fracLen = mantissaRaw.length - dotIdx - 1;
  } else {
    digitsStr = mantissaRaw;
    fracLen = 0;
  }
  const trimmed = digitsStr.replace(/^0+/, '');
  if (!trimmed) {
    return { neg: false, digits: 0n, scale: 0 };
  }
  const stripped = trimmed.replace(/0+$/, '');
  const trailingZeros = trimmed.length - stripped.length;
  return {
    neg,
    digits: BigInt(stripped),
    scale: exp - fracLen + trailingZeros,
  };
}

/**
 * Exact mathematical check for whether a JSON number literal survives
 * `JSON.parse` + `JSON.stringify` without any precision loss, overflow, or underflow.
 * Guarantees idempotency: any accepted value's serialized form is also accepted.
 */
export function isLosslessJsonNumber(rawToken) {
  const num = Number(rawToken);
  if (!Number.isFinite(num)) return false;
  const orig = parseDecimalToExact(rawToken);
  const roundTripped = parseDecimalToExact(JSON.stringify(num));
  return (
    orig.neg === roundTripped.neg
    && orig.digits === roundTripped.digits
    && orig.scale === roundTripped.scale
  );
}

/**
 * Linearly scan syntactically valid JSON text to detect:
 *  - duplicate keys within the same object (after JSON string decoding), reporting
 *    safe offset metadata without echoing raw credential-bearing keys
 *  - numbers that cannot be losslessly represented in IEEE-754 JS numbers.
 */
export function validateJsonIntegrity(rawText, filePath, { rejectDuplicateKeys = true, rejectUnsafeNumbers = false } = {}) {
  const src = String(rawText || '');
  const len = src.length;
  let i = 0;

  const skipWs = () => {
    while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) i++;
  };

  const readJsonString = () => {
    const start = i;
    i++; // opening "
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        return { value: JSON.parse(src.slice(start, i)), start };
      }
      i++;
    }
    throw new Error(`Failed to parse JSON at ${filePath}: invalid JSON syntax`);
  };

  const readJsonValue = () => {
    skipWs();
    if (i >= len) return;
    const ch = src[i];
    if (ch === '"') {
      readJsonString();
      return;
    }
    if (ch === '{') {
      i++;
      const seenKeys = new Set();
      skipWs();
      if (src[i] === '}') {
        i++;
        return;
      }
      while (i < len) {
        skipWs();
        const { value: key, start: keyStart } = readJsonString();
        if (rejectDuplicateKeys) {
          if (seenKeys.has(key)) {
            throw new Error(`Duplicate JSON key at offset ${keyStart} in ${filePath}`);
          }
          seenKeys.add(key);
        }
        skipWs();
        if (src[i] === ':') i++;
        readJsonValue();
        skipWs();
        if (src[i] === ',') {
          i++;
          continue;
        }
        if (src[i] === '}') {
          i++;
          return;
        }
        return;
      }
      return;
    }
    if (ch === '[') {
      i++;
      skipWs();
      if (src[i] === ']') {
        i++;
        return;
      }
      while (i < len) {
        readJsonValue();
        skipWs();
        if (src[i] === ',') {
          i++;
          continue;
        }
        if (src[i] === ']') {
          i++;
          return;
        }
        return;
      }
      return;
    }
    // Literal or number
    const start = i;
    while (i < len && !/[\s,\]}:]/.test(src[i])) i++;
    const tok = src.slice(start, i);
    if (rejectUnsafeNumbers && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(tok)) {
      if (!isLosslessJsonNumber(tok)) {
        throw new Error(`Precision-losing JSON number at offset ${start} in ${filePath} cannot be losslessly preserved`);
      }
    }
  };

  readJsonValue();
}

/**
 * Read a file as strict UTF-8, rejecting invalid byte sequences (e.g. 0xFF)
 * instead of silently replacing them with U+FFFD.
 */
export function readUtf8FileStrict(filePath) {
  const bytes = fs.readFileSync(filePath);
  try {
    return UTF8_STRICT_DECODER.decode(bytes);
  } catch {
    throw new Error(`Invalid UTF-8 encoding in ${filePath}`);
  }
}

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

const HEADER_KV_IN_STR_RE = /(?:^|[\s"';])([A-Za-z][!#$%&'*+\-.^_`|~0-9A-Za-z]*)\s*:\s*([^\s"';]+)/g;
// RFC 7230 token characters for HTTP header field names (forbids spaces/parens like `Bash(gh secret`)
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PURE_WILDCARD_VAL_RE = /^\*+\)?$/;

function isPlaceholderVal(raw) {
  const unquoted = String(raw || '').replace(/^["']|["']$/g, '').trim();
  return !unquoted || unquoted.startsWith('<');
}

/**
 * Split a command string into shell-like tokens while respecting single and
 * double quotes (unquoting outer quotes of each token so `env "AUTH_TOKEN=SYNTH"`
 * yields `AUTH_TOKEN=SYNTH` and `-H "X-Auth: SYNTH"` yields `["-H", "X-Auth: SYNTH"]`).
 */
export function tokenizeShellLike(str) {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) {
        cur += ch;
        escaped = false;
      } else if (ch === '\\') {
        if (str[i + 1] === '\n') {
          i++;
        } else if (str[i + 1] === '\r' && str[i + 2] === '\n') {
          i += 2;
        } else {
          escaped = true;
        }
      } else if (ch === '"') {
        inDouble = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    // POSIX shell line continuation (`\` followed by newline) is elided, never a token.
    if (ch === '\\' && str[i + 1] === '\n') {
      i++;
      continue;
    }
    if (ch === '\\' && str[i + 1] === '\r' && str[i + 2] === '\n') {
      i += 2;
      continue;
    }
    // Preserve `key=$(...)` and `key=`...`` as a single assignment token so outer
    // sensitive flags/env vars stay attached to their command-substitution value.
    if (ch === '$' && str[i + 1] === '(' && cur.endsWith('=')) {
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      let subEscaped = false;
      while (j < str.length && depth > 0) {
        const c = str[j];
        if (subEscaped) {
          subEscaped = false;
        } else if (subSingle) {
          if (c === "'") subSingle = false;
        } else if (subDouble) {
          if (c === '\\') subEscaped = true;
          else if (c === '"') subDouble = false;
        } else if (c === '\\') {
          subEscaped = true;
        } else if (c === "'") {
          subSingle = true;
        } else if (c === '"') {
          subDouble = true;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
        }
        j++;
      }
      cur += str.slice(i, j);
      inToken = true;
      i = j - 1;
      continue;
    }
    if (ch === '`' && cur.endsWith('=')) {
      let j = i + 1;
      while (j < str.length) {
        if (str[j] === '\\' && j + 1 < str.length) {
          j += 2;
          continue;
        }
        if (str[j] === '`') {
          j++;
          break;
        }
        j++;
      }
      cur += str.slice(i, j);
      inToken = true;
      i = j - 1;
      continue;
    }
    if (/\s/.test(ch) || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '`') {
      if (inToken) {
        // Strip leading `$` from `$(...)` command substitution before flushing
        const flushed = ch === '(' && cur.endsWith('$') ? cur.slice(0, -1) : cur;
        if (flushed) tokens.push(flushed);
        cur = '';
        inToken = false;
      }
      continue;
    }
    inToken = true;
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '\\' && i + 1 < str.length) {
      cur += str[++i];
    } else {
      cur += ch;
    }
  }
  if (inToken) tokens.push(cur);
  return { tokens, unterminatedQuote: inSingle || inDouble };
}

/**
 * Return true if a CLI flag token (e.g. `--token`, `--private-key`, `--cookie`,
 * `--registry-auth`, `--header`, `-H`) is used to pass credentials or auth headers.
 */
export function isSensitiveCliFlag(flag) {
  if (typeof flag !== 'string') return false;
  const trimmed = flag.trim();
  if (trimmed === '-H') return true;
  if (!trimmed.startsWith('--')) return false;
  const name = trimmed.slice(2);
  if (!name || name.includes('=')) return false;
  if (name.toLowerCase() === 'header') return true;
  if (isSensitiveKeyName(name)) return true;
  // Cover CLI flags ending in `auth` (e.g. `--auth`, `--registry-auth`, `--custom-auth`, `--server-auth`)
  // without false-matching non-secret config flags like `--auth-mode` or `--auth-provider`.
  const words = splitKeyWords(name);
  return words.length > 0 && words[words.length - 1] === 'auth';
}

function isSensitiveHeaderSpec(headerText) {
  if (typeof headerText !== 'string') return false;
  const idx = headerText.indexOf(':');
  if (idx <= 0) return false;
  const hName = headerText.slice(0, idx).trim();
  // HTTP header names must be RFC 7230 tokens (no spaces/parens like `Bash(gh secret:*)`).
  if (!HTTP_HEADER_NAME_RE.test(hName)) return false;
  const hVal = headerText.slice(idx + 1).trim();
  if (!hVal || PURE_WILDCARD_VAL_RE.test(hVal) || hVal.startsWith('//')) return false;
  return !isPlaceholderVal(hVal) && isSensitiveKeyName(hName);
}

function isSensitiveEnvAssignment(tokenText) {
  if (typeof tokenText !== 'string') return false;
  const m = tokenText.match(/^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]+)$/);
  if (!m) return false;
  return !isPlaceholderVal(m[2]) && isSensitiveKeyName(m[1]);
}

/**
 * Return true if a single CLI argument token carries credentials on its own
 * (e.g. `AUTH_TOKEN=SYNTH`, `--token=SYNTH`, `--registry-auth=SYNTH`, `--header=X-Auth: SYNTH`).
 */
export function isSensitiveSingleArg(arg) {
  if (typeof arg !== 'string' || !arg) return false;
  if (isSensitiveEnvAssignment(arg)) return true;

  const flagEq = arg.match(/^--([A-Za-z][A-Za-z0-9_-]*)=([\s\S]+)$/);
  if (flagEq) {
    const [, flagName, flagVal] = flagEq;
    if (isPlaceholderVal(flagVal)) return false;
    if (flagName.toLowerCase() === 'header') {
      return isSensitiveHeaderSpec(flagVal);
    }
    return isSensitiveCliFlag(`--${flagName}`);
  }

  if (arg.startsWith('-H') && arg.length > 2) {
    return isSensitiveHeaderSpec(arg.slice(2));
  }

  if (isSensitiveHeaderSpec(arg)) return true;
  return false;
}

function isHeaderFlag(flag) {
  return typeof flag === 'string' && (flag === '-H' || flag.toLowerCase() === '--header');
}

function hasDynamicSensitivePattern(value, depth = 0) {
  // 1. Check inline Header: Value pairs directly in text (covers embedded headers inside commands)
  HEADER_KV_IN_STR_RE.lastIndex = 0;
  let m;
  while ((m = HEADER_KV_IN_STR_RE.exec(value)) !== null) {
    if (m[2].startsWith('//') || PURE_WILDCARD_VAL_RE.test(m[2])) continue;
    if (!isPlaceholderVal(m[2]) && isSensitiveKeyName(m[1])) return true;
  }

  // 2. Shell-like tokenization so boolean flags like `--verbose` never swallow a following `--access-token`
  const { tokens } = tokenizeShellLike(value);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (isSensitiveSingleArg(tok)) return true;

    // Recursively inspect nested shell command strings and assignment RHS values
    // (e.g. `sh -c 'helper --token SYNTH'`, `--opt=$(AUTH_TOKEN=SYNTH helper)`).
    if (depth < 3) {
      if (tok !== value && /[\s=:`(]/.test(tok)) {
        if (containsSensitiveValueAtDepth(tok, depth + 1)) return true;
      }
      const assignEq = tok.match(/^[^\s=]+=([\s\S]+)$/);
      if (assignEq) {
        const rhs = assignEq[1];
        if (rhs !== value && /[\s=:`(:-]/.test(rhs)) {
          if (containsSensitiveValueAtDepth(rhs, depth + 1)) return true;
        }
      }
    }

    if (i + 1 < tokens.length && isSensitiveCliFlag(tok)) {
      const next = tokens[i + 1];
      if (isPlaceholderVal(next)) continue;
      if (isHeaderFlag(tok)) {
        if (isSensitiveHeaderSpec(next)) return true;
      } else {
        // Value-taking sensitive flags (e.g. `--token '-SYNTH'`) take the next arg even if it starts with `-`.
        return true;
      }
    }
  }

  return false;
}

function containsSensitiveValueAtDepth(value, depth) {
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
  return hasDynamicSensitivePattern(value, depth);
}

/**
 * Return true if a string value embeds URL credentials, sensitive query params,
 * secret tokens, inline env secret assignments, sensitive headers, nested shell
 * commands carrying secrets, or secret CLI flags.
 */
export function containsSensitiveValue(value) {
  return containsSensitiveValueAtDepth(value, 0);
}

/**
 * Return true if an argument array passes credentials via a single arg
 * (`--header=X-Auth: SYNTH`, `AUTH_TOKEN=SYNTH`) or a flag/value pair
 * (`--private-key`, `SYNTH`, `-H`, `X-Auth: SYNTH`).
 */
export function containsSensitiveArgPair(arr) {
  if (!Array.isArray(arr)) return false;
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (Array.isArray(item) && containsSensitiveArgPair(item)) return true;
    if (typeof item === 'string' && isSensitiveSingleArg(item)) return true;
    if (i + 1 < arr.length && typeof item === 'string' && typeof arr[i + 1] === 'string' && isSensitiveCliFlag(item)) {
      const next = arr[i + 1];
      if (isPlaceholderVal(next)) continue;
      if (isHeaderFlag(item)) {
        if (isSensitiveHeaderSpec(next) || !next.startsWith('-')) return true;
      } else {
        return true;
      }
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
 * Redact object/section/CLI key names in diffs, lint reports, and validation
 * errors whenever the key name itself embeds credentials (e.g. a tokenized URL).
 */
export function sanitizeKeyForDisplay(key) {
  const raw = String(key ?? '');
  return containsSensitiveValue(raw) ? '<redacted-key>' : raw;
}

/**
 * Redact secret values passed in CLI argument arrays (both split flag/value pairs
 * like `["--private-key", "SYNTH"]` and inline forms like `["--header=X-Auth: SYNTH"]`).
 */
export function redactDisplayArray(arr, itemRedactor = (x) => x) {
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const prev = i > 0 ? arr[i - 1] : null;
    const cur = arr[i];
    if (
      typeof prev === 'string'
      && isSensitiveCliFlag(prev)
      && typeof cur === 'string'
      && !isPlaceholderVal(cur)
    ) {
      out.push('<redacted>');
    } else if (typeof cur === 'string' && isSensitiveSingleArg(cur)) {
      out.push('<redacted>');
    } else {
      out.push(itemRedactor(cur));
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
  let quote = null; // '"', "'", '"""', "'''"
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"""') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (raw.slice(i, i + 3) === '"""') {
        let qCount = 0;
        while (raw[i + qCount] === '"') qCount++;
        quote = null;
        i += Math.min(qCount, 5) - 1;
      }
      continue;
    }
    if (quote === "'''") {
      if (raw.slice(i, i + 3) === "'''") {
        let qCount = 0;
        while (raw[i + qCount] === "'") qCount++;
        quote = null;
        i += Math.min(qCount, 5) - 1;
      }
      continue;
    }
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (raw.slice(i, i + 3) === '"""') {
      quote = '"""';
      i += 2;
    } else if (raw.slice(i, i + 3) === "'''") {
      quote = "'''";
      i += 2;
    } else if (ch === '"') {
      quote = '"';
    } else if (ch === "'") {
      quote = "'";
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
        // TOML 1.0: consume 3..5 consecutive closing quotes together so trailing
        // embedded quotes (e.g. `"""Return "done""""`) never reopen a string.
        let qCount = 0;
        while (line[i + qCount] === '"') qCount++;
        quote = null;
        i += Math.min(qCount, 5);
        continue;
      }
      i++;
      continue;
    }

    if (quote === "'''") {
      if (line.slice(i, i + 3) === "'''") {
        let qCount = 0;
        while (line[i + qCount] === "'") qCount++;
        quote = null;
        i += Math.min(qCount, 5);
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
