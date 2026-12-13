#!/usr/bin/env node
/**
 * Idempotent multi-host configuration synchronizer for Claude Code, Codex,
 * Antigravity (agy), and OpenViking plugin tuning.
 *
 * Design goals:
 *  - Zero external dependencies (Node.js >= 20 ESM).
 *  - Safe by default: dry-run unless `--apply` is passed.
 *  - Two-phase execution: validates all inputs, base files, overlays, and
 *    target syntax/conflicts before writing a single byte to disk.
 *  - Lossless merge: preserves target-machine secrets, OAuth state, workspace
 *    trust lists, MCP credentials, Codex `[projects.*]` / `[hooks.state.*]`,
 *    and custom overrides.
 *  - Never prints secrets in dry-run diffs or parse error messages.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  advanceTomlMultilineState,
  assertValidJsonUnicode,
  containsSensitiveArgPair,
  containsSensitiveValue,
  isSensitiveKeyName,
  parseSimpleTomlValue,
  parseTomlAssignmentLine,
  parseTomlHeaderLine,
  readUtf8FileStrict,
  redactDisplayArray,
  safeJsonErrorSummary,
  sanitizeDisplayString,
  sanitizeKeyForDisplay,
  validateJsonIntegrity,
} from './privacy.mjs';
import {
  formatTomlValue,
  lookupTomlNode,
  parseBaseTomlStrict,
  parseTomlDocument,
} from './toml.mjs';

export { formatTomlValue };

export const ALL_TARGETS = ['claude', 'codex', 'agy', 'openviking'];

const SAFE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_TOML_SECTION_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const ALLOWED_LOCAL_TOP_KEYS = new Set(['claude', 'codex', 'agy', 'openviking']);
const ALLOWED_LOCAL_AGY_KEYS = new Set(['settings', 'config']);
const POSITIONAL_ARRAY_KEYS = new Set(['args', 'argv', 'commandargs']);
const SET_ARRAY_KEYS = new Set([
  'allow',
  'deny',
  'ask',
  'trustedworkspaces',
  'usageindicators',
  'recallqueryfilters',
  'capturefilters',
  'recallexcludeuris',
  'nativeagents',
]);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function isSetArrayKey(key) {
  return Boolean(key) && SET_ARRAY_KEYS.has(String(key).toLowerCase());
}

function isPositionalArgArray(key, arr) {
  if (!Array.isArray(arr)) return false;
  if (isSetArrayKey(key)) return false;
  if (key && POSITIONAL_ARRAY_KEYS.has(String(key).toLowerCase())) return true;
  if (containsSensitiveArgPair(arr)) return true;
  // Arrays carrying repeated CLI flags (e.g. `["--header", "A", "--header", "B"]`) are positional.
  const seenFlags = new Set();
  for (const item of arr) {
    if (typeof item === 'string' && /^--?[A-Za-z0-9][A-Za-z0-9_-]*$/.test(item)) {
      if (seenFlags.has(item)) return true;
      seenFlags.add(item);
    }
  }
  return false;
}

/**
 * Deep-merge `patch` into `target` without mutating either input:
 *  - Plain objects merge recursively (target keys absent from patch are kept).
 *  - Set-like arrays preserve existing `target` elements in order and append
 *    newly added `patch` items deduplicated by JSON signature.
 *  - Positional CLI argument arrays (e.g. `args`, arrays with repeated flags or
 *    `--token <val>` pairs) replace cleanly in full to preserve flag/value pairing.
 *  - Primitives overwrite target values.
 */
export function mergeJson(target, patch) {
  if (Array.isArray(patch)) {
    if (isPositionalArgArray(null, patch) || isPositionalArgArray(null, target)) {
      return structuredClone(patch);
    }
    const base = Array.isArray(target) ? target.map((item) => structuredClone(item)) : [];
    const seen = new Set(base.map((item) => JSON.stringify(item)));
    for (const item of patch) {
      const sig = JSON.stringify(item);
      if (!seen.has(sig)) {
        seen.add(sig);
        base.push(structuredClone(item));
      }
    }
    return base;
  }
  if (isPlainObject(patch)) {
    const out = isPlainObject(target) ? structuredClone(target) : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (Array.isArray(value) && isSetArrayKey(key)) {
        const base = Array.isArray(out[key]) ? out[key].map((item) => structuredClone(item)) : [];
        const seen = new Set(base.map((item) => JSON.stringify(item)));
        for (const item of value) {
          const sig = JSON.stringify(item);
          if (!seen.has(sig)) {
            seen.add(sig);
            base.push(structuredClone(item));
          }
        }
        out[key] = base;
      } else if (Array.isArray(value) && (isPositionalArgArray(key, value) || isPositionalArgArray(key, out[key]))) {
        out[key] = structuredClone(value);
      } else if (Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = mergeJson(out[key], value);
      } else if (Array.isArray(value)) {
        out[key] = mergeJson([], value);
      } else if (isPlainObject(value)) {
        out[key] = mergeJson({}, value);
      } else {
        out[key] = structuredClone(value);
      }
    }
    return out;
  }
  return structuredClone(patch);
}

/**
 * Redact values under credential-like keys and credential-bearing strings before
 * displaying previews or diffs.
 */
