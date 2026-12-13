#!/usr/bin/env node
/**
 * Repository lint for claude-config:
 *  1. Validates YAML frontmatter in every skills/<name>/SKILL.md (catches unquoted `#` truncation
 *     and unquoted bracket sequences like `argument-hint: [init|migrate]`).
 *  2. Scans tracked files for accidental secrets or private network/workspace leaks.
 *  3. Flags historical migration wording in README files (READMEs describe present state only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  HARDCODED_HOME_PATH_RE,
  advanceTomlMultilineState,
  assertValidJsonUnicode,
  containsSensitiveArgPair,
  containsSensitiveValue,
  inspectTomlComplexValue,
  isSensitiveKeyName,
  parseSimpleTomlValue,
  parseTomlAssignmentLine,
  parseTomlHeaderLine,
  readUtf8FileStrict,
  safeJsonErrorSummary,
  sanitizeKeyForDisplay,
  validateJsonIntegrity,
} from './privacy.mjs';
import { parseBaseTomlStrict } from './toml.mjs';

const PRIVACY_RULES = [
  { label: 'Tailscale host IP (100.64.0.0/10)', re: /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b(?!\/10\b)/ },
  { label: 'Tailnet FQDN (*.ts.net)', re: /[A-Za-z0-9_-]+\.ts\.net\b/i },
  { label: 'GitHub classic PAT (ghp_)', re: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub fine-grained PAT (github_pat_)', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'Anthropic API key (sk-ant-)', re: /\bsk-ant-[A-Za-z0-9_-]{10,}\b/ },
  { label: 'Secret API key (sk-...)', re: /\bsk-(?!ant-)[A-Za-z0-9_-]{20,}\b/ },
  { label: 'Bearer token literal', re: /\bBearer\s+(?!<)[A-Za-z0-9._-]{20,}\b/ },
  { label: 'Three-segment API key / JWT literal', re: /\b(?:api_key|apiKey|token)["']?\s*[:=]\s*["'][A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{16,}["']/ },
  { label: 'AWS Access Key (AKIA)', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Hardcoded private workspace path', re: new RegExp('/root/' + 'project/') },
];

const FORBIDDEN_MACHINE_JSON_KEYS = new Set([
  'trustedworkspaces',
  'hooks',
  'modelsettings',
  'model',
  'url',
]);

const FORBIDDEN_TOML_ROOT_SECTIONS = new Set([
  'projects',
  'mcp_servers',
  'tui',
  'marketplaces',
  'plugins',
]);

const SAFE_BASE_TOML_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

function isForbiddenTomlSection(segments) {
  if (!segments || segments.length === 0) return false;
  const first = segments[0].toLowerCase();
  if (FORBIDDEN_TOML_ROOT_SECTIONS.has(first)) return true;
  if (first === 'hooks' && segments.length >= 2 && segments[1].toLowerCase() === 'state') {
    return true;
  }
  return false;
}

const STALE_README_PATTERNS = [
  /已退役/,
  /相比旧方案/,
  /原方案为/,
];

/**
 * Validate SKILL.md YAML frontmatter without external dependencies.
 * Specifically catches:
 *  - missing frontmatter delimiters or required name/description
 *  - unquoted `#` in single-line description/argument-hint (YAML silently truncates as comment!)
 *  - unquoted `[...]` flow sequence on string fields like `argument-hint`
 */
export function lintSkillFrontmatter(content, relPath) {
  const errors = [];
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return [`${relPath}: missing opening YAML frontmatter delimiter '---'`];
  }
  const endIdx = lines.slice(1).findIndex((l) => l.trim() === '---');
  if (endIdx < 0) {
    return [`${relPath}: missing closing YAML frontmatter delimiter '---'`];
  }
  const fmLines = lines.slice(1, endIdx + 1);
  let hasName = false;
  let hasDesc = false;

  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    const lineNo = i + 2;
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) continue;
    const [, key, rawVal] = m;
    const val = rawVal.trim();

    if (key === 'name' && val) hasName = true;
    if (key === 'description') hasDesc = true;

    if (!val || val === '>' || val === '>-' || val === '|' || val === '|-') continue;
    const isQuoted =
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2);

    if (!isQuoted) {
      if (/(?:^|\s)#/.test(val)) {
        errors.push(
          `${relPath}:${lineNo}: unquoted '#' in YAML field '${key}' will be silently truncated as a comment; quote the value`,
        );
      }
      if ((key === 'argument-hint' || key === 'description') && val.startsWith('[') && val.endsWith(']')) {
        errors.push(
          `${relPath}:${lineNo}: unquoted '[...]' in YAML string field '${key}' parses as an array; quote the value`,
        );
      }
    }
  }

  if (!hasName) errors.push(`${relPath}: frontmatter missing required 'name'`);
  if (!hasDesc) errors.push(`${relPath}: frontmatter missing required 'description'`);
  return errors;
}

