#!/usr/bin/env node
/**
 * Idempotent multi-host configuration synchronizer for Claude Code, Codex,
 * Antigravity (agy), and OpenViking plugin tuning.
 *
 * Design goals:
 *  - Zero external dependencies (Node.js >= 20 ESM).
 *  - Safe by default: dry-run unless `--apply` is passed.
 *  - Lossless merge: preserves target-machine secrets, OAuth state, workspace
 *    trust lists, MCP credentials, Codex `[projects.*]` / `[hooks.state.*]`,
 *    and custom overrides.
 *  - Never prints secrets in dry-run diffs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ALL_TARGETS = ['claude', 'codex', 'agy', 'openviking'];

const SENSITIVE_KEY_RE = /(?:api_?key|authorization|token|secret|password|bearer)/i;
const SAFE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_TOML_SECTION_RE = /^[A-Za-z0-9_.-]+$/;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Deep-merge `patch` into `target` without mutating either input:
 *  - Plain objects merge recursively (target keys absent from patch are kept).
 *  - Arrays deduplicate while preserving target order and appending new patch items.
 *  - Primitives overwrite target values.
 */
export function mergeJson(target, patch) {
  if (Array.isArray(patch)) {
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
      out[key] = Object.prototype.hasOwnProperty.call(out, key)
        ? mergeJson(out[key], value)
        : structuredClone(value);
    }
    return out;
  }
  return structuredClone(patch);
}

/**
 * Redact values under credential-like keys before displaying previews or diffs.
 */
export function redactJson(value) {
  if (Array.isArray(value)) return value.map(redactJson);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '<redacted>' : redactJson(v);
    }
    return out;
  }
  return value;
}

/**
 * Serialize a simple JS primitive or flat string/number/bool array to TOML literal.
 */