export function redactJson(value) {
  if (Array.isArray(value)) return redactDisplayArray(value, redactJson);
  if (isPlainObject(value)) {
    const out = {};
    const entries = Object.entries(value);
    const totalRedactedKeys = entries.reduce((n, [k]) => n + (sanitizeKeyForDisplay(k) !== k ? 1 : 0), 0);
    let redactedIdx = 0;
    for (const [k, v] of entries) {
      const safeK = sanitizeKeyForDisplay(k);
      let outKey = safeK;
      if (safeK !== k) {
        redactedIdx++;
        if (
          totalRedactedKeys > 1
          || Object.prototype.hasOwnProperty.call(out, outKey)
          || Object.prototype.hasOwnProperty.call(value, outKey)
        ) {
          outKey = `<redacted-key#${redactedIdx}>`;
          while (
            Object.prototype.hasOwnProperty.call(out, outKey)
            || Object.prototype.hasOwnProperty.call(value, outKey)
          ) {
            redactedIdx++;
            outKey = `<redacted-key#${redactedIdx}>`;
          }
        }
      }
      out[outKey] = isSensitiveKeyName(k) || safeK !== k ? '<redacted>' : redactJson(v);
    }
    return out;
  }
  if (typeof value === 'string') return sanitizeDisplayString(value);
  return value;
}

function sanitizeTomlSegmentsForDisplay(segments) {
  const safe = segments.map((seg) => sanitizeKeyForDisplay(seg)).join('.');
  return containsSensitiveValue(safe) ? '<redacted-key>' : safe;
}

function formatTomlScopeForDisplay(secSegments, key) {
  const safeKey = sanitizeKeyForDisplay(key);
  return secSegments.length > 0 ? `[${sanitizeTomlSegmentsForDisplay(secSegments)}].${safeKey}` : safeKey;
}

function redactTomlDisplayValue(val) {
  if (typeof val === 'string') return sanitizeDisplayString(val);
  if (Array.isArray(val)) return redactDisplayArray(val, redactTomlDisplayValue);
  return val;
}

function formatTomlForDisplay(sectionSegments, key, rawValue) {
  if (
    sectionSegments.some((seg) => isSensitiveKeyName(seg) || sanitizeKeyForDisplay(seg) !== seg)
    || isSensitiveKeyName(key)
    || sanitizeKeyForDisplay(key) !== key
  ) {
    return '<redacted>';
  }
  const trimmed = String(rawValue || '').trim();
  if (trimmed.startsWith('{')) return '<redacted-inline-table>';
  const parsed = parseSimpleTomlValue(trimmed);
  if (!parsed.ok) return '<redacted>';
  if (typeof parsed.value === 'string') {
    const safe = sanitizeDisplayString(parsed.value);
    return safe === parsed.value ? trimmed : formatTomlValue(safe);
  }
  if (Array.isArray(parsed.value)) {
    return formatTomlValue(redactTomlDisplayValue(parsed.value));
  }
  return trimmed;
}

function sectionKey(segments) {
  return segments.join('.');
}

function segmentsEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function segmentsStartWith(longer, prefix) {
  return prefix.length <= longer.length && prefix.every((v, i) => longer[i] === v);
}

/**
 * Parse a flat base TOML file (root key=value and simple [section] tables)
 * into Map<sectionName, Map<key, rawValue>> using the shared strict base parser.
 */
export function parseBaseToml(text) {
  return parseBaseTomlStrict(text, {
    parseHeaderLine: parseTomlHeaderLine,
    parseAssignmentLine: parseTomlAssignmentLine,
    advanceMultiline: advanceTomlMultilineState,
    parseSimpleValue: parseSimpleTomlValue,
  });
}

/**
 * Convert a local Codex JSON overlay ({ root?: {...}, [section]: {...} }) into
 * the same Map<section, Map<key, rawValue>> structure used by parseBaseToml.
 */
export function codexOverlayToSections(overlay) {
  const sections = new Map();
  if (overlay === undefined) return sections;
  if (!isPlainObject(overlay)) {
    throw new Error('Invalid codex local overlay: expected JSON object');
  }
  for (const [secKey, entries] of Object.entries(overlay)) {
    const safeSecKey = sanitizeKeyForDisplay(secKey);
    if (!isPlainObject(entries)) {
      throw new Error(`Invalid codex local overlay section '${safeSecKey}': expected object`);
    }
    const secName = secKey === 'root' || secKey === '' ? '' : secKey.trim().replace(/\s*\.\s*/g, '.');
    if (secName && !SAFE_TOML_SECTION_RE.test(secName)) {
      throw new Error(`Invalid codex local overlay section name '${safeSecKey}'`);
    }
    const map = new Map();
    for (const [k, v] of Object.entries(entries)) {
      if (!SAFE_TOML_KEY_RE.test(k)) {
        throw new Error(`Invalid codex local overlay key '${sanitizeKeyForDisplay(k)}'`);
      }
      map.set(k, formatTomlValue(v));
    }
    if (map.size > 0) sections.set(secName, map);
  }
  return sections;
}

function combineTomlSections(baseSections, overlaySections) {
  const combined = new Map();
  for (const [sec, kv] of baseSections.entries()) {
    combined.set(sec, new Map(kv));
  }
  for (const [sec, kv] of overlaySections.entries()) {
    if (!combined.has(sec)) combined.set(sec, new Map());
    const target = combined.get(sec);
    for (const [k, v] of kv.entries()) target.set(k, v);
  }
  return combined;
}

function splitTomlBlocks(existingText, { strict = true } = {}) {
  if (!existingText) {
    return [{ section: '', segments: [], isArrayTable: false, headerLine: null, entries: [] }];
  }
  // Full TOML 1.0.0 structural & lexical validation before splitting blocks
  if (strict) {
    parseTomlDocument(existingText);
  }
  const rawLines = existingText.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const blocks = [{ section: '', segments: [], isArrayTable: false, headerLine: null, entries: [] }];
  let ml = { quote: null, bracketDepth: 0, braceDepth: 0 };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const inMultiline = ml.quote !== null || ml.bracketDepth > 0 || ml.braceDepth > 0;
    if (inMultiline) {
      blocks[blocks.length - 1].entries.push({ line, continuation: true, assign: null, multilineStart: false });
      ml = advanceTomlMultilineState(line, ml);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      blocks[blocks.length - 1].entries.push({ line, continuation: false, assign: null, multilineStart: false });
      continue;
    }

    const header = parseTomlHeaderLine(line);
    if (header) {
      blocks.push({
        section: header.isArrayTable ? null : sectionKey(header.segments),
        segments: header.segments,
        isArrayTable: header.isArrayTable,
        headerLine: line,
        entries: [],
      });
      continue;
    }

    const assign = parseTomlAssignmentLine(line);
    if (assign) {
      const nextMl = advanceTomlMultilineState(assign.rawAfterEq, ml);
      const multilineStart = nextMl.quote !== null || nextMl.bracketDepth > 0 || nextMl.braceDepth > 0;
      blocks[blocks.length - 1].entries.push({ line, continuation: false, assign, multilineStart });
      ml = nextMl;
      continue;
    }

    blocks[blocks.length - 1].entries.push({ line, continuation: false, assign: null, multilineStart: false });
  }

  return blocks;
}

