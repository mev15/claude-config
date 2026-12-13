/**
 * Zero-dependency TOML 1.0.0 validator/parser and base-config helpers.
 * Used to strictly validate existing Codex configs and candidate merged outputs,
 * and to share the exact restricted base-TOML grammar between `lint-skills.mjs`
 * and `sync-config.mjs`.
 */

const SAFE_BASE_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

function isControlDisallowedInCommentOrLiteral(cp) {
  return (cp >= 0x00 && cp <= 0x08) || (cp >= 0x0A && cp <= 0x1F) || cp === 0x7F;
}

function isControlDisallowedInBasicString(cp) {
  return (cp >= 0x00 && cp <= 0x08) || (cp >= 0x0A && cp <= 0x1F) || cp === 0x7F;
}

function isControlDisallowedInMultilineString(cp) {
  return (cp >= 0x00 && cp <= 0x08) || cp === 0x0B || cp === 0x0C || (cp >= 0x0D && cp <= 0x1F) || cp === 0x7F;
}

/**
 * Verify a JS string contains only valid Unicode scalar values (no lone UTF-16 surrogates).
 */
export function assertValidUnicodeScalars(str, label = 'string') {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        i++; // valid surrogate pair
        continue;
      }
      throw new Error(`Invalid Unicode: unpaired high surrogate in ${label}`);
    }
    if (code >= 0xDC00 && code <= 0xDFFF) {
      throw new Error(`Invalid Unicode: unpaired low surrogate in ${label}`);
    }
  }
}

function daysInMonth(year, month) {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] || 0;
}

function isValidDateParts(y, m, d) {
  if (m < 1 || m > 12) return false;
  return d >= 1 && d <= daysInMonth(y, m);
}

function isValidTimeParts(hh, mm, ss) {
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 60;
}

function isValidOffsetParts(oh, om) {
  return oh >= 0 && oh <= 23 && om >= 0 && om <= 59;
}

/**
 * Format a JS string as a TOML 1.0.0 basic string literal, escaping all
 * control characters disallowed unescaped in TOML (including U+007F).
 */