export function formatTomlValue(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatTomlValue(v)).join(', ')}]`;
  }
  throw new Error(`Unsupported TOML value type: ${typeof value}`);
}

function stripInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function normalizeSectionHeader(raw) {
  return raw.trim().replace(/\s*\.\s*/g, '.');
}

/**
 * Parse a flat base TOML file (root key=value and single-level [section] tables)
 * into Map<sectionName, Map<key, rawValue>>.
 */
export function parseBaseToml(text) {
  const sections = new Map();
  let current = '';
  const ensure = (sec) => {
    if (!sections.has(sec)) sections.set(sec, new Map());
    return sections.get(sec);
  };

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (/^\[\[/.test(trimmed)) {
      throw new Error(`Unsupported array-of-tables in base TOML at line ${i + 1}: ${trimmed}`);
    }
    const secMatch = trimmed.match(/^\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (secMatch) {
      const sec = normalizeSectionHeader(secMatch[1]);
      if (!SAFE_TOML_SECTION_RE.test(sec)) {
        throw new Error(`Unsupported TOML section name at line ${i + 1}: ${sec}`);
      }
      current = sec;
      ensure(current);
      continue;
    }

    const kvMatch = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kvMatch) {
      throw new Error(`Unsupported syntax in base TOML at line ${i + 1}: ${line}`);
    }
    const [, key, rawRest] = kvMatch;
    const rawVal = stripInlineComment(rawRest);
    if (!rawVal || rawVal.startsWith('"""') || rawVal.startsWith("'''")) {
      throw new Error(`Multiline or empty TOML value not supported at line ${i + 1}`);
    }
    ensure(current).set(key, rawVal);
  }
  return sections;
}

/**
 * Convert a local Codex JSON overlay ({ root?: {...}, [section]: {...} }) into
 * the same Map<section, Map<key, rawValue>> structure used by parseBaseToml.
 */
export function codexOverlayToSections(overlay) {
  const sections = new Map();
  if (!isPlainObject(overlay)) return sections;
  for (const [secKey, entries] of Object.entries(overlay)) {
    if (!isPlainObject(entries)) {
      throw new Error(`Invalid codex local overlay section '${secKey}': expected object`);
    }
    const secName = secKey === 'root' || secKey === '' ? '' : normalizeSectionHeader(secKey);
    if (secName && !SAFE_TOML_SECTION_RE.test(secName)) {
      throw new Error(`Invalid codex local overlay section name '${secKey}'`);
    }
    const map = new Map();
    for (const [k, v] of Object.entries(entries)) {
      if (!SAFE_TOML_KEY_RE.test(k)) {
        throw new Error(`Invalid codex local overlay key '${k}'`);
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

function splitTomlBlocks(existingText) {
  if (!existingText) {
    return [{ section: '', isArrayTable: false, headerLine: null, lines: [] }];
  }
  const rawLines = existingText.replace(/\r\n/g, '\n').split('\n');
  // Drop single trailing empty element produced by final newline so line indices stay clean.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const blocks = [{ section: '', isArrayTable: false, headerLine: null, lines: [] }];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (/^\[\[.+?\]\]\s*(?:#.*)?$/.test(trimmed)) {
      blocks.push({ section: null, isArrayTable: true, headerLine: line, lines: [] });
      continue;
    }
    const secMatch = trimmed.match(/^\[([^\[\]]+)\]\s*(?:#.*)?$/);
    if (secMatch) {
      blocks.push({
        section: normalizeSectionHeader(secMatch[1]),
        isArrayTable: false,
        headerLine: line,
        lines: [],
      });
      continue;
    }
    blocks[blocks.length - 1].lines.push(line);
  }
  return blocks;
}

/**
 * Losslessly merge `patchSections` into `existingText`:
 *  - Root keys stay before the first [table].
 *  - Existing keys in matching sections are updated in place only when their value differs.
 *  - Missing keys are inserted before trailing blank lines of their section.
 *  - Missing sections are appended at the end of the file.
 *  - Unmentioned keys, comments, `[projects.*]`, `[hooks.state.*]`, `[mcp_servers.*]` remain untouched.
 */
export function mergeCodexToml(existingText, baseText, overlaySections = new Map()) {
  const patchSections = combineTomlSections(parseBaseToml(baseText), overlaySections);
  const blocks = splitTomlBlocks(existingText);
  const changes = [];

  for (const [section, entries] of patchSections.entries()) {
    if (entries.size === 0) continue;
    let block = blocks.find((b) => !b.isArrayTable && b.section === section);
    if (!block) {
      block = {
        section,
        isArrayTable: false,
        headerLine: `[${section}]`,
        lines: [],
      };
      // Ensure blank line separator before newly appended section when file has content.
      const prev = blocks[blocks.length - 1];
      if (prev && (prev.headerLine !== null || prev.lines.length > 0)) {
        if (prev.lines.length === 0 || prev.lines[prev.lines.length - 1].trim() !== '') {
          prev.lines.push('');
        }
      }
      blocks.push(block);
    }

    for (const [key, desiredVal] of entries.entries()) {
      const keyRe = new RegExp(`^(\\s*)${key}\\s*=\\s*(.+)$`);
      const idx = block.lines.findIndex((l) => {
        const t = l.trim();
        return t && !t.startsWith('#') && keyRe.test(l);
      });

      const scopeLabel = section ? `[${section}].${key}` : key;
      const safeDesired = SENSITIVE_KEY_RE.test(key) ? '<redacted>' : desiredVal;

      if (idx >= 0) {
        const m = block.lines[idx].match(keyRe);
        const indent = m[1] || '';
        const currentVal = stripInlineComment(m[2]);
        if (currentVal !== desiredVal) {
          const safeCurrent = SENSITIVE_KEY_RE.test(key) ? '<redacted>' : currentVal;
          block.lines[idx] = `${indent}${key} = ${desiredVal}`;
          changes.push(`~ ${scopeLabel}: ${safeCurrent} -> ${safeDesired}`);
        }
      } else {
        // Insert before trailing blank lines inside the block so spacing stays tidy.
        let insertAt = block.lines.length;
        while (insertAt > 0 && block.lines[insertAt - 1].trim() === '') {
          insertAt--;
        }
        block.lines.splice(insertAt, 0, `${key} = ${desiredVal}`);
        changes.push(`+ ${scopeLabel} = ${safeDesired}`);
      }
    }
  }

  if (changes.length === 0) {
    return { content: existingText, changed: false, changes: [] };
  }

  // Keep a clean blank line between root keys and first table when root keys changed and another table exists.
  if (
    blocks.length > 1
    && blocks[0].lines.length > 0
    && blocks[0].lines[blocks[0].lines.length - 1].trim() !== ''
    && changes.some((c) => !c.includes('['))
  ) {
    blocks[0].lines.push('');
  }

  const outLines = [];
  for (const b of blocks) {
    if (b.headerLine !== null) outLines.push(b.headerLine);
    outLines.push(...b.lines);
  }
  const content = outLines.length > 0 ? `${outLines.join('\n')}\n` : '';
  return { content, changed: content !== existingText, changes };
}

function summarizeJsonDiff(before, after, prefix = '') {
  const changes = [];
  const beforeObj = isPlainObject(before) ? before : {};
  const afterObj = isPlainObject(after) ? after : {};
  const keys = [...new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])];

  for (const k of keys) {
    const label = prefix ? `${prefix}.${k}` : k;
    const hasBefore = Object.prototype.hasOwnProperty.call(beforeObj, k);
    const hasAfter = Object.prototype.hasOwnProperty.call(afterObj, k);
    const bv = beforeObj[k];
    const av = afterObj[k];

    if (SENSITIVE_KEY_RE.test(k)) {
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
      const beforeSigs = new Set(bv.map((x) => JSON.stringify(x)));
      const added = av.filter((x) => !beforeSigs.has(JSON.stringify(x)));
      if (added.length > 0) {
        changes.push(`+ ${label} (+${added.length}): ${JSON.stringify(redactJson(added))}`);
      } else if (JSON.stringify(bv) !== JSON.stringify(av)) {
        changes.push(`~ ${label} = ${JSON.stringify(redactJson(av))}`);
      }
    } else if (JSON.stringify(bv) !== JSON.stringify(av)) {
      changes.push(`~ ${label}: ${JSON.stringify(redactJson(bv))} -> ${JSON.stringify(redactJson(av))}`);
    }
  }
  return changes;
}

function readJsonFileStrict(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: {}, raw: '' };
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return { exists: true, data: {}, raw };
  try {
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      throw new Error('root value must be a JSON object');
    }
    return { exists: true, data: parsed, raw };
  } catch (err) {
    throw new Error(`Failed to parse JSON at ${filePath}: ${err.message}`);
  }
}

function writeFileAtomic(filePath, content, { mode, backup = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let resolvedMode = mode;
  if (fs.existsSync(filePath)) {
    const stat = fs.statSync(filePath);
    if (resolvedMode === undefined) resolvedMode = stat.mode & 0o777;
    if (backup) {
      const bakPath = `${filePath}.bak-${Date.now()}`;
      fs.copyFileSync(filePath, bakPath);
      if (mode !== undefined) fs.chmodSync(bakPath, mode);
    }
  }
  if (resolvedMode === undefined) resolvedMode = 0o644;

  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`,
  );
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, resolvedMode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, resolvedMode);
}