function assertNoTomlScopeConflicts(blocks, patchSections) {
  // 0. Check internal conflicts within combined base + overlay patchSections
  //    (e.g. scalar `approval_policy` vs section `[approval_policy.granular]`).
  const patchTablePaths = [];
  const patchKeyPaths = [];
  for (const [secName, kv] of patchSections.entries()) {
    if (kv.size === 0) continue;
    const secSegments = secName ? secName.split('.') : [];
    if (secSegments.length > 0) patchTablePaths.push(secSegments);
    for (const key of kv.keys()) {
      patchKeyPaths.push([...secSegments, key]);
    }
  }
  for (const kp of patchKeyPaths) {
    for (const tp of patchTablePaths) {
      if (segmentsStartWith(tp, kp)) {
        throw new Error(
          `TOML conflict: target scalar key '${sanitizeTomlSegmentsForDisplay(kp)}' conflicts with target section '[${sanitizeTomlSegmentsForDisplay(tp)}]'`,
        );
      }
    }
  }

  for (const [secName, kv] of patchSections.entries()) {
    if (kv.size === 0) continue;
    const secSegments = secName ? secName.split('.') : [];
    const safeSecLabel = sanitizeTomlSegmentsForDisplay(secSegments);

    // 1. If targeting a named section [a.b]:
    //    - reject any existing array-of-tables [[a.b]] or overlapping array table
    //    - reject dotted keys or inline tables in a parent table that define `a.b`
    if (secSegments.length > 0) {
      for (const b of blocks) {
        if (b.isArrayTable && b.segments.length > 0) {
          if (segmentsStartWith(b.segments, secSegments) || segmentsStartWith(secSegments, b.segments)) {
            throw new Error(
              `TOML conflict: existing array-of-tables '[[${sanitizeTomlSegmentsForDisplay(b.segments)}]]' conflicts with section '[${safeSecLabel}]'`,
            );
          }
          continue;
        }
        if (!segmentsStartWith(secSegments, b.segments) || b.segments.length >= secSegments.length) continue;
        const relSec = secSegments.slice(b.segments.length);
        for (const ent of b.entries) {
          if (!ent.assign) continue;
          const ks = ent.assign.segments;
          if (segmentsStartWith(ks, relSec) || segmentsStartWith(relSec, ks)) {
            throw new Error(
              `TOML conflict: existing assignment for '${sanitizeTomlSegmentsForDisplay([...b.segments, ...ks])}' conflicts with section '[${safeSecLabel}]'`,
            );
          }
        }
      }
    }

    // 2. For each key we want to write at [...secSegments, key], reject:
    //    - an existing table or array-of-tables at or under fullPath
    //    - an existing dotted key `key.sub = ...` in the same table
    for (const key of kv.keys()) {
      const fullPath = [...secSegments, key];
      const safeFullPath = sanitizeTomlSegmentsForDisplay(fullPath);
      for (const b of blocks) {
        if (b.segments.length > 0 && segmentsStartWith(b.segments, fullPath)) {
          const safeTable = sanitizeTomlSegmentsForDisplay(b.segments);
          const kind = b.isArrayTable ? `[[${safeTable}]]` : `[${safeTable}]`;
          throw new Error(
            `TOML conflict: existing table '${kind}' conflicts with scalar key '${safeFullPath}'`,
          );
        }
        if (!b.isArrayTable && segmentsEqual(b.segments, secSegments)) {
          for (const ent of b.entries) {
            if (!ent.assign) continue;
            const ks = ent.assign.segments;
            if (ks.length > 1 && ks[0] === key) {
              throw new Error(
                `TOML conflict: existing dotted key '${sanitizeTomlSegmentsForDisplay([...secSegments, ...ks])}' conflicts with '${safeFullPath}'`,
              );
            }
          }
        }
      }
    }
  }
}

/**
 * Losslessly merge `baseText` (plus optional `overlaySections`) into `existingText`:
 *  - Root keys stay before the first [table].
 *  - Existing keys (including quoted equivalents like `"approval_policy"`) are
 *    updated in place only when their value differs, preserving trailing comments.
 *  - Rejects conflicting TOML scopes (subtables, dotted keys, inline tables,
 *    multiline values) rather than emitting corrupt TOML.
 *  - Unmentioned keys, comments, `[projects.*]`, `[hooks.state.*]`,
 *    `[mcp_servers.*]`, and `[[array]]` remain untouched.
 */