export function lintPrivacyContent(content, relPath) {
  const errors = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const { label, re } of PRIVACY_RULES) {
      if (re.test(lines[i])) {
        errors.push(`${relPath}:${i + 1}: potential secret/privacy leak (${label})`);
      }
    }
  }
  return errors;
}

export function lintConfigBaseFile(content, relPath) {
  const errors = [];
  if (relPath.endsWith('.json')) {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      return [`${relPath}: ${safeJsonErrorSummary(err)}`];
    }
    try {
      validateJsonIntegrity(content, relPath, { rejectDuplicateKeys: true, rejectUnsafeNumbers: true });
      assertValidJsonUnicode(parsed, relPath);
    } catch (err) {
      errors.push(`${relPath}: ${err.message}`);
    }
    const walk = (node, keyPath) => {
      if (Array.isArray(node)) {
        if (containsSensitiveArgPair(node)) {
          errors.push(`${relPath}: potential secret CLI argument in '${keyPath}'`);
        }
        node.forEach((item, idx) => walk(item, `${keyPath}[${idx}]`));
        return;
      }
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) {
          const safeKeyLabel = sanitizeKeyForDisplay(k);
          const nextPath = keyPath ? `${keyPath}.${safeKeyLabel}` : safeKeyLabel;
          if (FORBIDDEN_MACHINE_JSON_KEYS.has(k.toLowerCase()) || isSensitiveKeyName(k)) {
            errors.push(`${relPath}: forbidden secret/machine-specific key '${nextPath}' in public base config`);
          }
          if (containsSensitiveValue(k)) {
            errors.push(`${relPath}: potential secret/credential embedded in key '${nextPath}'`);
          }
          if (HARDCODED_HOME_PATH_RE.test(k)) {
            errors.push(`${relPath}: hardcoded home path in key '${nextPath}'`);
          }
          walk(v, nextPath);
        }
        return;
      }
      if (typeof node === 'string') {
        if (HARDCODED_HOME_PATH_RE.test(node)) {
          errors.push(`${relPath}: hardcoded home path in '${keyPath}'`);
        }
        if (containsSensitiveValue(node)) {
          errors.push(`${relPath}: potential secret/credential value in '${keyPath}'`);
        }
      }
    };
    walk(parsed, '');
    return errors;
  }

  if (relPath.endsWith('.toml')) {
    const lines = content.split(/\r?\n/);
    let ml = { quote: null, bracketDepth: 0, braceDepth: 0 };
    let currentSection = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const inMultiline = ml.quote !== null || ml.bracketDepth > 0 || ml.braceDepth > 0;
      if (inMultiline) {
        if (HARDCODED_HOME_PATH_RE.test(line)) {
          errors.push(`${relPath}:${i + 1}: hardcoded home path in public base config`);
        }
        if (containsSensitiveValue(line)) {
          errors.push(`${relPath}:${i + 1}: potential secret/credential value in public base config`);
        }
        ml = advanceTomlMultilineState(line, ml);
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const header = parseTomlHeaderLine(line);
      if (header) {
        currentSection = header.segments;
        if (isForbiddenTomlSection(header.segments)) {
          errors.push(`${relPath}:${i + 1}: forbidden machine-specific/credential TOML section in public base config`);
        } else if (header.segments.some((seg) => !SAFE_BASE_TOML_SEGMENT_RE.test(seg))) {
          errors.push(`${relPath}:${i + 1}: unsupported quoted or dotted TOML section segment in public base config`);
        }
        if (header.segments.some((seg) => HARDCODED_HOME_PATH_RE.test(seg))) {
          errors.push(`${relPath}:${i + 1}: hardcoded home path in public base config`);
        }
        continue;
      }

      const assign = parseTomlAssignmentLine(line);
      if (assign) {
        const fullPath = [...currentSection, ...assign.segments];
        const complex = inspectTomlComplexValue(assign.value, fullPath);

        const sectionAlreadyForbidden = isForbiddenTomlSection(currentSection);
        if (
          (!sectionAlreadyForbidden && isForbiddenTomlSection(fullPath))
          || complex.keyPaths.some((kp) => !sectionAlreadyForbidden && isForbiddenTomlSection(kp))
        ) {
          errors.push(`${relPath}:${i + 1}: forbidden machine-specific/credential TOML section in public base config`);
        }
        if (
          fullPath.some((seg) => isSensitiveKeyName(seg))
          || complex.keyPaths.some((kp) => kp.some((seg) => isSensitiveKeyName(seg)))
        ) {
          errors.push(`${relPath}:${i + 1}: forbidden credential key in public base config`);
        }
        if (fullPath.length === 1 && fullPath[0] === 'model') {
          errors.push(`${relPath}:${i + 1}: forbidden machine-specific key 'model' in public base config`);
        }
        if (
          fullPath.some((seg) => HARDCODED_HOME_PATH_RE.test(seg))
          || HARDCODED_HOME_PATH_RE.test(assign.value)
          || complex.stringValues.some((s) => HARDCODED_HOME_PATH_RE.test(s))
        ) {
          errors.push(`${relPath}:${i + 1}: hardcoded home path in public base config`);
        }
        if (
          containsSensitiveValue(assign.value)
          || complex.stringValues.some((s) => containsSensitiveValue(s))
          || containsSensitiveArgPair(complex.stringValues)
        ) {
          errors.push(`${relPath}:${i + 1}: potential secret/credential value in public base config`);
        }
        ml = advanceTomlMultilineState(assign.rawAfterEq, ml);
        if (ml.quote !== null || ml.bracketDepth !== 0 || ml.braceDepth !== 0) {
          errors.push(`${relPath}:${i + 1}: multiline or unterminated TOML value is not allowed in public base config`);
        } else if (!complex.ok) {
          errors.push(`${relPath}:${i + 1}: invalid or unsupported TOML value in public base config`);
        }
      } else {
        errors.push(`${relPath}:${i + 1}: invalid TOML syntax in public base config`);
        if (HARDCODED_HOME_PATH_RE.test(line)) {
          errors.push(`${relPath}:${i + 1}: hardcoded home path in public base config`);
        }
        if (containsSensitiveValue(line)) {
          errors.push(`${relPath}:${i + 1}: potential secret/credential value in public base config`);
        }
      }
    }

    // Enforce the exact same restricted base-TOML grammar as sync-config.mjs
    // whenever line-level privacy/section checks did not already reject the file.
    if (errors.length === 0) {
      try {
        parseBaseTomlStrict(content, {
          parseHeaderLine: parseTomlHeaderLine,
          parseAssignmentLine: parseTomlAssignmentLine,
          advanceMultiline: advanceTomlMultilineState,
          parseSimpleValue: parseSimpleTomlValue,
        });
      } catch (err) {
        errors.push(`${relPath}: ${err.message}`);
      }
    }
  }
  return errors;
}