function syncJsonTarget({ name, targetPath, baseData, localOverlay, apply, backup, mode, wrapKey = null, requireExisting = false }) {
  const existing = readJsonFileStrict(targetPath);
  if (requireExisting && !existing.exists) {
    return {
      name,
      targetPath,
      status: 'skipped',
      reason: 'target file does not exist (configure credentials first)',
      changes: [],
    };
  }

  const combinedPatch = localOverlay ? mergeJson(baseData, localOverlay) : baseData;
  const merged = wrapKey
    ? {
        ...structuredClone(existing.data),
        [wrapKey]: mergeJson(existing.data[wrapKey] || {}, combinedPatch),
      }
    : mergeJson(existing.data, combinedPatch);

  const changes = wrapKey
    ? summarizeJsonDiff(existing.data[wrapKey] || {}, merged[wrapKey], wrapKey)
    : summarizeJsonDiff(existing.data, merged);

  const nextRaw = `${JSON.stringify(merged, null, 2)}\n`;
  const changed = changes.length > 0 || (!existing.exists && apply);

  if (changes.length > 0 && apply) {
    writeFileAtomic(targetPath, nextRaw, { mode, backup });
  } else if (!existing.exists && apply) {
    writeFileAtomic(targetPath, nextRaw, { mode, backup });
  }

  return {
    name,
    targetPath,
    status: changes.length > 0 ? (apply ? 'updated' : 'would-update') : 'unchanged',
    changes,
    changed,
  };
}