export function mergeCodexToml(existingText, baseText, overlaySections = new Map()) {
  const patchSections = combineTomlSections(parseBaseToml(baseText), overlaySections);
  const blocks = splitTomlBlocks(existingText);
  assertNoTomlScopeConflicts(blocks, patchSections);

  const changes = [];
  let rootChanged = false;

  for (const [section, entries] of patchSections.entries()) {
    if (entries.size === 0) continue;
    const secSegments = section ? section.split('.') : [];
    const matchingBlocks = blocks.filter((b) => !b.isArrayTable && segmentsEqual(b.segments, secSegments));

    if (matchingBlocks.length > 1) {
      throw new Error(`TOML conflict: duplicate section '[${sanitizeTomlSegmentsForDisplay(secSegments)}]' found in existing config`);
    }

    let block = matchingBlocks[0];
    if (!block) {
      block = {
        section,
        segments: secSegments,
        isArrayTable: false,
        headerLine: `[${section}]`,
        entries: [],
      };
      const prev = blocks[blocks.length - 1];
      if (prev && (prev.headerLine !== null || prev.entries.length > 0)) {
        if (prev.entries.length === 0 || prev.entries[prev.entries.length - 1].line.trim() !== '') {
          prev.entries.push({ line: '', continuation: false, assign: null, multilineStart: false });
        }
      }
      blocks.push(block);
    }

    for (const [key, desiredVal] of entries.entries()) {
      const idx = block.entries.findIndex(
        (ent) => ent.assign && ent.assign.segments.length === 1 && ent.assign.segments[0] === key,
      );

      const scopeLabel = formatTomlScopeForDisplay(secSegments, key);
      const safeDesired = formatTomlForDisplay(secSegments, key, desiredVal);

      if (idx >= 0) {
        const ent = block.entries[idx];
        const isMultilineOrComplex =
          ent.multilineStart
          || ent.assign.value.startsWith('"""')
          || ent.assign.value.startsWith("'''");

        if (isMultilineOrComplex) {
          throw new Error(
            `TOML conflict: existing multiline value for '${scopeLabel}' cannot be safely updated in place`,
          );
        }
        if (ent.assign.value.startsWith('{') && !desiredVal.startsWith('{')) {
          throw new Error(
            `TOML conflict: existing inline table for '${scopeLabel}' conflicts with scalar update`,
          );
        }

        if (ent.assign.value !== desiredVal) {
          const safeCurrent = formatTomlForDisplay(secSegments, key, ent.assign.value);
          ent.line = `${ent.assign.indent}${ent.assign.rawKey} = ${desiredVal}${ent.assign.trailing}`;
          ent.assign = { ...ent.assign, value: desiredVal };
          changes.push(`~ ${scopeLabel}: ${safeCurrent} -> ${safeDesired}`);
          if (!section) rootChanged = true;
        }
      } else {
        let insertAt = block.entries.length;
        while (insertAt > 0 && block.entries[insertAt - 1].line.trim() === '') {
          insertAt--;
        }
        block.entries.splice(insertAt, 0, {
          line: `${key} = ${desiredVal}`,
          continuation: false,
          assign: { indent: '', segments: [key], rawKey: key, value: desiredVal, trailing: '' },
          multilineStart: false,
        });
        changes.push(`+ ${scopeLabel} = ${safeDesired}`);
        if (!section) rootChanged = true;
      }
    }
  }

  if (changes.length === 0) {
    return { content: existingText, changed: false, changes: [] };
  }

  if (
    rootChanged
    && blocks.length > 1
    && blocks[0].entries.length > 0
    && blocks[0].entries[blocks[0].entries.length - 1].line.trim() !== ''
  ) {
    blocks[0].entries.push({ line: '', continuation: false, assign: null, multilineStart: false });
  }

  const outLines = [];
  for (const b of blocks) {
    if (b.headerLine !== null) outLines.push(b.headerLine);
    for (const ent of b.entries) outLines.push(ent.line);
  }
  const content = outLines.length > 0 ? `${outLines.join('\n')}\n` : '';
  // Full TOML 1.0.0 validation AND scope-placement verification on candidate output
  if (content) {
    const parsedOut = parseTomlDocument(content);
    for (const [section, entries] of patchSections.entries()) {
      const secSegments = section ? section.split('.') : [];
      for (const key of entries.keys()) {
        const node = lookupTomlNode(parsedOut, [...secSegments, key]);
        if (!node || node.kind !== 'value') {
          const scopeLabel = formatTomlScopeForDisplay(secSegments, key);
          throw new Error(`TOML merge verification failed: expected '${scopeLabel}' in target scope`);
        }
      }
    }
  }
  return { content, changed: content !== existingText, changes };
}

function summarizeJsonDiff(before, after, prefix = '') {
  const changes = [];
  const beforeObj = isPlainObject(before) ? before : {};
  const afterObj = isPlainObject(after) ? after : {};
  const keys = [...new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])];

  for (const k of keys) {
    const safeK = sanitizeKeyForDisplay(k);
    const label = prefix ? `${prefix}.${safeK}` : safeK;
    const hasBefore = Object.prototype.hasOwnProperty.call(beforeObj, k);
    const hasAfter = Object.prototype.hasOwnProperty.call(afterObj, k);
    const bv = beforeObj[k];
    const av = afterObj[k];

    if (isSensitiveKeyName(k) || safeK !== k) {
      if (JSON.stringify(bv) !== JSON.stringify(av)) {
        changes.push(`~ ${label}: <redacted>`);
      }
      continue;
    }

    if (!hasBefore && hasAfter) {
      changes.push(`+ ${label} = ${JSON.stringify(redactJson(av))}`);
    } else if (hasBefore && !hasAfter) {
      changes.push(`- ${label}`);
    } else if (isPlainObject(bv) && isPlainObject(av)) {
      changes.push(...summarizeJsonDiff(bv, av, label));
    } else if (Array.isArray(bv) && Array.isArray(av)) {
      if (JSON.stringify(bv) === JSON.stringify(av)) continue;
      if (
        containsSensitiveArgPair(bv)
        || containsSensitiveArgPair(av)
        || bv.some((x) => containsSensitiveValue(x))
        || av.some((x) => containsSensitiveValue(x))
      ) {
        changes.push(`~ ${label}: <redacted>`);
      } else if (isPositionalArgArray(k, bv) || isPositionalArgArray(k, av)) {
        changes.push(`~ ${label} = ${JSON.stringify(redactJson(av))}`);
      } else {
        const safeBefore = redactJson(bv);
        const safeAfter = redactJson(av);
        const beforeSigs = new Set(safeBefore.map((x) => JSON.stringify(x)));
        const added = safeAfter.filter((x) => !beforeSigs.has(JSON.stringify(x)));
        if (added.length > 0 && added.length === safeAfter.length - safeBefore.length) {
          changes.push(`+ ${label} (+${added.length}): ${JSON.stringify(added)}`);
        } else {
          changes.push(`~ ${label} = ${JSON.stringify(safeAfter)}`);
        }
      }
    } else if (JSON.stringify(bv) !== JSON.stringify(av)) {
      changes.push(`~ ${label}: ${JSON.stringify(redactJson(bv))} -> ${JSON.stringify(redactJson(av))}`);
    }
  }
  return changes;
}