export function lintReadmePresentState(content, relPath) {
  const errors = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const re of STALE_README_PATTERNS) {
      if (re.test(lines[i])) {
        errors.push(`${relPath}:${i + 1}: README mentions retired/historical migration phrasing (${re}); describe present state only`);
      }
    }
  }
  return errors;
}

export function lintRepo(repoRoot) {
  const errors = [];
  let files = [];
  try {
    // Scan BOTH tracked and untracked non-ignored files so pre-commit docs (e.g. REVIEW_SUMMARY.md)
    // are privacy-checked before `git add`.
    files = execFileSync('git', ['-C', repoRoot, 'ls-files', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .filter(Boolean);
    files = [...new Set(files)];
  } catch {
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.git') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else files.push(path.relative(repoRoot, full));
      }
    };
    walk(repoRoot);
  }

  for (const rel of files) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    const isConfigBase = /^config\/.+\.(?:json|toml)$/.test(rel);
    let content;
    try {
      content = isConfigBase ? readUtf8FileStrict(abs) : fs.readFileSync(abs, 'utf8');
    } catch (err) {
      errors.push(`${rel}: ${err.message}`);
      continue;
    }

    if (/^skills\/[^/]+\/SKILL\.md$/.test(rel)) {
      errors.push(...lintSkillFrontmatter(content, rel));
    }

    // Skip this lint's own test file from synthetic leak patterns
    if (rel !== 'scripts/lint-skills.test.mjs') {
      errors.push(...lintPrivacyContent(content, rel));
    }

    if (path.basename(rel) === 'README.md') {
      errors.push(...lintReadmePresentState(content, rel));
    }

    if (isConfigBase) {
      errors.push(...lintConfigBaseFile(content, rel));
    }
  }
  return errors;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const errors = lintRepo(repoRoot);
  if (errors.length > 0) {
    for (const e of errors) console.error(`ERROR: ${e}`);
    process.exit(1);
  }
  console.log('OK: all skill frontmatter, privacy, and README checks passed.');
}