export function formatTomlString(str) {
  assertValidUnicodeScalars(str, 'TOML string');
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = str.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (code === 0x08) out += '\\b';
    else if (code === 0x09) out += '\\t';
    else if (code === 0x0A) out += '\\n';
    else if (code === 0x0C) out += '\\f';
    else if (code === 0x0D) out += '\\r';
    else if ((code >= 0x00 && code <= 0x1F) || code === 0x7F) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else if (code >= 0xD800 && code <= 0xDBFF) {
      out += str.slice(i, i + 2);
      i++;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

/**
 * Serialize a JS string, boolean, finite number, or nested array of them into a
 * valid TOML 1.0.0 literal.
 */
export function formatTomlValue(value) {
  if (typeof value === 'string') return formatTomlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatTomlValue(v)).join(', ')}]`;
  }
  throw new Error(`Unsupported TOML value type: ${typeof value}`);
}

function makeTableNode({ explicit = false, inline = false, dotted = false } = {}) {
  return { kind: 'table', explicit, inline, dotted, props: new Map() };
}

function makeArrayTableNode() {
  return { kind: 'arrayTable', items: [] };
}

function makeValueNode(value) {
  return { kind: 'value', value };
}

/**
 * Strict recursive-descent TOML 1.0.0 validator & parser.
 * Throws a safe, location-only Error (never echoing raw input text) on any
 * syntax error, invalid date/number/control char, duplicate key/table, or
 * table/scalar/array-of-tables scope conflict.
 */
export function parseTomlDocument(input) {
  const rawStr = String(input || '');
  assertValidUnicodeScalars(rawStr, 'TOML document');
  const src = rawStr.replace(/\r\n/g, '\n');
  let pos = 0;
  let line = 1;

  const fail = (reason, errLine = line) => {
    throw new Error(`Invalid TOML at line ${errLine}: ${reason}`);
  };

  const peek = (offset = 0) => src[pos + offset];
  const eof = () => pos >= src.length;
  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (src[pos] === '\n') line++;
      pos++;
    }
  };

  const skipWs = () => {
    while (!eof() && (peek() === ' ' || peek() === '\t')) advance();
  };

  const skipComment = () => {
    if (peek() !== '#') return false;
    advance();
    while (!eof() && peek() !== '\n') {
      const cp = src.charCodeAt(pos);
      if (isControlDisallowedInCommentOrLiteral(cp)) fail('disallowed control character in comment');
      advance();
    }
    return true;
  };

  const skipWsNewlinesAndComments = () => {
    while (!eof()) {
      skipWs();
      if (peek() === '#') {
        skipComment();
      }
      if (peek() === '\n') {
        advance();
        continue;
      }
      break;
    }
  };

  const expectLineEndOrEof = () => {
    skipWs();
    if (peek() === '#') skipComment();
    if (eof()) return;
    if (peek() === '\n') {
      advance();
      return;
    }
    fail('unexpected trailing token on line');
  };

  const parseEscapeSequence = () => {
    const ch = peek();
    if (ch === undefined) fail('unterminated escape sequence');
    if (ch === 'b') { advance(); return '\b'; }
    if (ch === 't') { advance(); return '\t'; }
    if (ch === 'n') { advance(); return '\n'; }
    if (ch === 'f') { advance(); return '\f'; }
    if (ch === 'r') { advance(); return '\r'; }
    if (ch === '"') { advance(); return '"'; }
    if (ch === '\\') { advance(); return '\\'; }
    if (ch === 'u' || ch === 'U') {
      const len = ch === 'u' ? 4 : 8;
      advance();
      const hex = src.slice(pos, pos + len);
      if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) fail('invalid unicode escape');
      const cp = parseInt(hex, 16);
      if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) fail('invalid unicode scalar value');
      advance(len);
      return String.fromCodePoint(cp);
    }
    fail('invalid escape sequence');
  };

  const parseBasicString = () => {
    advance(); // opening "
    let out = '';
    while (!eof()) {
      const ch = peek();
      if (ch === '"') {
        advance();
        return out;
      }
      if (ch === '\n') fail('unterminated basic string');
      if (ch === '\\') {
        advance();
        out += parseEscapeSequence();
        continue;
      }
      const cp = src.charCodeAt(pos);
      if (isControlDisallowedInBasicString(cp)) fail('disallowed control character in string');
      out += ch;
      advance();
    }
    fail('unterminated basic string');
  };

  const parseMultilineBasicString = () => {
    advance(3); // """
    if (peek() === '\n') advance(); // trim immediate newline per TOML spec
    let out = '';
    while (!eof()) {
      if (src.slice(pos, pos + 3) === '"""') {
        // Up to 2 additional quotes immediately before closing """ are allowed content
        let qCount = 0;
        while (src[pos + qCount] === '"') qCount++;
        if (qCount > 5) fail('too many consecutive quotes in multiline basic string');
        if (qCount > 3) {
          out += '"'.repeat(qCount - 3);
        }
        advance(qCount);
        return out;
      }
      const ch = peek();
      if (ch === '\\') {
        advance();
        // Line-ending backslash trims whitespace and newlines
        let look = pos;
        while (look < src.length && (src[look] === ' ' || src[look] === '\t')) look++;
        if (src[look] === '\n') {
          while (!eof() && (peek() === ' ' || peek() === '\t' || peek() === '\n')) advance();
          continue;
        }
        out += parseEscapeSequence();
        continue;
      }
      const cp = src.charCodeAt(pos);
      if (isControlDisallowedInMultilineString(cp)) fail('disallowed control character in multiline string');
      out += ch;
      advance();
    }
    fail('unterminated multiline basic string');
  };

  const parseLiteralString = () => {
    advance(); // '
    let out = '';
    while (!eof()) {
      const ch = peek();
      if (ch === "'") {
        advance();
        return out;
      }
      if (ch === '\n') fail('unterminated literal string');
      const cp = src.charCodeAt(pos);
      if (isControlDisallowedInCommentOrLiteral(cp)) fail('disallowed control character in literal string');
      out += ch;
      advance();
    }
    fail('unterminated literal string');
  };

  const parseMultilineLiteralString = () => {
    advance(3); // '''
    if (peek() === '\n') advance();
    let out = '';
    while (!eof()) {
      if (src.slice(pos, pos + 3) === "'''") {
        let qCount = 0;
        while (src[pos + qCount] === "'") qCount++;
        if (qCount > 5) fail('too many consecutive quotes in multiline literal string');
        if (qCount > 3) out += "'".repeat(qCount - 3);
        advance(qCount);
        return out;
      }
      const cp = src.charCodeAt(pos);
      if (isControlDisallowedInMultilineString(cp)) fail('disallowed control character in multiline literal string');
      out += peek();
      advance();
    }
    fail('unterminated multiline literal string');
  };

  const parseKeySegment = () => {
    skipWs();
    const ch = peek();
    if (ch === '"') {
      if (src.slice(pos, pos + 3) === '"""') fail('multiline string not allowed as key');
      return parseBasicString();
    }
    if (ch === "'") {
      if (src.slice(pos, pos + 3) === "'''") fail('multiline literal string not allowed as key');
      return parseLiteralString();
    }
    const m = src.slice(pos).match(/^[A-Za-z0-9_-]+/);
    if (!m) fail('expected key');
    advance(m[0].length);
    return m[0];
  };

  const parseKeyPath = () => {
    const segments = [parseKeySegment()];
    while (true) {
      skipWs();
      if (peek() !== '.') break;
      advance();
      segments.push(parseKeySegment());
    }
    return segments;
  };

  const parseScalarOrDate = () => {
    // Read until delimiter (, ] } # \n or whitespace — except space inside RFC3339 datetime)
    const rest = src.slice(pos);

    // 1. Date / DateTime / Time (RFC 3339)
    const dtMatch = rest.match(
      /^(\d{4})-(\d{2})-(\d{2})(?:([Tt ])(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))?)?(?=$|[\s,\]}#])/,
    );
    if (dtMatch) {
      const y = Number(dtMatch[1]);
      const mo = Number(dtMatch[2]);
      const d = Number(dtMatch[3]);
      if (!isValidDateParts(y, mo, d)) fail('invalid calendar date');
      if (dtMatch[4]) {
        if (!isValidTimeParts(Number(dtMatch[5]), Number(dtMatch[6]), Number(dtMatch[7]))) {
          fail('invalid time value');
        }
        if (dtMatch[10] && !isValidOffsetParts(Number(dtMatch[11]), Number(dtMatch[12]))) {
          fail('invalid timezone offset');
        }
      }
      advance(dtMatch[0].length);
      return dtMatch[0];
    }

    const timeMatch = rest.match(/^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?=$|[\s,\]}#])/);
    if (timeMatch) {
      if (!isValidTimeParts(Number(timeMatch[1]), Number(timeMatch[2]), Number(timeMatch[3]))) {
        fail('invalid local time');
      }
      advance(timeMatch[0].length);
      return timeMatch[0];
    }

    // 2. Read generic non-delimited token
    const tokMatch = rest.match(/^[^\s,\]}#]+/);
    if (!tokMatch) fail('expected value');
    const tok = tokMatch[0];

    if (tok === 'true') { advance(4); return true; }
    if (tok === 'false') { advance(5); return false; }

    // Non-decimal integers: 0x, 0o, 0b (no leading sign allowed in TOML)
    if (/^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/.test(tok)) {
      advance(tok.length);
      return parseInt(tok.slice(2).replace(/_/g, ''), 16);
    }
    if (/^0o[0-7](?:_?[0-7])*$/.test(tok)) {
      advance(tok.length);
      return parseInt(tok.slice(2).replace(/_/g, ''), 8);
    }
    if (/^0b[01](?:_?[01])*$/.test(tok)) {
      advance(tok.length);
      return parseInt(tok.slice(2).replace(/_/g, ''), 2);
    }

    // Decimal integers (no leading zeros except 0/+0/-0)
    if (/^[+-]?(?:0|[1-9](?:_?[0-9])*)$/.test(tok)) {
      advance(tok.length);
      return Number(tok.replace(/_/g, ''));
    }

    // Special floats
    if (/^[+-]?(?:inf|nan)$/.test(tok)) {
      advance(tok.length);
      return tok;
    }

    // Floats (decimal point and/or exponent)
    if (
      /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/.test(tok)
    ) {
      advance(tok.length);
      return Number(tok.replace(/_/g, ''));
    }

    fail('invalid TOML value literal');
  };

  const parseArray = () => {
    advance(); // [
    const arr = [];
    skipWsNewlinesAndComments();
    if (peek() === ']') {
      advance();
      return arr;
    }
    while (true) {
      skipWsNewlinesAndComments();
      if (peek() === ']') {
        advance();
        return arr;
      }
      arr.push(parseValue());
      skipWsNewlinesAndComments();
      if (peek() === ',') {
        advance();
        skipWsNewlinesAndComments();
        if (peek() === ']') {
          advance();
          return arr;
        }
        continue;
      }
      if (peek() === ']') {
        advance();
        return arr;
      }
      fail('expected comma or closing bracket in array');
    }
  };

  const assignInTable = (tableNode, segments, valNode, errLine = line) => {
    let cur = tableNode;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!cur.props.has(seg)) {
        cur.props.set(seg, makeTableNode({ explicit: false, inline: false, dotted: true }));
      }
      const next = cur.props.get(seg);
      if (next.kind !== 'table') fail('dotted key conflicts with existing non-table value', errLine);
      if (next.inline) fail('cannot extend inline table via dotted key', errLine);
      if (next.explicit) fail('cannot extend explicit table via dotted key', errLine);
      // Mark implicitly-created super-table as dotted-defined so a later `[a.b]` header is rejected
      next.dotted = true;
      cur = next;
    }
    const leaf = segments[segments.length - 1];
    if (cur.props.has(leaf)) fail('duplicate key', errLine);
    cur.props.set(leaf, valNode);
  };

  const parseInlineTable = () => {
    advance(); // {
    const tbl = makeTableNode({ explicit: true, inline: true });
    skipWs();
    if (peek() === '}') {
      advance();
      return tbl;
    }
    while (true) {
      skipWs();
      if (peek() === '\n') fail('newlines are not allowed inside inline table');
      const keyLine = line;
      const keySegs = parseKeyPath();
      skipWs();
      if (peek() !== '=') fail('expected "=" in inline table', keyLine);
      advance();
      skipWs();
      if (peek() === '\n') fail('newlines are not allowed inside inline table');
      const val = parseValue();
      const valNode = val && typeof val === 'object' && val.kind === 'table' ? val : makeValueNode(val);
      assignInTable(tbl, keySegs, valNode, keyLine);
      skipWs();
      if (peek() === ',') {
        advance();
        skipWs();
        if (peek() === '}') fail('trailing comma not allowed in inline table');
        continue;
      }
      if (peek() === '}') {
        advance();
        return tbl;
      }
      fail('expected comma or closing brace in inline table');
    }
  };

  const parseValue = () => {
    skipWs();
    if (eof()) fail('unexpected end of input while reading value');
    if (src.slice(pos, pos + 3) === '"""') return parseMultilineBasicString();
    if (src.slice(pos, pos + 3) === "'''") return parseMultilineLiteralString();
    const ch = peek();
    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    if (ch === '[') return parseArray();
    if (ch === '{') return parseInlineTable();
    return parseScalarOrDate();
  };

  const root = makeTableNode({ explicit: true });
  let currentTable = root;

  const navigateHeader = (segments, isArrayTable, errLine = line) => {
    let cur = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (!cur.props.has(seg)) {
        cur.props.set(seg, makeTableNode({ explicit: false }));
      }
      const next = cur.props.get(seg);
      if (next.kind === 'table') {
        if (next.inline) fail('cannot define subtable under inline table', errLine);
        cur = next;
      } else if (next.kind === 'arrayTable') {
        if (next.items.length === 0) fail('empty array of tables', errLine);
        // TOML 1.0: subtables under an array-of-tables attach to the most recent element
        cur = next.items[next.items.length - 1];
      } else {
        fail('table header conflicts with existing scalar value', errLine);
      }
    }

    const leaf = segments[segments.length - 1];
    if (isArrayTable) {
      if (!cur.props.has(leaf)) {
        cur.props.set(leaf, makeArrayTableNode());
      }
      const node = cur.props.get(leaf);
      if (node.kind !== 'arrayTable') fail('array-of-tables conflicts with existing table or scalar', errLine);
      const elem = makeTableNode({ explicit: true });
      node.items.push(elem);
      return elem;
    }

    if (!cur.props.has(leaf)) {
      const created = makeTableNode({ explicit: true });
      cur.props.set(leaf, created);
      return created;
    }
    const existing = cur.props.get(leaf);
    if (existing.kind !== 'table') fail('table conflicts with existing value or array-of-tables', errLine);
    if (existing.explicit || existing.inline || existing.dotted) {
      fail('duplicate or conflicting table definition', errLine);
    }
    existing.explicit = true;
    return existing;
  };

  while (true) {
    skipWsNewlinesAndComments();
    if (eof()) break;

    if (peek() === '[') {
      const headerLine = line;
      const isArrayTable = peek(1) === '[';
      advance(isArrayTable ? 2 : 1);
      const segs = parseKeyPath();
      skipWs();
      if (isArrayTable) {
        if (peek() !== ']' || peek(1) !== ']') fail('expected "]]" to close array-of-tables header', headerLine);
        advance(2);
      } else {
        if (peek() !== ']') fail('expected "]" to close table header', headerLine);
        advance();
      }
      expectLineEndOrEof();
      currentTable = navigateHeader(segs, isArrayTable, headerLine);
      continue;
    }

    const assignLine = line;
    const keySegs = parseKeyPath();
    skipWs();
    if (peek() !== '=') fail('expected "=" after key', assignLine);
    advance();
    const val = parseValue();
    const valNode = val && typeof val === 'object' && val.kind === 'table' ? val : makeValueNode(val);
    assignInTable(currentTable, keySegs, valNode, assignLine);
    expectLineEndOrEof();
  }

  return root;
}

/**
 * Look up a value node at `segments` (e.g. `['features', 'memories']`) in a
 * parsed TOML document tree returned by `parseTomlDocument`.
 */
export function lookupTomlNode(root, segments) {
  let cur = root;
  for (const seg of segments) {
    if (!cur || cur.kind !== 'table' || !cur.props.has(seg)) return null;
    cur = cur.props.get(seg);
  }
  return cur;
}

/**
 * Shared strict parser for public base TOML files (e.g. `config/codex/base.toml`).
 * Used by BOTH `lint-skills.mjs` and `sync-config.mjs` so their accepted syntax
 * range is identical:
 *  - Only simple bare section segments (`[A-Za-z0-9_-]+`, rejecting literal dots
 *    inside quoted segments like `["projects.demo"]`)
 *  - No array-of-tables, no multiline values, no duplicate tables/keys, no empty files
 *  - Validated against full TOML 1.0.0 grammar via `parseTomlDocument`
 */
export function parseBaseTomlStrict(text, { parseHeaderLine, parseAssignmentLine, advanceMultiline, parseSimpleValue }) {
  // First verify full TOML 1.0.0 validity (catches bad dates, bad arrays, duplicate keys/tables, etc.)
  parseTomlDocument(text);

  const sections = new Map();
  const seenTables = new Set();
  let current = '';
  let totalKeys = 0;
  const ensure = (sec) => {
    if (!sections.has(sec)) sections.set(sec, new Map());
    return sections.get(sec);
  };

  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const header = parseHeaderLine(line);
    if (header) {
      if (header.isArrayTable) {
        throw new Error(`Unsupported array-of-tables in base TOML at line ${i + 1}`);
      }
      if (header.segments.some((seg) => !SAFE_BASE_SEGMENT_RE.test(seg))) {
        throw new Error(`Unsupported TOML section segment at line ${i + 1}`);
      }
      const sec = header.segments.join('.');
      if (seenTables.has(sec)) {
        throw new Error(`Duplicate section '[${sec}]' in base TOML at line ${i + 1}`);
      }
      seenTables.add(sec);
      current = sec;
      ensure(current);
      continue;
    }

    const assign = parseAssignmentLine(line);
    if (!assign || assign.segments.length !== 1 || !SAFE_BASE_SEGMENT_RE.test(assign.segments[0])) {
      throw new Error(`Unsupported syntax in base TOML at line ${i + 1}`);
    }
    const rawVal = assign.value;
    if (!rawVal || rawVal.startsWith('"""') || rawVal.startsWith("'''")) {
      throw new Error(`Multiline or empty TOML value not supported in base TOML at line ${i + 1}`);
    }
    const ml = advanceMultiline(assign.rawAfterEq, { quote: null, bracketDepth: 0, braceDepth: 0 });
    if (ml.quote !== null || ml.bracketDepth !== 0 || ml.braceDepth !== 0) {
      throw new Error(`Multiline or malformed TOML value not supported in base TOML at line ${i + 1}`);
    }
    if (!parseSimpleValue(rawVal).ok) {
      throw new Error(`Unsupported complex or non-literal TOML value in base TOML at line ${i + 1}`);
    }
    const secMap = ensure(current);
    const key = assign.segments[0];
    if (secMap.has(key)) {
      throw new Error(`Duplicate key '${current ? `[${current}].${key}` : key}' in base TOML at line ${i + 1}`);
    }
    secMap.set(key, rawVal);
    totalKeys++;
  }

  if (totalKeys === 0) {
    throw new Error('Base TOML config is empty');
  }
  return sections;
}