function assertNotSymlink(filePath) {
  let lstat;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (lstat.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink at ${filePath}; manage symlink targets directly`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Refusing to overwrite non-regular file at ${filePath}`);
  }
  return lstat;
}

function readJsonFileStrict(filePath, { allowEmpty = true } = {}) {
  const lstat = assertNotSymlink(filePath);
  if (!lstat) return { exists: false, data: {}, raw: '', mode: null };
  const raw = readUtf8FileStrict(filePath);
  if (!raw.trim()) {
    if (!allowEmpty) {
      throw new Error(`Target file at ${filePath} is empty; configure it before syncing`);
    }
    return { exists: true, data: {}, raw, mode: lstat.mode & 0o7777 };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error('root value must be a JSON object');
    }
    validateJsonIntegrity(raw, filePath, { rejectDuplicateKeys: true, rejectUnsafeNumbers: true });
    assertValidJsonUnicode(parsed, filePath);
    return { exists: true, data: parsed, raw, mode: lstat.mode & 0o7777 };
  } catch (err) {
    if (err.message === 'root value must be a JSON object') {
      throw new Error(`Failed to parse JSON at ${filePath}: root value must be a JSON object`);
    }
    if (
      err.message.startsWith('Invalid Unicode:')
      || err.message.startsWith('Duplicate JSON key')
      || err.message.startsWith('Precision-losing JSON number')
    ) {
      throw err;
    }
    throw new Error(`Failed to parse JSON at ${filePath}: ${safeJsonErrorSummary(err)}`);
  }
}

function readRequiredBaseJson(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Required base config not found: ${filePath}`);
  }
  return readJsonFileStrict(filePath, { allowEmpty: false }).data;
}

function readRequiredBaseToml(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Required base config not found: ${filePath}`);
  }
  return readUtf8FileStrict(filePath);
}

function assertPlainObjectProp(parent, prop, fullPath) {
  if (parent[prop] !== undefined && !isPlainObject(parent[prop])) {
    throw new Error(`Invalid local overlay: '${fullPath}' must be a JSON object`);
  }
}

function assertStringArrayProp(parent, prop, fullPath) {
  if (parent[prop] !== undefined && !isStringArray(parent[prop])) {
    throw new Error(`Invalid local overlay: '${fullPath}' must be an array of strings`);
  }
}

/**
 * Validate the `--local` overlay JSON structure up front so a mistyped section
 * or nested node (e.g. `"claude": []`, `"claude": { "env": [] }`, or
 * `"permissions": null`) can never corrupt or clear target config objects.
 */
export function validateLocalOverlay(overlay) {
  if (!isPlainObject(overlay)) {
    throw new Error('Invalid local overlay: root value must be a JSON object');
  }
  for (const key of Object.keys(overlay)) {
    if (!ALLOWED_LOCAL_TOP_KEYS.has(key)) {
      throw new Error(
        `Unknown key '${sanitizeKeyForDisplay(key)}' in local overlay; allowed: ${[...ALLOWED_LOCAL_TOP_KEYS].join(', ')}`,
      );
    }
  }
  if (overlay.claude !== undefined) {
    assertPlainObjectProp(overlay, 'claude', 'claude');
    for (const k of ['env', 'permissions', 'hooks', 'enabledPlugins', 'modelSettings', 'statusLine', 'extraKnownMarketplaces']) {
      assertPlainObjectProp(overlay.claude, k, `claude.${k}`);
    }
    if (overlay.claude.permissions) {
      for (const p of ['allow', 'deny', 'ask']) {
        assertStringArrayProp(overlay.claude.permissions, p, `claude.permissions.${p}`);
      }
    }
  }
  if (overlay.codex !== undefined) {
    // Also validates nested section shapes & values early
    codexOverlayToSections(overlay.codex);
  }
  if (overlay.agy !== undefined) {
    assertPlainObjectProp(overlay, 'agy', 'agy');
    for (const k of Object.keys(overlay.agy)) {
      if (!ALLOWED_LOCAL_AGY_KEYS.has(k)) {
        throw new Error(`Unknown key 'agy.${sanitizeKeyForDisplay(k)}' in local overlay; allowed: settings, config`);
      }
      assertPlainObjectProp(overlay.agy, k, `agy.${k}`);
    }
    if (overlay.agy.settings) {
      for (const k of ['permissions', 'statusLine']) {
        assertPlainObjectProp(overlay.agy.settings, k, `agy.settings.${k}`);
      }
      if (overlay.agy.settings.permissions) {
        for (const p of ['allow', 'deny']) {
          assertStringArrayProp(overlay.agy.settings.permissions, p, `agy.settings.permissions.${p}`);
        }
      }
      for (const k of ['trustedWorkspaces', 'usageIndicators']) {
        assertStringArrayProp(overlay.agy.settings, k, `agy.settings.${k}`);
      }
    }
    if (overlay.agy.config) {
      assertPlainObjectProp(overlay.agy.config, 'plugins', 'agy.config.plugins');
    }
  }
  if (overlay.openviking !== undefined) {
    assertPlainObjectProp(overlay, 'openviking', 'openviking');
    if (isPlainObject(overlay.openviking.plugin)) {
      throw new Error(
        "Invalid local overlay: 'openviking' maps directly to the 'plugin' section; do not wrap it in an extra 'plugin' key",
      );
    }
    for (const h of ['claude_code', 'claude-code', 'codex', 'antigravity']) {
      assertPlainObjectProp(overlay.openviking, h, `openviking.${h}`);
    }
    for (const k of ['recallQueryFilters', 'captureFilters', 'recallExcludeUris', 'nativeAgents']) {
      if (overlay.openviking[k] !== undefined && !Array.isArray(overlay.openviking[k])) {
        throw new Error(`Invalid local overlay: 'openviking.${k}' must be an array`);
      }
    }
  }
}