function syncCodexTarget({ targetPath, baseTomlPath, localOverlay, apply, backup }) {
  const baseText = fs.readFileSync(baseTomlPath, 'utf8');
  const exists = fs.existsSync(targetPath);
  const existingText = exists ? fs.readFileSync(targetPath, 'utf8') : '';
  const overlaySections = localOverlay ? codexOverlayToSections(localOverlay) : new Map();
  const { content, changed, changes } = mergeCodexToml(existingText, baseText, overlaySections);

  if (changed && apply) {
    writeFileAtomic(targetPath, content, { mode: exists ? undefined : 0o600, backup });
  }

  return {
    name: 'codex',
    targetPath,
    status: changed ? (apply ? 'updated' : 'would-update') : 'unchanged',
    changes,
    changed,
  };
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
    const installedPath = path.join(home, '.claude', 'plugins', 'installed_plugins.json');
    if (fs.existsSync(installedPath) && fs.readFileSync(installedPath, 'utf8').includes('openviking-memory@openviking')) {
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
    const codexCfg = path.join(home, '.codex', 'config.toml');
    if (fs.existsSync(codexCfg) && fs.readFileSync(codexCfg, 'utf8').includes('openviking-memory@openviking')) {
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
  execCmd = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' }),
} = {}) {
  const unknown = targets.filter((t) => !ALL_TARGETS.includes(t));
  if (unknown.length > 0) {
    throw new Error(`Unknown target(s): ${unknown.join(', ')}. Allowed: ${ALL_TARGETS.join(', ')}`);
  }

  let localOverlay = {};
  if (localPath) {
    const parsedLocal = readJsonFileStrict(localPath);
    if (!parsedLocal.exists) {
      throw new Error(`Local overlay file not found: ${localPath}`);
    }
    localOverlay = parsedLocal.data;
  }

  const results = [];

  if (targets.includes('claude')) {
    const baseData = readJsonFileStrict(path.join(repoRoot, 'config', 'claude', 'settings.base.json')).data;
    results.push(
      syncJsonTarget({
        name: 'claude',
        targetPath: path.join(home, '.claude', 'settings.json'),
        baseData,
        localOverlay: localOverlay.claude,
        apply,
        backup,
      }),
    );
  }

  if (targets.includes('codex')) {
    results.push(
      syncCodexTarget({
        targetPath: path.join(home, '.codex', 'config.toml'),
        baseTomlPath: path.join(repoRoot, 'config', 'codex', 'base.toml'),
        localOverlay: localOverlay.codex,
        apply,
        backup,
      }),
    );
  }

  if (targets.includes('agy')) {
    const agySettingsBase = readJsonFileStrict(path.join(repoRoot, 'config', 'agy', 'settings.base.json')).data;
    results.push(
      syncJsonTarget({
        name: 'agy:settings',
        targetPath: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
        baseData: agySettingsBase,
        localOverlay: localOverlay.agy?.settings,
        apply,
        backup,
        mode: 0o600,
      }),
    );

    const agyConfigBase = readJsonFileStrict(path.join(repoRoot, 'config', 'agy', 'config.base.json')).data;
    results.push(
      syncJsonTarget({
        name: 'agy:config',
        targetPath: path.join(home, '.gemini', 'config', 'config.json'),
        baseData: agyConfigBase,
        localOverlay: localOverlay.agy?.config,
        apply,
        backup,
        mode: 0o600,
      }),
    );
  }

  if (targets.includes('openviking')) {
    const ovPluginBase = readJsonFileStrict(path.join(repoRoot, 'config', 'openviking', 'plugin.base.json')).data;
    results.push(
      syncJsonTarget({
        name: 'openviking',
        targetPath: path.join(home, '.openviking', 'ovcli.conf'),
        baseData: ovPluginBase,
        localOverlay: localOverlay.openviking,
        apply,
        backup,
        mode: 0o600,
        wrapKey: 'plugin',
        requireExisting: true,
      }),
    );
  }

  let hookPlan = null;
  if (syncHooks) {
    hookPlan = planHookSyncCommands({ targets, home, hasCmd });
    if (apply) {
      for (const action of hookPlan.actions) {
        execCmd(action.cmd, action.args);
      }
    }
  }

  return { results, hookPlan };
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
      const next = argv[++i];
      if (!next) throw new Error('--only requires a comma-separated list');
      opts.targets = next.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--local') {
      const next = argv[++i];
      if (!next) throw new Error('--local requires a file path');
      opts.localPath = path.resolve(next);
    } else if (arg === '--home') {
      const next = argv[++i];
      if (!next) throw new Error('--home requires a directory path');
      opts.home = path.resolve(next);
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
  --home <dir>          Override target $HOME directory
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