function createSecureBackup(filePath, backupMode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const rawBytes = fs.readFileSync(filePath);
  const stamp = Date.now();

  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = attempt === 0 ? `${stamp}` : `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
    const bakPath = path.join(dir, `${base}.bak-${suffix}`);
    let fd = null;
    try {
      fd = fs.openSync(
        bakPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        backupMode,
      );
      fs.writeFileSync(fd, rawBytes);
      fs.closeSync(fd);
      fd = null;
      fs.chmodSync(bakPath, backupMode);
      return bakPath;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      if (err.code === 'EEXIST') continue;
      try { fs.unlinkSync(bakPath); } catch {}
      throw err;
    }
  }
  throw new Error(`Unable to create unique backup file for ${filePath}`);
}

function writeFileAtomic(filePath, content, { mode, backup = false } = {}) {
  const existingStat = assertNotSymlink(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const resolvedMode = mode !== undefined ? mode : (existingStat ? existingStat.mode & 0o777 : 0o644);
  if (existingStat && backup) {
    createSecureBackup(filePath, resolvedMode);
  }

  let tmpPath = null;
  let fd = null;
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = path.join(
        path.dirname(filePath),
        `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
      );
      try {
        fd = fs.openSync(
          candidate,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          resolvedMode,
        );
        tmpPath = candidate;
        break;
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
    }
    if (fd === null || tmpPath === null) {
      throw new Error(`Unable to allocate temporary file for ${filePath}`);
    }

    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmpPath, resolvedMode);
    fs.renameSync(tmpPath, filePath);
    tmpPath = null;
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    if (tmpPath !== null) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    throw err;
  }
}

function formatOctalMode(mode) {
  const bits = mode & 0o7777;
  return `0${bits.toString(8).padStart(bits > 0o777 ? 4 : 3, '0')}`;
}

function planJsonTarget({
  name,
  targetPath,
  baseData,
  localOverlay,
  backup,
  requiredMode = null,
  wrapKey = null,
  requireExisting = false,
}) {
  const existing = readJsonFileStrict(targetPath, { allowEmpty: !requireExisting });
  if (requireExisting && !existing.exists) {
    return {
      name,
      targetPath,
      status: 'skipped',
      reason: 'target file does not exist (configure credentials first)',
      changes: [],
      changed: false,
      action: 'skip',
    };
  }

  const combinedPatch = localOverlay ? mergeJson(baseData, localOverlay) : baseData;
  const merged = wrapKey
    ? {
        ...structuredClone(existing.data),
        [wrapKey]: mergeJson(existing.data[wrapKey] || {}, combinedPatch),
      }
    : mergeJson(existing.data, combinedPatch);

  if (!isPlainObject(merged)) {
    throw new Error(`Refusing to write non-object JSON root for target '${name}'`);
  }

  const effectiveMode = requiredMode !== null ? requiredMode : 0o600;

  const changes = wrapKey
    ? summarizeJsonDiff(existing.data[wrapKey] || {}, merged[wrapKey], wrapKey)
    : summarizeJsonDiff(existing.data, merged);

  const modeNeedsTightening =
    existing.exists
    && existing.mode !== null
    && existing.mode !== effectiveMode;

  if (modeNeedsTightening) {
    changes.push(`~ mode: ${formatOctalMode(existing.mode)} -> ${formatOctalMode(effectiveMode)}`);
  }

  const contentChanged = !existing.exists || changes.length > (modeNeedsTightening ? 1 : 0);
  const changed = contentChanged || modeNeedsTightening;

  let action = 'none';
  if (contentChanged) action = 'write';
  else if (modeNeedsTightening) action = 'chmod';

  return {
    name,
    targetPath,
    changes,
    changed,
    action,
    content: `${JSON.stringify(merged, null, 2)}\n`,
    mode: effectiveMode,
    backup,
  };
}

function planCodexTarget({ targetPath, baseTomlPath, localOverlay, backup }) {
  const baseText = readRequiredBaseToml(baseTomlPath);
  const existingStat = assertNotSymlink(targetPath);
  const exists = Boolean(existingStat);
  const existingMode = existingStat ? existingStat.mode & 0o7777 : null;
  const existingText = exists ? readUtf8FileStrict(targetPath) : '';
  const overlaySections = localOverlay ? codexOverlayToSections(localOverlay) : new Map();
  const { content, changed: contentChanged, changes } = mergeCodexToml(existingText, baseText, overlaySections);

  const requiredMode = 0o600;
  const modeNeedsTightening = exists && existingMode !== null && existingMode !== requiredMode;
  if (modeNeedsTightening) {
    changes.push(`~ mode: ${formatOctalMode(existingMode)} -> ${formatOctalMode(requiredMode)}`);
  }

  const changed = contentChanged || modeNeedsTightening;
  let action = 'none';
  if (contentChanged) action = 'write';
  else if (modeNeedsTightening) action = 'chmod';

  return {
    name: 'codex',
    targetPath,
    changes,
    changed,
    action,
    content,
    mode: requiredMode,
    backup,
  };
}

function isClaudeOvPluginInstalled(home) {
  const installedPath = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
  if (!fs.existsSync(installedPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
    return Boolean(
      isPlainObject(parsed?.plugins)
      && Object.prototype.hasOwnProperty.call(parsed.plugins, 'openviking-memory@openviking'),
    );
  } catch {
    return false;
  }
}

function isCodexOvPluginInstalled(home) {
  const codexCfg = path.join(home, '.codex', 'config.toml');
  if (!fs.existsSync(codexCfg)) return false;
  const blocks = splitTomlBlocks(fs.readFileSync(codexCfg, 'utf8'), { strict: false });
  const pluginBlock = blocks.find(
    (b) => !b.isArrayTable && segmentsEqual(b.segments, ['plugins', 'openviking-memory@openviking']),
  );
  if (!pluginBlock) return false;
  const enabledEnt = pluginBlock.entries.find(
    (e) => e.assign && e.assign.segments.length === 1 && e.assign.segments[0] === 'enabled',
  );
  if (enabledEnt && enabledEnt.assign.value === 'false') return false;
  return true;
}

function commandExists(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function planHookSyncCommands({ targets, home, hasCmd = commandExists }) {
  const actions = [];
  const notes = [];

  if (hasCmd('herdr')) {
    const herdrMap = [
      ['claude', 'claude', 'claude'],
      ['codex', 'codex', 'codex'],
      ['agy', 'agy', 'antigravity-cli'],
    ];
    for (const [targetName, binName, integrationName] of herdrMap) {
      if (targets.includes(targetName) && hasCmd(binName)) {
        actions.push({
          label: `herdr integration (${integrationName})`,
          cmd: 'herdr',
          args: ['integration', 'install', integrationName],
        });
      }
    }
  } else {
    notes.push('herdr not found in PATH — skipped herdr integration sync');
  }

  if (targets.includes('claude') && hasCmd('claude')) {
    if (isClaudeOvPluginInstalled(home)) {
      actions.push({
        label: 'claude OV marketplace update',
        cmd: 'claude',
        args: ['plugin', 'marketplace', 'update', 'openviking'],
      });
      actions.push({
        label: 'claude OV plugin update',
        cmd: 'claude',
        args: ['plugin', 'update', 'openviking-memory@openviking'],
      });
    } else {
      notes.push('Claude OpenViking plugin not yet installed — follow config/openviking/README.md for initial install');
    }
  }

  if (targets.includes('codex') && hasCmd('codex')) {
    if (isCodexOvPluginInstalled(home)) {
      actions.push({
        label: 'codex OV marketplace upgrade',
        cmd: 'codex',
        args: ['plugin', 'marketplace', 'upgrade', 'openviking'],
      });
      notes.push('Codex: if OpenViking hooks changed on upgrade, start an interactive `codex` session and trust the updated hooks');
    } else {
      notes.push('Codex OpenViking plugin not yet installed — follow config/openviking/README.md for initial install');
    }
  }

  if (targets.includes('agy') && hasCmd('agy')) {
    notes.push('AGY OpenViking plugin is archive-managed — re-run the official installer (`--harness antigravity --source archive --yes`) when upgrading');
  }

  return { actions, notes };
}

export function syncConfigs({
  repoRoot,
  home = os.homedir(),
  targets = ALL_TARGETS,
  apply = false,
  backup = false,
  localPath = null,
  syncHooks = false,
  hasCmd = commandExists,
  execCmd = null,
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error(`At least one target is required. Allowed: ${ALL_TARGETS.join(', ')}`);
  }
  const unknown = targets.filter((t) => !ALL_TARGETS.includes(t));
  if (unknown.length > 0) {
    throw new Error(`Unknown target(s): ${unknown.join(', ')}. Allowed: ${ALL_TARGETS.join(', ')}`);
  }

  const usingDefaultExec = execCmd === null;
  const runCmd = execCmd || ((cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' }));
  if (syncHooks && apply && usingDefaultExec) {
    if (path.resolve(home) !== path.resolve(os.homedir())) {
      throw new Error(
        `Refusing to run --sync-hooks with a non-default --home (${home}); external CLIs modify the active user's HOME. Run --sync-hooks without --home.`,
      );
    }
    if (targets.includes('claude') && process.env.CLAUDE_CONFIG_DIR) {
      const expected = path.resolve(home, '.claude');
      const actual = path.resolve(process.env.CLAUDE_CONFIG_DIR);
      if (actual !== expected) {
        throw new Error(
          `Refusing to run Claude --sync-hooks while CLAUDE_CONFIG_DIR (${actual}) differs from target config dir (${expected})`,
        );
      }
    }
    if (targets.includes('codex') && process.env.CODEX_HOME) {
      const expected = path.resolve(home, '.codex');
      const actual = path.resolve(process.env.CODEX_HOME);
      if (actual !== expected) {
        throw new Error(
          `Refusing to run Codex --sync-hooks while CODEX_HOME (${actual}) differs from target config dir (${expected})`,
        );
      }
    }
  }

  // ── Phase 1: Validate all inputs & build complete plan (zero disk writes) ──
  let localOverlay = {};
  if (localPath) {
    const parsedLocal = readJsonFileStrict(localPath, { allowEmpty: false });
    if (!parsedLocal.exists) {
      throw new Error(`Local overlay file not found: ${localPath}`);
    }
    validateLocalOverlay(parsedLocal.data);
    localOverlay = parsedLocal.data;
  }

  const plans = [];

  if (targets.includes('claude')) {
    const baseData = readRequiredBaseJson(path.join(repoRoot, 'config', 'claude', 'settings.base.json'));
    plans.push(
      planJsonTarget({
        name: 'claude',
        targetPath: path.join(home, '.claude', 'settings.json'),
        baseData,
        localOverlay: localOverlay.claude,
        backup,
        requiredMode: 0o600,
      }),
    );
  }

  if (targets.includes('codex')) {
    plans.push(
      planCodexTarget({
        targetPath: path.join(home, '.codex', 'config.toml'),
        baseTomlPath: path.join(repoRoot, 'config', 'codex', 'base.toml'),
        localOverlay: localOverlay.codex,
        backup,
      }),
    );
  }

  if (targets.includes('agy')) {
    const agySettingsBase = readRequiredBaseJson(path.join(repoRoot, 'config', 'agy', 'settings.base.json'));
    plans.push(
      planJsonTarget({
        name: 'agy:settings',
        targetPath: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
        baseData: agySettingsBase,
        localOverlay: localOverlay.agy?.settings,
        backup,
        requiredMode: 0o600,
      }),
    );

    const agyConfigBase = readRequiredBaseJson(path.join(repoRoot, 'config', 'agy', 'config.base.json'));
    plans.push(
      planJsonTarget({
        name: 'agy:config',
        targetPath: path.join(home, '.gemini', 'config', 'config.json'),
        baseData: agyConfigBase,
        localOverlay: localOverlay.agy?.config,
        backup,
        requiredMode: 0o600,
      }),
    );
  }

  if (targets.includes('openviking')) {
    const ovPluginBase = readRequiredBaseJson(path.join(repoRoot, 'config', 'openviking', 'plugin.base.json'));
    plans.push(
      planJsonTarget({
        name: 'openviking',
        targetPath: path.join(home, '.openviking', 'ovcli.conf'),
        baseData: ovPluginBase,
        localOverlay: localOverlay.openviking,
        backup,
        requiredMode: 0o600,
        wrapKey: 'plugin',
        requireExisting: true,
      }),
    );
  }

  const hookPlan = syncHooks ? planHookSyncCommands({ targets, home, hasCmd }) : null;

  // ── Phase 2: Execute writes only after all preflight checks succeeded ──
  const results = [];
  const writtenTargets = [];
  try {
    for (const plan of plans) {
      if (plan.action === 'skip') {
        results.push({
          name: plan.name,
          targetPath: plan.targetPath,
          status: 'skipped',
          reason: plan.reason,
          changes: [],
          changed: false,
        });
        continue;
      }

      if (apply) {
        if (plan.action === 'write') {
          writeFileAtomic(plan.targetPath, plan.content, { mode: plan.mode, backup: plan.backup });
          writtenTargets.push(plan.name);
        } else if (plan.action === 'chmod') {
          fs.chmodSync(plan.targetPath, plan.mode);
          writtenTargets.push(plan.name);
        }
      }

      results.push({
        name: plan.name,
        targetPath: plan.targetPath,
        status: plan.changed ? (apply ? 'updated' : 'would-update') : 'unchanged',
        changes: plan.changes,
        changed: plan.changed,
      });
    }

    if (hookPlan && apply) {
      for (const action of hookPlan.actions) {
        runCmd(action.cmd, action.args);
      }
    }
  } catch (err) {
    if (writtenTargets.length > 0) {
      throw new Error(`${err.message} (already updated before failure: ${writtenTargets.join(', ')})`);
    }
    throw err;
  }

  return { results, hookPlan };
}

function requireFlagValue(argv, nextIndex, flagName) {
  const val = argv[nextIndex];
  if (!val || val.startsWith('-')) {
    throw new Error(`${flagName} requires a value (prefix paths starting with '-' using './')`);
  }
  return val;
}

export function parseArgs(argv) {
  const opts = {
    apply: false,
    backup: false,
    syncHooks: false,
    targets: [...ALL_TARGETS],
    localPath: null,
    home: os.homedir(),
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--dry-run') {
      opts.apply = false;
    } else if (arg === '--backup') {
      opts.backup = true;
    } else if (arg === '--sync-hooks') {
      opts.syncHooks = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--only') {
      const raw = requireFlagValue(argv, ++i, '--only');
      const parsed = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
      if (parsed.length === 0) {
        throw new Error('--only requires at least one target');
      }
      opts.targets = parsed;
    } else if (arg === '--local') {
      opts.localPath = path.resolve(requireFlagValue(argv, ++i, '--local'));
    } else if (arg === '--home') {
      opts.home = path.resolve(requireFlagValue(argv, ++i, '--home'));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: node scripts/sync-config.mjs [options]

Options:
  --dry-run             Preview changes without writing files (default)
  --apply               Write merged configuration to target files
  --only <list>         Comma-separated targets: ${ALL_TARGETS.join(',')}
  --local <path>        Optional private JSON overlay (not tracked in git)
  --sync-hooks          Also sync herdr integrations & OpenViking plugin updates
  --backup              Create timestamped .bak copies before modifying files
  --home <dir>          Override target $HOME directory (cannot combine with --apply --sync-hooks)
  -h, --help            Show this help message`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const { results, hookPlan } = syncConfigs({
      repoRoot,
      home: opts.home,
      targets: opts.targets,
      apply: opts.apply,
      backup: opts.backup,
      localPath: opts.localPath,
      syncHooks: opts.syncHooks,
    });

    console.log(opts.apply ? '=== sync-config (APPLY) ===' : '=== sync-config (DRY-RUN) ===');
    for (const r of results) {
      const extra = r.reason ? ` — ${r.reason}` : '';
      console.log(`[${r.status}] ${r.name}: ${r.targetPath}${extra}`);
      for (const line of r.changes) {
        console.log(`  ${line}`);
      }
    }
    if (hookPlan) {
      console.log('\n=== hooks & plugin updates ===');
      for (const a of hookPlan.actions) {
        const prefix = opts.apply ? '[ran]' : '[would-run]';
        console.log(`${prefix} ${a.label}: ${a.cmd} ${a.args.join(' ')}`);
      }
      for (const n of hookPlan.notes) {
        console.log(`[note] ${n}`);
      }
    }
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}
