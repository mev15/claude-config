#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * Multi-agent headless review runner for the `multi-review-loop` skill.
 *
 * Zero external dependencies (Node 22+ native TypeScript type stripping).
 * Supports 4 heterogeneous CLI agents: claude, codex, agy, opencode.
 *
 * Subcommands:
 *   detect   Inspect default model/effort of all 4 agents and select reviewers.
 *   prepare  Export git diff (scope=both|test|code) and collect case docs.
 *   review   Run blind review (or Round 2+ re-review) concurrently across reviewers.
 *   verify   Run one batched de-biased cross-check round for missed findings.
 *   timing   Aggregate per-round and per-agent review/verify durations from manifests.
 */

import crypto from 'node:crypto';
import { execFile, execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type AgentKind = 'claude' | 'codex' | 'agy' | 'opencode';
export type ReviewScope = 'both' | 'test' | 'code';
export type ReviewerStatus = 'ok' | 'rate_limited' | 'timeout' | 'error';

export const ALL_AGENTS: readonly AgentKind[] = ['claude', 'codex', 'agy', 'opencode'] as const;

export interface AgentConfigInfo {
  agent: AgentKind;
  configuredModel: string | null;
  effort: string | null;
  source: string;
  available?: boolean;
}

export interface InvocationSpec {
  agent: AgentKind;
  command: string;
  args: string[];
  outputFile?: string;
}

export type MetadataSource = 'runtime' | 'config' | 'unknown';
export type SandboxMode = 'os-bwrap-ro' | 'codex-ro-sandbox' | 'cli-only' | 'unavailable';

export interface ParsedAgentResult {
  status: ReviewerStatus;
  text: string;
  runtimeModel: string | null;
  runtimeEffort: string | null;
  modelSource?: MetadataSource;
  effortSource?: MetadataSource;
  sessionId: string | null;
  error: string | null;
  usage: Record<string, unknown> | null;
}

export interface ReviewerAttemptSummary {
  status: Exclude<ReviewerStatus, 'ok'>;
  durationMs: number;
  exitCode: number | null;
  sessionId: string | null;
  error: string | null;
}

export interface ReviewerRunRecord {
  agent: AgentKind;
  status: ReviewerStatus;
  configuredModel: string | null;
  runtimeModel: string | null;
  model: string;
  modelSource: MetadataSource;
  effort: string;
  effortSource: MetadataSource;
  sandboxMode: SandboxMode;
  durationMs: number;
  exitCode: number | null;
  timedOut: boolean;
  sessionId: string | null;
  outputPath: string;
  rawStdoutPath: string;
  rawStderrPath: string;
  error: string | null;
  usage: Record<string, unknown> | null;
  attempts?: number;
  retried?: boolean;
  firstAttempt?: ReviewerAttemptSummary;
}

export interface RunManifest {
  skillVersion: string;
  phase: 'review' | 'verify';
  round: number;
  host: AgentKind | null;
  requestedReviewers: AgentKind[];
  minRequiredSuccess: number;
  succeededCount: number;
  failedCount: number;
  partial: boolean;
  sufficient: boolean;
  osReadOnlySandbox: boolean;
  workspaceMutated: boolean;
  mutatedFiles: string[];
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  hostConfig: AgentConfigInfo | null;
  results: ReviewerRunRecord[];
}

export interface TimingAgentStepRecord {
  agent: AgentKind;
  status: ReviewerStatus;
  durationMs: number;
  duration: string;
  exitCode: number | null;
  sessionId: string | null;
  error: string | null;
  attempts?: number;
  retried?: boolean;
}

export interface ReviewErrorRecord {
  round: number;
  phase: 'review' | 'verify';
  phaseLabel: '盲审' | '质询';
  agent: AgentKind;
  status: Exclude<ReviewerStatus, 'ok'>;
  durationMs: number;
  duration: string;
  exitCode: number | null;
  sessionId: string | null;
  error: string;
}

export interface TimingPhaseSummary {
  durationMs: number;
  duration: string;
  startedAt: string | null;
  finishedAt: string | null;
  results: TimingAgentStepRecord[];
  markdown: string;
}

export interface RoundTimingSummary {
  round: number;
  blind: TimingPhaseSummary | null;
  verify: TimingPhaseSummary | null;
  wallClockMs: number;
  wallClock: string;
  markdownLine: string;
  errors: ReviewErrorRecord[];
  errorsMarkdown: string | null;
}

export interface AgentTimingTotals {
  agent: AgentKind;
  totalMs: number;
  total: string;
  blindMs: number;
  blind: string;
  verifyMs: number;
  verify: string;
  blindCount: number;
  verifyCount: number;
  okCount: number;
  failCount: number;
}

export interface ReviewTimingSummary {
  skillVersion: string;
  reviewDir: string;
  roundCount: number;
  totalWallClockMs: number;
  totalWallClock: string;
  agents: AgentTimingTotals[];
  rounds: RoundTimingSummary[];
  summaryLine: string;
  errors: ReviewErrorRecord[];
  errorsMarkdown: string | null;
}

export interface TgAlertConfig {
  enabled: boolean;
  bot: string | null;
  bin: string | null;
}

export interface TgAlertSendResult {
  attempted: boolean;
  sent: boolean;
  reason: string;
}

export interface GitWorkspaceSnapshot {
  isGitRepo: boolean;
  repoRoot: string | null;
  gitCommonDir: string | null;
  headSha: string | null;
  error: string | null;
  entries: Map<string, string>;
}

const SESSION_MARKER_FILE = '.multi-review-session.json';
export const DEFAULT_TIMEOUT_SEC = 2400;
export const DEFAULT_MAX_RETRIES = 1;
export const DEFAULT_RETRY_DELAY_MS = 3000;
export const RATE_LIMIT_MIN_RETRY_DELAY_MS = 5000;
const KILL_GRACE_MS = 5000;
const MAX_MEMORY_CAPTURE_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_LINE_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = 64 * 1024;
const PROCESS_POLL_MS = 50;

function parseYamlScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    const m = trimmed.match(/^"([^"\r\n]*)"(?:\s*(?:#.*)?)?$/);
    const val = m?.[1]?.trim() ?? '';
    return val || null;
  }
  if (trimmed.startsWith("'")) {
    const m = trimmed.match(/^'([^'\r\n]*)'(?:\s*(?:#.*)?)?$/);
    const val = m?.[1]?.trim() ?? '';
    return val || null;
  }
  if (trimmed.startsWith('#')) return null;
  const unquoted = trimmed.replace(/\s+#.*$/, '').trim();
  if (!unquoted || unquoted === '>' || unquoted === '>-' || unquoted === '|' || unquoted === '|-') {
    return null;
  }
  return unquoted;
}

export function parseSkillVersion(markdown: string): string | null {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '---' || trimmed === '...') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return null;

  const fmLines = lines.slice(1, endIdx);
  let inMetadata = false;
  let metadataIndent: number | null = null;
  let topLevelVersion: string | null = null;

  for (const line of fmLines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const topMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (topMatch) {
      const [, key, rawVal] = topMatch;
      if (key === 'metadata') {
        const rest = rawVal.replace(/\s*#.*$/, '').trim();
        inMetadata = rest === '';
        metadataIndent = null;
      } else {
        inMetadata = false;
        metadataIndent = null;
        if (key === 'version' && topLevelVersion === null) {
          topLevelVersion = parseYamlScalar(rawVal);
        }
      }
      continue;
    }

    if (!/^[ \t]/.test(line)) {
      inMetadata = false;
      metadataIndent = null;
      continue;
    }

    if (inMetadata) {
      const childMatch = line.match(/^([ \t]+)([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!childMatch) continue;
      const [, indent, key, rawVal] = childMatch;
      if (metadataIndent === null) {
        metadataIndent = indent.length;
      }
      if (indent.length === metadataIndent && key === 'version') {
        const parsed = parseYamlScalar(rawVal);
        if (parsed) return parsed;
      }
    }
  }

  return topLevelVersion;
}

export function readSkillVersion(skillMdPath?: string): string {
  const resolvedPath =
    skillMdPath ??
    path.resolve(path.dirname(safeRealpath(fileURLToPath(import.meta.url))), '..', 'SKILL.md');
  try {
    const content = fs.readFileSync(resolvedPath, 'utf8');
    return parseSkillVersion(content) ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export function isAgentKind(value: string): value is AgentKind {
  return (ALL_AGENTS as readonly string[]).includes(value);
}

export function isReviewScope(value: string): value is ReviewScope {
  return value === 'both' || value === 'test' || value === 'code';
}

function isReviewerStatus(value: unknown): value is ReviewerStatus {
  return value === 'ok' || value === 'rate_limited' || value === 'timeout' || value === 'error';
}

function elapsedMs(startMark: number): number {
  return Math.max(0, Math.round(performance.now() - startMark));
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const roundedMs = Math.round(ms);
  if (roundedMs === 0) return '0s';
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const totalSec = Math.round(roundedMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}h${String(minutes).padStart(2, '0')}m${String(seconds).padStart(2, '0')}s`;
  }
  if (minutes > 0) {
    return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

function formatStatusSuffix(status: ReviewerStatus): string {
  if (status === 'ok') return '';
  if (status === 'rate_limited') return ' 429';
  if (status === 'timeout') return ' timeout';
  return ' error';
}

export function formatStatusLabel(status: Exclude<ReviewerStatus, 'ok'>): string {
  if (status === 'rate_limited') return '429 (rate_limited)';
  if (status === 'timeout') return 'timeout';
  return 'error';
}

const NON_RETRYABLE_SPAWN_CODES = new Set(['ENOENT', 'E2BIG', 'EACCES', 'ENOEXEC']);

export function computeRetryDelayMs(status: Exclude<ReviewerStatus, 'ok'>, retryDelayMs: number): number {
  if (!Number.isFinite(retryDelayMs) || retryDelayMs <= 0) return 0;
  if (status === 'rate_limited') {
    return Math.max(retryDelayMs, RATE_LIMIT_MIN_RETRY_DELAY_MS);
  }
  return retryDelayMs;
}

export function isRetryableReviewerFailure(params: {
  status: ReviewerStatus;
  sandboxMode: SandboxMode;
  ioError: boolean;
  spawnErrorCode: string | null;
  bwrapExecEnoent?: boolean;
}): boolean {
  if (params.status === 'ok') return false;
  if (params.sandboxMode === 'unavailable') return false;
  if (params.ioError) return false;
  if (params.bwrapExecEnoent) return false;
  if (params.spawnErrorCode && NON_RETRYABLE_SPAWN_CODES.has(params.spawnErrorCode)) return false;
  return true;
}

export function formatRetriedFailureError(params: {
  attempts: number;
  firstAttempt: ReviewerAttemptSummary;
  finalStatus: Exclude<ReviewerStatus, 'ok'>;
  finalExitCode: number | null;
  finalError: string | null;
}): string {
  const { attempts, firstAttempt, finalStatus, finalExitCode, finalError } = params;
  const retryCount = Math.max(1, attempts - 1);
  const a1Exit = firstAttempt.exitCode !== null ? `,exit=${firstAttempt.exitCode}` : '';
  const a2Exit = finalExitCode !== null ? `,exit=${finalExitCode}` : '';
  const a1Brief = sanitizeErrorForDisplay(firstAttempt.error, firstAttempt.status, 100);
  const a2Brief = sanitizeErrorForDisplay(finalError, finalStatus, 100);
  return `重试${retryCount}次仍失败 | attempt1(${firstAttempt.status}${a1Exit}): ${a1Brief} | attempt${attempts}(${finalStatus}${a2Exit}): ${a2Brief}`;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{12,}\b/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[REDACTED]')
    .replace(/\bbot\d{6,}:[A-Za-z0-9_-]{20,}\b/g, 'bot[REDACTED]')
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
}

export function sanitizeErrorForDisplay(
  raw: string | null | undefined,
  status: Exclude<ReviewerStatus, 'ok'>,
  maxLen = 300,
): string {
  const fallback =
    status === 'rate_limited'
      ? 'Rate limited (HTTP 429 / quota exceeded)'
      : status === 'timeout'
        ? 'Timed out waiting for reviewer CLI'
        : 'Unknown reviewer error';
  const collapsed = redactSecrets((raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim());
  const text = collapsed || fallback;
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatInlineCode(text: string): string {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPad = text.startsWith('`') || text.endsWith('`') || text.startsWith(' ') || text.endsWith(' ');
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

export function formatErrorDetailLine(err: ReviewErrorRecord, includeRoundPrefix: boolean): string {
  const prefix = includeRoundPrefix
    ? `Round ${err.round} · ${err.phaseLabel} · \`${err.agent}\``
    : `${err.phaseLabel} · \`${err.agent}\``;
  const exitPart = err.exitCode !== null ? `，\`exit=${err.exitCode}\`` : '';
  return `- **${prefix}**（\`${formatStatusLabel(err.status)}\`，用时 \`${err.duration}\`${exitPart}）：${formatInlineCode(err.error)}`;
}

export function formatErrorsMarkdown(
  errors: ReviewErrorRecord[],
  heading: string,
  includeRoundPrefix: boolean,
): string | null {
  if (errors.length === 0) return null;
  const lines = errors.map((e) => formatErrorDetailLine(e, includeRoundPrefix));
  return `${heading}\n${lines.join('\n')}`;
}

export function parseAgentList(raw: string): AgentKind[] {
  const parts = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('Reviewer list cannot be empty');
  }
  const unique: AgentKind[] = [];
  for (const part of parts) {
    if (!isAgentKind(part)) {
      throw new Error(`Unsupported agent "${part}". Expected one of: ${ALL_AGENTS.join(', ')}`);
    }
    if (!unique.includes(part)) {
      unique.push(part);
    }
  }
  return unique;
}

export function selectReviewers(options: {
  host?: AgentKind | null;
  reviewers?: AgentKind[] | null;
  allowSelf?: boolean;
}): { reviewers: AgentKind[]; minRequiredSuccess: number } {
  const { host = null, reviewers = null, allowSelf = false } = options;

  let selected: AgentKind[];
  if (reviewers && reviewers.length > 0) {
    if (host && !allowSelf && reviewers.includes(host)) {
      throw new Error(
        `Refusing self-review: host "${host}" is included in --reviewers (${reviewers.join(', ')}). Pass --allow-self only if explicitly intended.`,
      );
    }
    selected = [...reviewers];
  } else {
    if (!host) {
      throw new Error('Either --host <claude|codex|agy|opencode> or --reviewers <csv> must be provided');
    }
    selected = ALL_AGENTS.filter((a) => a !== host);
  }

  // Policy: multi-agent runs (>=2 reviewers) tolerate 1 failure as long as >=2 succeed.
  // Explicit single-reviewer runs require 1 success.
  const minRequiredSuccess = selected.length === 1 ? 1 : 2;
  return { reviewers: selected, minRequiredSuccess };
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseTopLevelTomlStrings(tomlContent: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inTopLevel = true;

  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inTopLevel = false;
      continue;
    }
    if (!inTopLevel) continue;

    const match = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!match) continue;
    const key = match[1];
    let val = match[2].trim();

    if (val.startsWith('"')) {
      const m = val.match(/^"((?:[^"\\]|\\.)*)"/);
      if (m) {
        out[key] = m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
    } else if (val.startsWith("'")) {
      const m = val.match(/^'([^']*)'/);
      if (m) {
        out[key] = m[1];
      }
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
      out[key] = val;
    }
  }
  return out;
}

export function parseAgyModelAndEffort(rawModel: string | null): { model: string | null; effort: string | null } {
  if (!rawModel) return { model: null, effort: null };
  const trimmed = rawModel.trim();
  const parenMatch = trimmed.match(/^(.+?)\s*\(([^()]+)\)\s*$/);
  if (parenMatch) {
    const base = parenMatch[1].trim();
    const eff = parenMatch[2].trim().toLowerCase();
    if (['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(eff)) {
      return { model: base, effort: eff };
    }
  }
  return { model: trimmed, effort: null };
}

export function resolveClaudeEffort(
  settings: Record<string, unknown> | null,
  env: NodeJS.ProcessEnv,
  resolvedModel?: string | null,
): string | null {
  if (env.CLAUDE_EFFORT && env.CLAUDE_EFFORT.trim()) {
    return env.CLAUDE_EFFORT.trim();
  }
  if (!settings) return null;

  const modelSettings = settings.modelSettings;
  if (resolvedModel && modelSettings && typeof modelSettings === 'object' && !Array.isArray(modelSettings)) {
    const entry = (modelSettings as Record<string, unknown>)[resolvedModel];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const eff = (entry as Record<string, unknown>).effortLevel;
      if (typeof eff === 'string' && eff.trim()) {
        return eff.trim();
      }
    }
  }

  if (typeof settings.effortLevel === 'string' && settings.effortLevel.trim()) {
    return settings.effortLevel.trim();
  }
  return null;
}

export function detectAgentConfig(
  agent: AgentKind,
  opts?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): AgentConfigInfo {
  const homeDir = opts?.homeDir ?? os.homedir();
  const env = opts?.env ?? process.env;

  if (agent === 'codex') {
    const codexHome = env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : path.join(homeDir, '.codex');
    const cfgPath = path.join(codexHome, 'config.toml');
    try {
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const kv = parseTopLevelTomlStrings(raw);
      return {
        agent,
        configuredModel: kv.model ?? null,
        effort: kv.model_reasoning_effort ?? null,
        source: cfgPath,
      };
    } catch {
      return { agent, configuredModel: null, effort: null, source: cfgPath };
    }
  }

  if (agent === 'claude') {
    const cfgPath = path.join(homeDir, '.claude', 'settings.json');
    const settings = readJsonSafe(cfgPath);
    const configuredModel =
      (env.ANTHROPIC_MODEL && env.ANTHROPIC_MODEL.trim()) ||
      (typeof settings?.model === 'string' ? settings.model : null);
    const effort = resolveClaudeEffort(settings, env, configuredModel);
    return {
      agent,
      configuredModel,
      effort,
      source: cfgPath,
    };
  }

  if (agent === 'agy') {
    const cfgPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    const settings = readJsonSafe(cfgPath);
    const rawModel = typeof settings?.model === 'string' ? settings.model : null;
    const parsed = parseAgyModelAndEffort(rawModel);
    const explicitEffort =
      typeof settings?.effort === 'string' && settings.effort.trim() ? settings.effort.trim() : parsed.effort;
    return {
      agent,
      configuredModel: parsed.model,
      effort: explicitEffort,
      source: cfgPath,
    };
  }

  // opencode
  const cfgPath = path.join(homeDir, '.config', 'opencode', 'opencode.json');
  const cfg = readJsonSafe(cfgPath);
  const rawModel = typeof cfg?.model === 'string' && cfg.model.trim() ? cfg.model.trim() : null;
  let configuredModel = rawModel;
  let modelInlineVariant: string | null = null;
  if (rawModel) {
    const hashIdx = rawModel.lastIndexOf('#');
    if (hashIdx > 0 && hashIdx < rawModel.length - 1) {
      configuredModel = rawModel.slice(0, hashIdx).trim() || rawModel;
      modelInlineVariant = rawModel.slice(hashIdx + 1).trim() || null;
    }
  }
  const explicitVariant = typeof cfg?.variant === 'string' && cfg.variant.trim() ? cfg.variant.trim() : null;
  const effort = explicitVariant ?? modelInlineVariant;
  return {
    agent,
    configuredModel,
    effort,
    source: cfgPath,
  };
}

export function buildReviewerEnv(
  agent: AgentKind,
  configSource: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Default OPENVIKING_AUTO_CAPTURE=0 for headless external reviewer runs so persisted
  // session transcripts (needed by local token-usage collectors) do not trigger host
  // memory hooks (Stop / SessionEnd) to ingest blind-review sessions into long-term memory.
  const nextEnv: NodeJS.ProcessEnv =
    baseEnv.OPENVIKING_AUTO_CAPTURE !== undefined
      ? baseEnv
      : { ...baseEnv, OPENVIKING_AUTO_CAPTURE: '0' };

  if (agent !== 'opencode') return nextEnv;
  if (nextEnv.OPENCODE_CONFIG_CONTENT !== undefined) return nextEnv;
  const cfg = readJsonSafe(configSource);
  const hasWebsearchConfig =
    cfg !== null &&
    Object.prototype.hasOwnProperty.call(cfg, 'websearch') &&
    cfg.websearch !== undefined;
  if (hasWebsearchConfig) return nextEnv;
  // Prevent OpenCode headless runs from triggering interactive "Web Search" provider selection forms
  // when a host has not yet configured `websearch` in opencode.json.
  return {
    ...nextEnv,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ websearch: { provider: 'random' } }),
  };
}

function isCommandAvailable(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function sanitizePromptArg(prompt: string): string {
  // Prevent any CLI parser from mistaking a prompt starting with `-` for a flag.
  return prompt.startsWith('-') ? `\n${prompt}` : prompt;
}

export function buildInvocation(options: {
  agent: AgentKind;
  prompt: string;
  reviewDir: string;
  outputFile: string;
  timeoutSec: number;
}): InvocationSpec {
  const { agent, reviewDir, outputFile, timeoutSec } = options;
  const prompt = sanitizePromptArg(options.prompt);

  if (agent === 'codex') {
    return {
      agent,
      command: 'codex',
      args: [
        'exec',
        '-s',
        'read-only',
        '--skip-git-repo-check',
        '--json',
        '-o',
        outputFile,
        prompt,
      ],
      outputFile,
    };
  }

  if (agent === 'claude') {
    return {
      agent,
      command: 'claude',
      args: [
        '-p',
        '--permission-mode',
        'plan',
        '--disallowedTools',
        'Edit,Write,NotebookEdit',
        '--output-format',
        'stream-json',
        '--verbose',
        '--add-dir',
        reviewDir,
        '--',
        prompt,
      ],
    };
  }

  if (agent === 'agy') {
    return {
      agent,
      command: 'agy',
      args: [
        '--sandbox',
        '--disable-slash-commands',
        '--output-format',
        'json',
        '--print-timeout',
        `${timeoutSec}s`,
        '--add-dir',
        reviewDir,
        '-p',
        prompt,
      ],
    };
  }

  // opencode: `plan` primary agent denies `edit:*`.
  return {
    agent,
    command: 'opencode',
    args: ['run', '--agent', 'plan', '--archived', '--format', 'json', prompt],
  };
}

const RATE_LIMIT_RE =
  /\b429\b|rate[_\s-]?limit|too many requests|quota exceeded|usage limit|overloaded|capacity|resource_exhausted/i;

export function classifyError(params: {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  parsedError?: string | null;
}): ReviewerStatus {
  if (params.timedOut) return 'timeout';
  // Check structured CLI error and stderr only; avoid scanning normal stdout (code/tool output)
  // which can contain benign strings like "app.ts:429". Fall back to tail of stdout only when
  // both parsedError and stderr are completely empty on a non-zero exit.
  const primary = `${params.parsedError ?? ''}\n${params.stderr}`.trim();
  if (primary) {
    return RATE_LIMIT_RE.test(primary) ? 'rate_limited' : 'error';
  }
  if (params.exitCode !== 0 && params.stdout.trim()) {
    const tail = params.stdout.trim().slice(-500);
    if (RATE_LIMIT_RE.test(tail)) return 'rate_limited';
  }
  return 'error';
}

function summarizeError(parsedError: string | null, stderr: string, stdout: string, exitCode: number | null, timedOut: boolean): string {
  if (timedOut) return 'Timed out waiting for reviewer CLI';
  if (parsedError && parsedError.trim()) return parsedError.trim().slice(0, 500);
  const errText = stderr.trim() || stdout.trim();
  if (errText) return errText.slice(0, 500);
  return `Process exited with code ${exitCode ?? 'null'}`;
}

function parseJsonObjectLenient(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback: some CLIs or hooks may emit non-JSON banner lines before the final JSON line.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Keep scanning upward
      }
    }
  }
  return null;
}

const CLAUDE_STREAM_EVENT_TYPES = new Set(['system', 'assistant', 'user', 'rate_limit_event', 'result']);

function parseClaudeStreamOrJson(raw: string): {
  resultObj: Record<string, unknown> | null;
  sawStreamEvents: boolean;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { resultObj: null, sawStreamEvents: false };

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const evtType = typeof obj.type === 'string' ? obj.type : null;
      if (evtType && evtType !== 'result' && CLAUDE_STREAM_EVENT_TYPES.has(evtType)) {
        return { resultObj: null, sawStreamEvents: true };
      }
      return { resultObj: obj, sawStreamEvents: evtType === 'result' };
    }
  } catch {
    // Fall through to NDJSON / banner-prefixed parsing
  }

  let resultObj: Record<string, unknown> | null = null;
  let lastLegacyObj: Record<string, unknown> | null = null;
  let sawStreamEvents = false;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    const evtType = typeof obj.type === 'string' ? obj.type : null;

    if (evtType === 'result') {
      resultObj = obj;
      sawStreamEvents = true;
    } else if (evtType && CLAUDE_STREAM_EVENT_TYPES.has(evtType)) {
      sawStreamEvents = true;
    } else {
      lastLegacyObj = obj;
    }
  }

  return {
    resultObj: resultObj ?? (sawStreamEvents ? null : lastLegacyObj),
    sawStreamEvents,
  };
}

export function parseClaudeOutput(params: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  settings?: Record<string, unknown> | null;
  env?: NodeJS.ProcessEnv;
}): ParsedAgentResult {
  const { stdout, stderr, exitCode, timedOut, settings = null, env = process.env } = params;
  if (timedOut) {
    const effort = resolveClaudeEffort(settings, env, null);
    return {
      status: 'timeout',
      text: '',
      runtimeModel: null,
      runtimeEffort: effort,
      modelSource: 'unknown',
      effortSource: effort ? 'config' : 'unknown',
      sessionId: null,
      error: 'Timed out waiting for claude CLI',
      usage: null,
    };
  }

  const { resultObj: obj, sawStreamEvents } = parseClaudeStreamOrJson(stdout);

  let runtimeModel: string | null = null;
  if (obj?.modelUsage && typeof obj.modelUsage === 'object' && !Array.isArray(obj.modelUsage)) {
    const entries = Object.entries(obj.modelUsage as Record<string, unknown>);
    if (entries.length > 0) {
      // Pick the primary model by highest costUSD, falling back to highest total tokens.
      const scoreEntry = (val: unknown): number => {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return -1;
        const rec = val as Record<string, unknown>;
        if (typeof rec.costUSD === 'number' && rec.costUSD > 0) return rec.costUSD * 1e9;
        const tokens =
          (typeof rec.inputTokens === 'number' ? rec.inputTokens : 0) +
          (typeof rec.outputTokens === 'number' ? rec.outputTokens : 0) +
          (typeof rec.cacheReadInputTokens === 'number' ? rec.cacheReadInputTokens : 0) +
          (typeof rec.cacheCreationInputTokens === 'number' ? rec.cacheCreationInputTokens : 0);
        return tokens;
      };
      entries.sort((a, b) => scoreEntry(b[1]) - scoreEntry(a[1]));
      const [topKey, topVal] = entries[0];
      const canonical =
        topVal && typeof topVal === 'object' && typeof (topVal as Record<string, unknown>).canonicalModel === 'string'
          ? ((topVal as Record<string, unknown>).canonicalModel as string)
          : topKey;
      runtimeModel = canonical;
    }
  }

  const runtimeEffort = resolveClaudeEffort(settings, env, runtimeModel);
  const sessionId = typeof obj?.session_id === 'string' ? obj.session_id : null;
  const usage =
    obj?.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)
      ? (obj.usage as Record<string, unknown>)
      : null;

  const isError = Boolean(obj?.is_error) || exitCode !== 0 || !obj;
  const resultText = typeof obj?.result === 'string' ? obj.result : '';
  const modelSource: MetadataSource = runtimeModel ? 'runtime' : 'unknown';
  const effortSource: MetadataSource = runtimeEffort ? 'config' : 'unknown';

  if (isError || !resultText.trim()) {
    const apiStatus =
      typeof obj?.api_error_status === 'number' || typeof obj?.api_error_status === 'string'
        ? `api_error_status=${String(obj.api_error_status)}`
        : null;
    const resultErr = typeof obj?.result === 'string' && obj?.is_error && obj.result.trim() ? obj.result.trim() : null;
    const rawErrorParts = [resultErr, apiStatus].filter((x): x is string => Boolean(x));
    const rawErrorEvidence = rawErrorParts.length > 0 ? rawErrorParts.join(' | ') : null;
    const displayFallback =
      rawErrorEvidence ??
      (!obj && stderr.trim() ? stderr.trim() : null) ??
      (!obj && sawStreamEvents ? 'Incomplete claude stream-json output (missing result event)' : null) ??
      (!obj ? 'Failed to parse claude JSON output' : 'Empty review result from claude');
    return {
      status: classifyError({ exitCode, timedOut, stdout, stderr, parsedError: rawErrorEvidence }),
      text: resultText,
      runtimeModel,
      runtimeEffort,
      modelSource,
      effortSource,
      sessionId,
      error: summarizeError(displayFallback, stderr, stdout, exitCode, timedOut),
      usage,
    };
  }

  return {
    status: 'ok',
    text: resultText,
    runtimeModel,
    runtimeEffort,
    modelSource,
    effortSource,
    sessionId,
    error: null,
    usage,
  };
}

export function parseCodexOutput(params: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  lastMessageText: string;
  config: AgentConfigInfo;
}): ParsedAgentResult {
  const { stdout, stderr, exitCode, timedOut, lastMessageText, config } = params;
  if (timedOut) {
    return {
      status: 'timeout',
      text: '',
      runtimeModel: config.configuredModel,
      runtimeEffort: config.effort,
      modelSource: config.configuredModel ? 'config' : 'unknown',
      effortSource: config.effort ? 'config' : 'unknown',
      sessionId: null,
      error: 'Timed out waiting for codex CLI',
      usage: null,
    };
  }

  let threadId: string | null = null;
  let lastAgentMessage = '';
  let sawTurnCompleted = false;
  let jsonError: string | null = null;
  let jsonlModel: string | null = null;
  let usage: Record<string, unknown> | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const evt = JSON.parse(trimmed) as Record<string, unknown>;
      if (evt.type === 'thread.started' && typeof evt.thread_id === 'string') {
        threadId = evt.thread_id;
        if (typeof evt.model === 'string' && evt.model.trim()) {
          jsonlModel = evt.model.trim();
        }
      } else if (evt.type === 'item.completed' && evt.item && typeof evt.item === 'object') {
        const item = evt.item as Record<string, unknown>;
        if (item.type === 'agent_message' && typeof item.text === 'string') {
          lastAgentMessage = item.text;
        }
      } else if (evt.type === 'turn.completed') {
        sawTurnCompleted = true;
        if (evt.usage && typeof evt.usage === 'object') {
          usage = evt.usage as Record<string, unknown>;
        }
      } else if (evt.type === 'error' || evt.type === 'turn.failed') {
        const msg =
          typeof evt.message === 'string'
            ? evt.message
            : evt.error && typeof evt.error === 'object' && typeof (evt.error as Record<string, unknown>).message === 'string'
              ? ((evt.error as Record<string, unknown>).message as string)
              : JSON.stringify(evt);
        jsonError = msg;
      }
    } catch {
      // Ignore non-JSON lines in stdout
    }
  }

  const resolvedModel = jsonlModel ?? config.configuredModel;
  const modelSource: MetadataSource = jsonlModel ? 'runtime' : config.configuredModel ? 'config' : 'unknown';
  const effortSource: MetadataSource = config.effort ? 'config' : 'unknown';

  const hasFinalFile = lastMessageText.trim().length > 0;
  // Require turn.completed when relying on JSONL output (no -o final artifact) so mid-turn progress
  // messages from an interrupted stream are never misclassified as a completed review.
  const incompleteStream = !hasFinalFile && !sawTurnCompleted && lastAgentMessage.trim().length > 0;
  const text = hasFinalFile ? lastMessageText : sawTurnCompleted ? lastAgentMessage : '';

  if (exitCode !== 0 || jsonError || incompleteStream || !text.trim()) {
    const rawErrorEvidence = jsonError;
    const displayFallback =
      rawErrorEvidence ||
      (stderr.trim() ? stderr.trim() : null) ||
      (incompleteStream ? 'Incomplete Codex JSONL stream (missing turn.completed event)' : null) ||
      (!text.trim() ? 'Empty review result from codex' : null);
    return {
      status: classifyError({ exitCode, timedOut, stdout, stderr, parsedError: rawErrorEvidence }),
      text,
      runtimeModel: resolvedModel,
      runtimeEffort: config.effort,
      modelSource,
      effortSource,
      sessionId: threadId,
      error: summarizeError(displayFallback, stderr, stdout, exitCode, timedOut),
      usage,
    };
  }

  return {
    status: 'ok',
    text,
    runtimeModel: resolvedModel,
    runtimeEffort: config.effort,
    modelSource,
    effortSource,
    sessionId: threadId,
    error: null,
    usage,
  };
}

export function parseAgyOutput(params: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  config: AgentConfigInfo;
}): ParsedAgentResult {
  const { stdout, stderr, exitCode, timedOut, config } = params;
  if (timedOut) {
    return {
      status: 'timeout',
      text: '',
      runtimeModel: config.configuredModel,
      runtimeEffort: config.effort,
      modelSource: config.configuredModel ? 'config' : 'unknown',
      effortSource: config.effort ? 'config' : 'unknown',
      sessionId: null,
      error: 'Timed out waiting for agy CLI',
      usage: null,
    };
  }

  const obj = parseJsonObjectLenient(stdout);

  const sessionId = typeof obj?.conversation_id === 'string' ? obj.conversation_id : null;
  const usage =
    obj?.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)
      ? (obj.usage as Record<string, unknown>)
      : null;
  const responseText = typeof obj?.response === 'string' ? obj.response : '';
  const statusStr = typeof obj?.status === 'string' ? obj.status : null;
  const reportedModel = typeof obj?.model === 'string' && obj.model.trim() ? obj.model.trim() : null;
  const runtimeModel = reportedModel ?? config.configuredModel;
  const modelSource: MetadataSource = reportedModel ? 'runtime' : config.configuredModel ? 'config' : 'unknown';
  const effortSource: MetadataSource = config.effort ? 'config' : 'unknown';

  if (exitCode !== 0 || !obj || (statusStr && statusStr !== 'SUCCESS') || !responseText.trim()) {
    const rawErrParts = [
      typeof obj?.error === 'string' && obj.error.trim() ? obj.error.trim() : null,
      statusStr && statusStr !== 'SUCCESS' ? `agy status=${statusStr}` : null,
    ].filter((x): x is string => Boolean(x));
    const rawErrorEvidence = rawErrParts.length > 0 ? rawErrParts.join(' | ') : null;
    const displayFallback =
      rawErrorEvidence ??
      (!obj && stderr.trim() ? stderr.trim() : null) ??
      (!obj ? 'Failed to parse agy JSON output' : 'Empty review result from agy');
    return {
      status: classifyError({ exitCode, timedOut, stdout, stderr, parsedError: rawErrorEvidence }),
      text: responseText,
      runtimeModel,
      runtimeEffort: config.effort,
      modelSource,
      effortSource,
      sessionId,
      error: summarizeError(displayFallback, stderr, stdout, exitCode, timedOut),
      usage,
    };
  }

  return {
    status: 'ok',
    text: responseText,
    runtimeModel,
    runtimeEffort: config.effort,
    modelSource,
    effortSource,
    sessionId,
    error: null,
    usage,
  };
}

export function extractOpencodeModelFromExport(exported: unknown): { model: string | null; effort: string | null } {
  if (!exported || typeof exported !== 'object' || Array.isArray(exported)) {
    return { model: null, effort: null };
  }
  const messages = (exported as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) return { model: null, effort: null };

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
    const rec = msg as Record<string, unknown>;
    if (rec.type !== 'assistant') continue;

    const modelObj = rec.model;
    if (modelObj && typeof modelObj === 'object' && !Array.isArray(modelObj)) {
      const m = modelObj as Record<string, unknown>;
      const providerID = typeof m.providerID === 'string' ? m.providerID : null;
      const modelID = typeof m.id === 'string' ? m.id : null;
      const variant =
        (typeof m.variant === 'string' && m.variant.trim() ? m.variant.trim() : null) ||
        (typeof rec.variant === 'string' && rec.variant.trim() ? rec.variant.trim() : null);
      const fullModel = providerID && modelID ? `${providerID}/${modelID}` : modelID;
      return { model: fullModel, effort: variant };
    }
  }
  return { model: null, effort: null };
}

export function isTerminalOpencodeFinishReason(reason: string | null): boolean {
  return reason === 'stop' || reason === 'end_turn';
}

export function parseOpencodeOutput(params: {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  exportedSession?: unknown;
  config: AgentConfigInfo;
}): ParsedAgentResult {
  const { stdout, stderr, exitCode, timedOut, exportedSession = null, config } = params;
  const exportedMeta = extractOpencodeModelFromExport(exportedSession);
  const runtimeModel = exportedMeta.model ?? config.configuredModel;
  const runtimeEffort = exportedMeta.effort ?? config.effort;
  const modelSource: MetadataSource = exportedMeta.model ? 'runtime' : config.configuredModel ? 'config' : 'unknown';
  const effortSource: MetadataSource = exportedMeta.effort ? 'runtime' : config.effort ? 'config' : 'unknown';

  if (timedOut) {
    return {
      status: 'timeout',
      text: '',
      runtimeModel,
      runtimeEffort,
      modelSource,
      effortSource,
      sessionId: null,
      error: 'Timed out waiting for opencode CLI',
      usage: null,
    };
  }

  let sessionId: string | null = null;
  let currentStepTexts: string[] = [];
  let lastFinishedStepTexts: string[] = [];
  let sawStepFinish = false;
  let lastStepFinishReason: string | null = null;
  let jsonError: string | null = null;
  let usage: Record<string, unknown> | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const evt = JSON.parse(trimmed) as Record<string, unknown>;
      if (!sessionId && typeof evt.sessionID === 'string') {
        sessionId = evt.sessionID;
      }
      if (evt.type === 'step_start') {
        currentStepTexts = [];
        lastFinishedStepTexts = [];
        sawStepFinish = false;
        lastStepFinishReason = null;
      } else if (evt.type === 'text' && evt.part && typeof evt.part === 'object') {
        const part = evt.part as Record<string, unknown>;
        if (typeof part.text === 'string') {
          currentStepTexts.push(part.text);
        }
      } else if (evt.type === 'step_finish' && evt.part && typeof evt.part === 'object') {
        const part = evt.part as Record<string, unknown>;
        sawStepFinish = true;
        lastStepFinishReason = typeof part.reason === 'string' ? part.reason.trim().toLowerCase() : null;
        lastFinishedStepTexts = [...currentStepTexts];
        if (part.tokens && typeof part.tokens === 'object') {
          usage = part.tokens as Record<string, unknown>;
        }
      } else if (evt.type === 'error') {
        const errObj = evt.error;
        if (errObj && typeof errObj === 'object' && typeof (errObj as Record<string, unknown>).message === 'string') {
          jsonError = (errObj as Record<string, unknown>).message as string;
        } else {
          jsonError = JSON.stringify(errObj ?? evt);
        }
      }
    } catch {
      // Ignore non-JSON lines
    }
  }

  // Only treat text from the final completed step as the final review report, and require an
  // explicit terminal finish reason (reject missing/null/non-string, tool-calls, length, etc.).
  const isTerminalReason = isTerminalOpencodeFinishReason(lastStepFinishReason);
  const incompleteReason =
    !sawStepFinish
      ? 'Incomplete OpenCode JSONL stream (missing step_finish event)'
      : !isTerminalReason
        ? `Incomplete OpenCode JSONL stream (non-terminal step_finish reason=${lastStepFinishReason ?? 'missing'})`
        : null;
  const text = sawStepFinish && isTerminalReason ? lastFinishedStepTexts.join('') : '';

  if (exitCode !== 0 || jsonError || incompleteReason || !text.trim()) {
    const rawErrorEvidence = jsonError;
    const displayFallback =
      rawErrorEvidence ||
      (stderr.trim() ? stderr.trim() : null) ||
      incompleteReason ||
      (!text.trim() ? 'Empty review result from opencode' : null);
    return {
      status: classifyError({ exitCode, timedOut, stdout, stderr, parsedError: rawErrorEvidence }),
      text,
      runtimeModel,
      runtimeEffort,
      modelSource,
      effortSource,
      sessionId,
      error: summarizeError(displayFallback, stderr, stdout, exitCode, timedOut),
      usage,
    };
  }

  return {
    status: 'ok',
    text,
    runtimeModel,
    runtimeEffort,
    modelSource,
    effortSource,
    sessionId,
    error: null,
    usage,
  };
}

function hashFileSafe(filePath: string): string {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      return `symlink:${fs.readlinkSync(filePath)}`;
    }
    if (st.isDirectory()) {
      return 'dir';
    }
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return 'missing';
  }
}

function safeRealpath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so symlinked prefixes (e.g. /var -> /private/var)
    // still canonicalize cleanly even when the target path does not exist yet.
    const tail: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // Keep walking upward
      }
    }
  }
}

function ensureSecureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore chmod errors on virtual/read-only filesystems
  }
}

const NOFOLLOW_WRITE_FLAGS =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);

function writeSecureFile(filePath: string, content: string): void {
  const fd = fs.openSync(filePath, NOFOLLOW_WRITE_FLAGS, 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod errors on virtual/read-only filesystems
  }
}

function assertSubpathContainedNoSymlink(targetPath: string, containerDir: string): void {
  const resolvedContainer = path.resolve(containerDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedContainer, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing path "${targetPath}" outside container "${containerDir}"`);
  }

  // Reject any symlink along the relative segments inside containerDir.
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = resolvedContainer;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlinked path inside review session: "${cur}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw err;
    }
  }

  const realContainer = safeRealpath(resolvedContainer);
  const realTarget = safeRealpath(resolvedTarget);
  if (!isPathInsideOrEqual(realTarget, realContainer)) {
    throw new Error(`Refusing path "${targetPath}" resolving outside review session "${realContainer}"`);
  }
}

let cachedBwrapUsable: boolean | null = null;

export function isBwrapUsable(): boolean {
  if (cachedBwrapUsable !== null) return cachedBwrapUsable;
  try {
    execFileSync('bwrap', ['--dev-bind', '/', '/', '--', 'true'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    cachedBwrapUsable = true;
  } catch {
    cachedBwrapUsable = false;
  }
  return cachedBwrapUsable;
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function chmodTreeSecure(rootPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(rootPath);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      fs.chmodSync(rootPath, 0o700);
    } catch {
      // Ignore on virtual filesystems
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      chmodTreeSecure(path.join(rootPath, ent.name));
    }
  } else {
    try {
      fs.chmodSync(rootPath, 0o600);
    } catch {
      // Ignore on virtual filesystems
    }
  }
}

function hasValidSessionMarker(dirPath: string): boolean {
  const markerPath = path.join(dirPath, SESSION_MARKER_FILE);
  try {
    const st = fs.lstatSync(markerPath);
    if (!st.isFile()) return false;
    const raw = fs.readFileSync(markerPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    return rec.createdBy === 'multi-review-loop' && typeof rec.createdAt === 'string' && rec.createdAt.trim().length > 0;
  } catch {
    return false;
  }
}

function writeSessionMarker(dirPath: string): void {
  writeSecureFile(
    path.join(dirPath, SESSION_MARKER_FILE),
    JSON.stringify({ createdBy: 'multi-review-loop', createdAt: new Date().toISOString() }, null, 2),
  );
}

function ensureOwnedReviewDir(params: {
  reviewDir: string;
  repoRoot: string | null;
  requireOwnership: boolean;
}): { owned: boolean } {
  const { reviewDir, repoRoot, requireOwnership } = params;
  const realReviewDir = safeRealpath(reviewDir);
  if (repoRoot && isPathInsideOrEqual(repoRoot, realReviewDir)) {
    throw new Error(
      `Refusing --review-dir "${reviewDir}": it equals or contains the repository root "${repoRoot}". Use a dedicated temporary directory.`,
    );
  }

  if (!fs.existsSync(reviewDir)) {
    ensureSecureDir(reviewDir);
    writeSessionMarker(reviewDir);
    return { owned: true };
  }

  const st = fs.lstatSync(reviewDir);
  if (!st.isDirectory()) {
    throw new Error(`--review-dir "${reviewDir}" exists and is not a directory`);
  }

  if (hasValidSessionMarker(reviewDir)) {
    ensureSecureDir(reviewDir);
    return { owned: true };
  }

  const existingEntries = fs.readdirSync(reviewDir);
  if (existingEntries.length === 0) {
    ensureSecureDir(reviewDir);
    writeSessionMarker(reviewDir);
    return { owned: true };
  }

  if (requireOwnership) {
    throw new Error(
      `Refusing to use non-empty directory "${reviewDir}" without a valid ${SESSION_MARKER_FILE}. Use a newly created dedicated review directory.`,
    );
  }

  return { owned: false };
}

function ensureOwnedRoundDir(params: {
  reviewDir: string;
  roundDir: string;
  repoRoot: string | null;
}): void {
  const { reviewDir, roundDir, repoRoot } = params;
  const { owned } = ensureOwnedReviewDir({ reviewDir, repoRoot, requireOwnership: false });
  assertSubpathContainedNoSymlink(roundDir, reviewDir);
  const realRoundDir = safeRealpath(roundDir);
  if (repoRoot && isPathInsideOrEqual(repoRoot, realRoundDir)) {
    throw new Error(`Refusing round directory "${roundDir}": it equals or contains repository root "${repoRoot}".`);
  }

  if (owned) {
    if (fs.existsSync(roundDir) && !fs.lstatSync(roundDir).isDirectory()) {
      throw new Error(`Round path "${roundDir}" exists and is not a directory`);
    }
    ensureSecureDir(roundDir);
    return;
  }

  // External non-empty reviewDir without a valid session marker:
  // never touch/chmod reviewDir, and refuse to overwrite an existing non-empty roundDir without a valid marker.
  if (!fs.existsSync(roundDir)) {
    ensureSecureDir(roundDir);
    writeSessionMarker(roundDir);
    return;
  }

  const st = fs.lstatSync(roundDir);
  if (!st.isDirectory()) {
    throw new Error(`Round path "${roundDir}" exists and is not a directory`);
  }
  if (hasValidSessionMarker(roundDir)) {
    ensureSecureDir(roundDir);
    return;
  }
  if (fs.readdirSync(roundDir).length === 0) {
    ensureSecureDir(roundDir);
    writeSessionMarker(roundDir);
    return;
  }

  throw new Error(
    `Refusing to write into existing non-empty directory "${roundDir}" inside unowned reviewDir "${reviewDir}" without a valid ${SESSION_MARKER_FILE}.`,
  );
}

export function wrapWithOsReadOnlySandbox(params: {
  spec: InvocationSpec;
  snapshot: GitWorkspaceSnapshot;
  reviewDir: string;
  cwd: string;
  bwrapAvailable: boolean;
  allowUnsafeReadonly?: boolean;
}): { spec: InvocationSpec; sandboxMode: SandboxMode; blockedReason: string | null } {
  const { spec, snapshot, reviewDir, cwd, bwrapAvailable, allowUnsafeReadonly = false } = params;

  // Codex enforces its own kernel-level `-s read-only` sandbox; avoid nesting bwrap around it.
  if (spec.agent === 'codex') {
    return { spec, sandboxMode: 'codex-ro-sandbox', blockedReason: null };
  }

  if (!bwrapAvailable || !snapshot.repoRoot) {
    // Claude enforces read-only at CLI level (--permission-mode plan + --disallowedTools).
    if (spec.agent === 'claude') {
      return { spec, sandboxMode: 'cli-only', blockedReason: null };
    }
    // AGY (--sandbox permits workspace writes) and OpenCode (plan allows bash) lack hard
    // CLI-only read-only enforcement; fail closed without bwrap unless explicitly overridden.
    if (!allowUnsafeReadonly) {
      return {
        spec,
        sandboxMode: 'unavailable',
        blockedReason: `Refusing to run ${spec.agent} without bwrap OS read-only sandbox (pass --allow-unsafe-readonly to override)`,
      };
    }
    return { spec, sandboxMode: 'cli-only', blockedReason: null };
  }

  const roPaths: string[] = [snapshot.repoRoot];
  if (snapshot.gitCommonDir && !isPathInsideOrEqual(snapshot.gitCommonDir, snapshot.repoRoot)) {
    roPaths.push(snapshot.gitCommonDir);
  }
  const realReviewDir = safeRealpath(reviewDir);
  if (fs.existsSync(realReviewDir) && !roPaths.some((p) => isPathInsideOrEqual(realReviewDir, p))) {
    roPaths.push(realReviewDir);
  }

  // For OpenCode, add `--standalone` inside bwrap so its private server executes inside the
  // read-only mount namespace rather than delegating tool calls to an unconfined host daemon.
  let innerArgs = spec.args;
  if (spec.agent === 'opencode' && innerArgs[0] === 'run' && !innerArgs.includes('--standalone')) {
    innerArgs = ['run', '--standalone', ...innerArgs.slice(1)];
  }

  const bwrapArgs: string[] = ['--dev-bind', '/', '/'];
  for (const p of roPaths) {
    bwrapArgs.push('--ro-bind', p, p);
  }
  bwrapArgs.push('--chdir', safeRealpath(cwd), '--', spec.command, ...innerArgs);

  return {
    spec: {
      ...spec,
      command: 'bwrap',
      args: bwrapArgs,
    },
    sandboxMode: 'os-bwrap-ro',
    blockedReason: null,
  };
}

export function captureGitSnapshot(cwd: string, ignoreDir?: string): GitWorkspaceSnapshot {
  let rawToplevel: string;
  try {
    rawToplevel = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const stderr = (err as { stderr?: string | Buffer }).stderr?.toString('utf8') ?? '';
    const isNotGit = /not a git repository/i.test(stderr);
    return {
      isGitRepo: false,
      repoRoot: null,
      gitCommonDir: null,
      headSha: null,
      error: isNotGit ? null : `git rev-parse --show-toplevel failed: ${stderr.trim() || String(err)}`,
      entries: new Map(),
    };
  }

  const repoRoot = safeRealpath(rawToplevel);
  let gitCommonDir: string | null = null;
  try {
    const rawCommon = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    gitCommonDir = safeRealpath(rawCommon);
  } catch (err) {
    return {
      isGitRepo: true,
      repoRoot,
      gitCommonDir: null,
      headSha: null,
      error: `git rev-parse --git-common-dir failed: ${err instanceof Error ? err.message : String(err)}`,
      entries: new Map(),
    };
  }

  let headSha: string | null = null;
  try {
    headSha = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const stderr = (err as { stderr?: string | Buffer }).stderr?.toString('utf8') ?? '';
    if (/needed a single revision/i.test(stderr)) {
      headSha = 'UNBORN';
    } else {
      return {
        isGitRepo: true,
        repoRoot,
        gitCommonDir,
        headSha: null,
        error: `git rev-parse HEAD failed: ${stderr.trim() || String(err)}`,
        entries: new Map(),
      };
    }
  }

  let ignoreRelPrefix: string | null = null;
  if (ignoreDir) {
    const rel = path.relative(repoRoot, safeRealpath(ignoreDir));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      ignoreRelPrefix = rel.replace(/\\/g, '/').replace(/\/+$/, '');
    }
  }

  let raw: string;
  try {
    raw = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '-uall'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    return {
      isGitRepo: true,
      repoRoot,
      gitCommonDir,
      headSha,
      error: `git status failed: ${err instanceof Error ? err.message : String(err)}`,
      entries: new Map(),
    };
  }

  const entries = new Map<string, string>();
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const status = tok.slice(0, 2);
    const relPath = tok.slice(3);
    // For renames/copies in -z porcelain format, the next NUL token is the original path.
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      i += 1;
    }
    const normalizedRel = relPath.replace(/\\/g, '/');
    if (
      ignoreRelPrefix &&
      (normalizedRel === ignoreRelPrefix || normalizedRel.startsWith(`${ignoreRelPrefix}/`))
    ) {
      continue;
    }
    const absPath = path.join(repoRoot, relPath);
    entries.set(relPath, `${status}:${hashFileSafe(absPath)}`);
  }

  return { isGitRepo: true, repoRoot, gitCommonDir, headSha, error: null, entries };
}

export function diffGitSnapshots(before: GitWorkspaceSnapshot, after: GitWorkspaceSnapshot): string[] {
  if (before.error || after.error) {
    return ['<git-snapshot-error>'];
  }
  if (before.isGitRepo !== after.isGitRepo) {
    return ['<git-repo-state-changed>'];
  }
  if (!before.isGitRepo && !after.isGitRepo) {
    return [];
  }
  const mutated: string[] = [];
  if (before.repoRoot !== after.repoRoot || before.gitCommonDir !== after.gitCommonDir) {
    mutated.push('<git-repo-identity-changed>');
  }
  if (before.headSha !== after.headSha) {
    mutated.push('<git-head-changed>');
  }
  const allKeys = new Set([...before.entries.keys(), ...after.entries.keys()]);
  for (const key of allKeys) {
    if (before.entries.get(key) !== after.entries.get(key)) {
      mutated.push(key);
    }
  }
  mutated.sort();
  return mutated;
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function drainProcessGroup(pgid: number, graceMs: number): Promise<void> {
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) return;
    await new Promise((r) => setTimeout(r, PROCESS_POLL_MS));
  }
  if (isProcessGroupAlive(pgid)) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      // Group already exited
    }
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline) {
      if (!isProcessGroupAlive(pgid)) return;
      await new Promise((r) => setTimeout(r, PROCESS_POLL_MS));
    }
  }
}

async function runProcess(params: {
  spec: InvocationSpec;
  cwd: string;
  timeoutSec: number;
  rawStdoutPath: string;
  rawStderrPath: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  ioError: string | null;
  spawnErrorCode: string | null;
  durationMs: number;
}> {
  const { spec, cwd, timeoutSec, rawStdoutPath, rawStderrPath, env } = params;
  const start = performance.now();

  let stdoutFd: number;
  let stderrFd: number;
  try {
    stdoutFd = fs.openSync(rawStdoutPath, NOFOLLOW_WRITE_FLAGS, 0o600);
  } catch (err) {
    return {
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      ioError: `Failed to open ${rawStdoutPath}: ${err instanceof Error ? err.message : String(err)}`,
      spawnErrorCode: null,
      durationMs: elapsedMs(start),
    };
  }
  try {
    stderrFd = fs.openSync(rawStderrPath, NOFOLLOW_WRITE_FLAGS, 0o600);
  } catch (err) {
    try {
      fs.closeSync(stdoutFd);
    } catch {
      // Ignore
    }
    return {
      exitCode: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      ioError: `Failed to open ${rawStderrPath}: ${err instanceof Error ? err.message : String(err)}`,
      spawnErrorCode: null,
      durationMs: elapsedMs(start),
    };
  }
  try {
    fs.chmodSync(rawStdoutPath, 0o600);
    fs.chmodSync(rawStderrPath, 0o600);
  } catch {
    // Ignore on virtual filesystems
  }

  const stdoutStream = fs.createWriteStream('', { fd: stdoutFd, autoClose: true, emitClose: true });
  const stderrStream = fs.createWriteStream('', { fd: stderrFd, autoClose: true, emitClose: true });

  let ioError: string | null = null;
  let stdoutStreamFailed = false;
  let stderrStreamFailed = false;

  const closeStream = (stream: fs.WriteStream): Promise<void> =>
    new Promise((res) => {
      if (stream.closed) {
        res();
        return;
      }
      const onErr = (err: Error) => {
        if (!ioError) ioError = `Stream close error: ${err.message}`;
      };
      const onClose = () => {
        stream.removeListener('error', onErr);
        res();
      };
      stream.once('close', onClose);
      stream.on('error', onErr);
      if (!stream.writableEnded && !stream.destroyed) {
        stream.end();
      }
    });

  return new Promise((resolve) => {
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(spec.command, spec.args, {
        cwd,
        env: env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (spawnErr) {
      const msg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
      const code = (spawnErr as NodeJS.ErrnoException)?.code;
      const spawnErrorCode = typeof code === 'string' && code.trim() ? code.trim() : null;
      void Promise.all([closeStream(stdoutStream), closeStream(stderrStream)]).then(() => {
        resolve({
          exitCode: null,
          timedOut: false,
          stdout: '',
          stderr: msg,
          stdoutTruncated: false,
          stderrTruncated: false,
          ioError,
          spawnErrorCode,
          durationMs: elapsedMs(start),
        });
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrTail = Buffer.alloc(0);
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let stdoutPaused = false;
    let stderrPaused = false;
    let timedOut = false;
    let settled = false;
    let drainPromise: Promise<void> | null = null;

    stdoutStream.on('error', (err) => {
      stdoutStreamFailed = true;
      if (!ioError) ioError = `Failed writing raw stdout (${rawStdoutPath}): ${err.message}`;
      stdoutStream.destroy();
      stdoutPaused = false;
      // Resume pipe so child does not deadlock on a paused stdout stream.
      child.stdout.resume();
    });

    stderrStream.on('error', (err) => {
      stderrStreamFailed = true;
      if (!ioError) ioError = `Failed writing raw stderr (${rawStderrPath}): ${err.message}`;
      stderrStream.destroy();
      stderrPaused = false;
      child.stderr.resume();
    });

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      if (typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // Already exited
          }
        }
        drainPromise = drainProcessGroup(child.pid, KILL_GRACE_MS);
      }
    }, timeoutSec * 1000);

    child.stdout.on('data', (chunk: Buffer) => {
      if (!stdoutStreamFailed && !stdoutStream.destroyed) {
        const ok = stdoutStream.write(chunk);
        if (!ok && !stdoutPaused) {
          stdoutPaused = true;
          child.stdout.pause();
          stdoutStream.once('drain', () => {
            stdoutPaused = false;
            if (!settled) child.stdout.resume();
          });
        }
      }
      if (stdoutBytes < MAX_MEMORY_CAPTURE_BYTES) {
        const remaining = MAX_MEMORY_CAPTURE_BYTES - stdoutBytes;
        if (chunk.length <= remaining) {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        } else {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
          stdoutTruncated = true;
        }
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (!stderrStreamFailed && !stderrStream.destroyed) {
        const ok = stderrStream.write(chunk);
        if (!ok && !stderrPaused) {
          stderrPaused = true;
          child.stderr.pause();
          stderrStream.once('drain', () => {
            stderrPaused = false;
            if (!settled) child.stderr.resume();
          });
        }
      }
      if (stderrBytes < MAX_MEMORY_CAPTURE_BYTES) {
        const remaining = MAX_MEMORY_CAPTURE_BYTES - stderrBytes;
        if (chunk.length <= remaining) {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        } else {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
          stderrTruncated = true;
        }
      } else {
        stderrTruncated = true;
      }
      if (stderrTruncated) {
        // Retain a bounded 64 KiB tail buffer so late diagnostics (e.g. HTTP 429) are never lost.
        if (chunk.length >= MAX_STDERR_TAIL_BYTES) {
          stderrTail = Buffer.from(chunk.subarray(chunk.length - MAX_STDERR_TAIL_BYTES));
        } else {
          const combined = Buffer.concat([stderrTail, chunk]);
          stderrTail =
            combined.length > MAX_STDERR_TAIL_BYTES
              ? Buffer.from(combined.subarray(combined.length - MAX_STDERR_TAIL_BYTES))
              : combined;
        }
      }
    });

    const finish = (exitCode: number | null, spawnErr?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);

      void (async () => {
        // Ensure entire detached process group (including SIGTERM-ignoring descendants)
        // is completely terminated before returning to post-run git snapshotting.
        if (timedOut && drainPromise) {
          await drainPromise;
        }
        await Promise.all([closeStream(stdoutStream), closeStream(stderrStream)]);

        let stderrBuf = Buffer.concat(stderrChunks).toString('utf8');
        if (stderrTruncated && stderrTail.length > 0) {
          stderrBuf = `${stderrBuf}\n...[stderr truncated]...\n${stderrTail.toString('utf8')}`;
        }
        const errCode = (spawnErr as NodeJS.ErrnoException | undefined)?.code;
        const spawnErrorCode = typeof errCode === 'string' && errCode.trim() ? errCode.trim() : null;
        resolve({
          exitCode,
          timedOut,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: spawnErr ? `${stderrBuf}\n${spawnErr.message}`.trim() : stderrBuf,
          stdoutTruncated,
          stderrTruncated,
          ioError,
          spawnErrorCode,
          durationMs: elapsedMs(start),
        });
      })();
    };

    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
  });
}

async function scanFileLinesBounded(
  filePath: string,
  maxLineBytes: number,
  onLine: (line: string | null, prefix: string, oversized: boolean) => boolean | void,
): Promise<void> {
  const stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let prefixBuf = Buffer.alloc(0);
  let oversized = false;
  let stopped = false;

  const emitLine = () => {
    if (lineBytes === 0 && !oversized) return;
    const prefix = prefixBuf.toString('utf8');
    const text = oversized ? null : Buffer.concat(lineChunks).toString('utf8');
    const keepGoing = onLine(text, prefix, oversized);
    lineChunks = [];
    lineBytes = 0;
    prefixBuf = Buffer.alloc(0);
    oversized = false;
    if (keepGoing === false) {
      stopped = true;
    }
  };

  for await (const rawChunk of stream) {
    if (stopped) break;
    const chunk = rawChunk as Buffer;
    let offset = 0;
    while (offset < chunk.length && !stopped) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      const end = nlIdx === -1 ? chunk.length : nlIdx;
      const seg = chunk.subarray(offset, end);

      if (prefixBuf.length < 256) {
        const need = 256 - prefixBuf.length;
        prefixBuf = Buffer.concat([prefixBuf, seg.subarray(0, need)]);
      }

      if (!oversized) {
        if (lineBytes + seg.length > maxLineBytes) {
          oversized = true;
          lineChunks = [];
        } else if (seg.length > 0) {
          lineChunks.push(Buffer.from(seg));
        }
      }
      lineBytes += seg.length;

      if (nlIdx !== -1) {
        emitLine();
        offset = nlIdx + 1;
      } else {
        offset = end;
      }
    }
    if (stopped) break;
  }

  if (!stopped && (lineBytes > 0 || oversized)) {
    emitLine();
  }
}

async function readTruncatedStreamSummary(params: {
  agent: AgentKind;
  rawStdoutPath: string;
}): Promise<{ ok: boolean; compactStdout: string; error: string | null }> {
  const { agent, rawStdoutPath } = params;
  try {
    if (agent === 'opencode' || agent === 'codex') {
      const keptLines: string[] = [];
      let keptBytes = 0;
      let limitError: string | null = null;
      let sawErrorEvent = false;
      let sawTurnCompleted = false;
      let currentStepHasText = false;
      let lastFinishedStepHasText = false;
      let sawStepFinish = false;
      let lastStepFinishReason: string | null = null;
      let lastNonEmptyMalformed = false;
      let oversizedCriticalLine = false;

      await scanFileLinesBounded(rawStdoutPath, MAX_SINGLE_LINE_BYTES, (line, prefix, oversized) => {
        const trimmedPrefix = prefix.trimStart();
        if (!trimmedPrefix) return true;

        if (oversized) {
          // Safely skip oversized non-essential tool/snapshot JSONL lines without JSON.parse;
          // fail closed if an oversized line looks like a final message or error event.
          const isCritical =
            agent === 'opencode'
              ? /"type"\s*:\s*"(?:text|error|step_finish|step_start)"/.test(trimmedPrefix)
              : /"type"\s*:\s*"(?:error|turn\.failed|turn\.completed)"|"type"\s*:\s*"agent_message"/.test(trimmedPrefix);
          if (isCritical) {
            oversizedCriticalLine = true;
            limitError = `Reviewer ${agent} emitted an oversized (>${MAX_SINGLE_LINE_BYTES} bytes) critical JSONL event`;
            return false;
          }
          lastNonEmptyMalformed = false;
          return true;
        }

        const trimmed = (line ?? '').trim();
        if (!trimmed) return true;
        if (!trimmed.startsWith('{')) {
          lastNonEmptyMalformed = false;
          return true;
        }

        let evt: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            lastNonEmptyMalformed = true;
            return true;
          }
          evt = parsed as Record<string, unknown>;
          lastNonEmptyMalformed = false;
        } catch {
          lastNonEmptyMalformed = true;
          return true;
        }

        let keep = false;
        if (agent === 'opencode') {
          if (evt.type === 'step_start') {
            currentStepHasText = false;
            lastFinishedStepHasText = false;
            sawStepFinish = false;
            lastStepFinishReason = null;
            keep = true;
          } else if (evt.type === 'text') {
            const part = evt.part;
            if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string' && ((part as Record<string, unknown>).text as string).trim()) {
              currentStepHasText = true;
            }
            keep = true;
          } else if (evt.type === 'error') {
            sawErrorEvent = true;
            keep = true;
          } else if (evt.type === 'step_finish') {
            keep = true;
            sawStepFinish = true;
            lastFinishedStepHasText = currentStepHasText;
            const part = evt.part;
            if (part && typeof part === 'object' && !Array.isArray(part)) {
              const reason = (part as Record<string, unknown>).reason;
              lastStepFinishReason = typeof reason === 'string' ? reason.trim().toLowerCase() : null;
            } else {
              lastStepFinishReason = null;
            }
          }
        } else {
          if (evt.type === 'thread.started') {
            keep = true;
          } else if (evt.type === 'turn.completed') {
            sawTurnCompleted = true;
            keep = true;
          } else if (evt.type === 'error' || evt.type === 'turn.failed') {
            sawErrorEvent = true;
            keep = true;
          } else if (
            evt.type === 'item.completed' &&
            evt.item !== null &&
            typeof evt.item === 'object' &&
            (evt.item as Record<string, unknown>).type === 'agent_message'
          ) {
            keep = true;
          }
        }

        if (keep) {
          const sz = Buffer.byteLength(trimmed, 'utf8') + 1;
          if (keptBytes + sz > MAX_MEMORY_CAPTURE_BYTES) {
            limitError = `Reviewer ${agent} final output events exceeded ${MAX_MEMORY_CAPTURE_BYTES} byte safety limit`;
            return false;
          }
          keptLines.push(trimmed);
          keptBytes += sz;
        }
        return true;
      });

      if (limitError || oversizedCriticalLine) {
        return { ok: false, compactStdout: '', error: limitError ?? 'Oversized critical JSONL event' };
      }
      if (lastNonEmptyMalformed && !sawErrorEvent) {
        return {
          ok: false,
          compactStdout: '',
          error: `Reviewer ${agent} oversized stdout ended with a truncated/malformed JSON line`,
        };
      }
      if (keptLines.length === 0) {
        return {
          ok: false,
          compactStdout: '',
          error: `Reviewer ${agent} stdout exceeded ${MAX_MEMORY_CAPTURE_BYTES} bytes and contained no parseable JSONL events`,
        };
      }
      if (!sawErrorEvent) {
        if (agent === 'opencode') {
          const isTerminalReason = isTerminalOpencodeFinishReason(lastStepFinishReason);
          if (!sawStepFinish || !isTerminalReason || !lastFinishedStepHasText) {
            return {
              ok: false,
              compactStdout: '',
              error: `Incomplete OpenCode JSONL stream after oversized stdout (final step_finish reason=${lastStepFinishReason ?? 'none'}, finalStepHasText=${lastFinishedStepHasText})`,
            };
          }
        } else if (agent === 'codex') {
          if (!sawTurnCompleted) {
            return {
              ok: false,
              compactStdout: '',
              error: 'Incomplete Codex JSONL stream after oversized stdout (missing turn.completed event)',
            };
          }
        }
      }
      return { ok: true, compactStdout: keptLines.join('\n'), error: null };
    }

    if (agent === 'claude') {
      // claude stream-json (or legacy single JSON): safely skip oversized intermediate tool/thinking
      // lines and retain the final `type: "result"` event (or legacy JSON object when no stream events appear).
      let lastResultLine = '';
      let lastLegacyJsonLine = '';
      let sawStreamEvents = false;
      let oversizedResultError: string | null = null;
      let lastNonEmptyMalformed = false;

      await scanFileLinesBounded(rawStdoutPath, MAX_SINGLE_LINE_BYTES, (line, prefix, oversized) => {
        const trimmedPrefix = prefix.trimStart();
        if (!trimmedPrefix) return true;
        if (oversized) {
          if (/"type"\s*:\s*"result"/.test(trimmedPrefix)) {
            oversizedResultError = `Reviewer claude final result event exceeded ${MAX_SINGLE_LINE_BYTES} byte single-line limit`;
            return false;
          }
          if (/"type"\s*:\s*"(?:system|assistant|user|rate_limit_event)"/.test(trimmedPrefix)) {
            sawStreamEvents = true;
          }
          lastNonEmptyMalformed = false;
          return true;
        }
        const trimmed = (line ?? '').trim();
        if (!trimmed || !trimmed.startsWith('{')) {
          lastNonEmptyMalformed = false;
          return true;
        }
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            lastNonEmptyMalformed = true;
            return true;
          }
          const evt = parsed as Record<string, unknown>;
          const evtType = typeof evt.type === 'string' ? evt.type : null;
          lastNonEmptyMalformed = false;
          if (evtType === 'result') {
            lastResultLine = trimmed;
            sawStreamEvents = true;
          } else if (evtType && CLAUDE_STREAM_EVENT_TYPES.has(evtType)) {
            sawStreamEvents = true;
          } else {
            lastLegacyJsonLine = trimmed;
          }
        } catch {
          lastNonEmptyMalformed = true;
        }
        return true;
      });

      if (oversizedResultError) {
        return { ok: false, compactStdout: '', error: oversizedResultError };
      }
      if (lastResultLine) {
        return { ok: true, compactStdout: lastResultLine, error: null };
      }
      if (sawStreamEvents) {
        return {
          ok: false,
          compactStdout: '',
          error: 'Incomplete Claude stream-json output after oversized stdout (missing result event)',
        };
      }
      if (lastNonEmptyMalformed || !lastLegacyJsonLine) {
        return {
          ok: false,
          compactStdout: '',
          error: lastNonEmptyMalformed
            ? 'Reviewer claude oversized stdout ended with a malformed JSON object'
            : `Reviewer claude stdout exceeded ${MAX_MEMORY_CAPTURE_BYTES} bytes and final JSON object could not be recovered`,
        };
      }
      return { ok: true, compactStdout: lastLegacyJsonLine, error: null };
    }

    // agy: capture the final valid JSON object line under bounded per-line memory.
    let lastJsonLine = '';
    let finalLineProblem: string | null = null;
    await scanFileLinesBounded(rawStdoutPath, MAX_SINGLE_LINE_BYTES, (line, prefix, oversized) => {
      const trimmedPrefix = prefix.trimStart();
      if (!trimmedPrefix) return true;
      if (oversized) {
        finalLineProblem = `Reviewer ${agent} final output line exceeded ${MAX_SINGLE_LINE_BYTES} byte single-line limit`;
        lastJsonLine = '';
        return true;
      }
      const trimmed = (line ?? '').trim();
      if (!trimmed) return true;
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            lastJsonLine = trimmed;
            finalLineProblem = null;
            return true;
          }
        } catch {
          // Malformed JSON line
        }
        finalLineProblem = `Reviewer ${agent} oversized stdout ended with a malformed JSON object`;
        lastJsonLine = '';
      } else if (trimmed.startsWith('{')) {
        finalLineProblem = `Reviewer ${agent} oversized stdout ended with a truncated JSON object`;
        lastJsonLine = '';
      }
      return true;
    });

    if (finalLineProblem || !lastJsonLine) {
      return {
        ok: false,
        compactStdout: '',
        error:
          finalLineProblem ??
          `Reviewer ${agent} stdout exceeded ${MAX_MEMORY_CAPTURE_BYTES} bytes and final JSON object could not be recovered`,
      };
    }
    return { ok: true, compactStdout: lastJsonLine, error: null };
  } catch (err) {
    return {
      ok: false,
      compactStdout: '',
      error: `Failed incremental parse of oversized stdout (${rawStdoutPath}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function fetchOpencodeExport(sessionId: string, cwd: string): Promise<unknown> {
  try {
    const { stdout } = await execFileAsync('opencode', ['session', 'export', sessionId], {
      cwd,
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function backupAttemptArtifacts(params: {
  roundDir: string;
  rawDir: string;
  filePrefix: 'blind' | 'verify';
  agent: AgentKind;
  attemptNumber: number;
  outputPath: string;
  rawStdoutPath: string;
  rawStderrPath: string;
  codexLastPath: string;
}): string | null {
  const {
    roundDir,
    rawDir,
    filePrefix,
    agent,
    attemptNumber,
    outputPath,
    rawStdoutPath,
    rawStderrPath,
    codexLastPath,
  } = params;

  const baseBackup = path.join(rawDir, `${filePrefix}-${agent}.attempt${attemptNumber}`);
  const pairs: Array<{ src: string; dest: string; skipEmpty?: boolean }> = [
    { src: rawStdoutPath, dest: `${baseBackup}.stdout` },
    { src: rawStderrPath, dest: `${baseBackup}.stderr` },
    { src: codexLastPath, dest: `${baseBackup}.last.txt` },
    { src: outputPath, dest: `${baseBackup}.md`, skipEmpty: true },
  ];

  try {
    for (const { src, dest, skipEmpty } of pairs) {
      assertSubpathContainedNoSymlink(src, roundDir);
      assertSubpathContainedNoSymlink(dest, roundDir);

      let srcStat: fs.Stats | null = null;
      try {
        srcStat = fs.lstatSync(src);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      if (!srcStat.isFile()) {
        throw new Error(`Artifact path "${src}" is not a regular file`);
      }

      if (skipEmpty && srcStat.size === 0) {
        fs.rmSync(src, { force: true });
        continue;
      }

      let destStat: fs.Stats | null = null;
      try {
        destStat = fs.lstatSync(dest);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (destStat) {
        if (!destStat.isFile()) {
          throw new Error(`Backup path "${dest}" exists and is not a regular file`);
        }
        fs.rmSync(dest, { force: true });
      }

      fs.renameSync(src, dest);
      try {
        fs.chmodSync(dest, 0o600);
      } catch {
        // Ignore on virtual filesystems
      }
    }
    return null;
  } catch (err) {
    return `Failed backing up attempt ${attemptNumber} artifacts for ${agent}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function runSingleReviewer(params: {
  agent: AgentKind;
  prompt: string;
  reviewDir: string;
  roundDir: string;
  filePrefix: 'blind' | 'verify';
  cwd: string;
  timeoutSec: number;
  maxRetries: number;
  retryDelayMs: number;
  snapshot: GitWorkspaceSnapshot;
  bwrapAvailable: boolean;
  allowUnsafeReadonly: boolean;
}): Promise<ReviewerRunRecord> {
  const {
    agent,
    prompt,
    reviewDir,
    roundDir,
    filePrefix,
    cwd,
    timeoutSec,
    maxRetries,
    retryDelayMs,
    snapshot,
    bwrapAvailable,
    allowUnsafeReadonly,
  } = params;
  const rawDir = path.join(roundDir, 'raw');
  const outputPath = path.join(roundDir, `${filePrefix}-${agent}.md`);
  const rawStdoutPath = path.join(rawDir, `${filePrefix}-${agent}.stdout`);
  const rawStderrPath = path.join(rawDir, `${filePrefix}-${agent}.stderr`);
  const codexLastPath = path.join(rawDir, `${filePrefix}-${agent}.last.txt`);
  const config = detectAgentConfig(agent);
  const overallStart = performance.now();

  const makeFailureRecord = (errMsg: string, sandboxMode: SandboxMode, durationMs = 0): ReviewerRunRecord => ({
    agent,
    status: 'error',
    configuredModel: config.configuredModel,
    runtimeModel: null,
    model: config.configuredModel ?? 'unknown',
    modelSource: config.configuredModel ? 'config' : 'unknown',
    effort: config.effort ?? 'default',
    effortSource: config.effort ? 'config' : 'unknown',
    sandboxMode,
    durationMs,
    exitCode: null,
    timedOut: false,
    sessionId: null,
    outputPath,
    rawStdoutPath,
    rawStderrPath,
    error: errMsg,
    usage: null,
    attempts: 1,
    retried: false,
  });

  const rawSpec = buildInvocation({
    agent,
    prompt,
    reviewDir,
    outputFile: codexLastPath,
    timeoutSec,
  });
  const { spec, sandboxMode, blockedReason } = wrapWithOsReadOnlySandbox({
    spec: rawSpec,
    snapshot,
    reviewDir,
    cwd,
    bwrapAvailable,
    allowUnsafeReadonly,
  });

  const tryWriteSecure = (filePath: string, content: string): string | null => {
    try {
      assertSubpathContainedNoSymlink(filePath, roundDir);
      writeSecureFile(filePath, content);
      return null;
    } catch (err) {
      return `Failed writing ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  try {
    assertSubpathContainedNoSymlink(rawDir, roundDir);
    if (fs.existsSync(rawDir) && !fs.lstatSync(rawDir).isDirectory()) {
      return makeFailureRecord(`Artifact path "${rawDir}" exists and is not a directory`, sandboxMode);
    }
    ensureSecureDir(rawDir);
    assertSubpathContainedNoSymlink(codexLastPath, roundDir);
    assertSubpathContainedNoSymlink(outputPath, roundDir);
    assertSubpathContainedNoSymlink(rawStdoutPath, roundDir);
    assertSubpathContainedNoSymlink(rawStderrPath, roundDir);

    // Clear stale attempt backups from any prior rerun of this same round.
    const staleAttemptRe = new RegExp(`^${filePrefix}-${agent}\\.attempt\\d+\\.(?:stdout|stderr|last\\.txt|md)$`);
    for (const ent of fs.readdirSync(rawDir, { withFileTypes: true })) {
      if (!staleAttemptRe.test(ent.name)) continue;
      const stalePath = path.join(rawDir, ent.name);
      assertSubpathContainedNoSymlink(stalePath, roundDir);
      if (ent.isFile()) {
        fs.rmSync(stalePath, { force: true });
      }
    }

    if (blockedReason) {
      fs.rmSync(codexLastPath, { force: true });
      fs.rmSync(outputPath, { force: true });
      tryWriteSecure(rawStdoutPath, '');
      tryWriteSecure(rawStderrPath, blockedReason);
      tryWriteSecure(outputPath, '');
      return makeFailureRecord(blockedReason, sandboxMode, 0);
    }

    const reviewerEnv = buildReviewerEnv(agent, config.source, process.env);

    interface AttemptOutcome {
      record: ReviewerRunRecord;
      ioError: boolean;
      spawnErrorCode: string | null;
      bwrapExecEnoent: boolean;
    }

    const runSingleReviewerAttempt = async (): Promise<AttemptOutcome> => {
      try {
        assertSubpathContainedNoSymlink(codexLastPath, roundDir);
        assertSubpathContainedNoSymlink(outputPath, roundDir);
        assertSubpathContainedNoSymlink(rawStdoutPath, roundDir);
        assertSubpathContainedNoSymlink(rawStderrPath, roundDir);
        // Clear stale artifacts before each attempt so a failed attempt cannot read old output.
        fs.rmSync(codexLastPath, { force: true });
        fs.rmSync(outputPath, { force: true });

        const proc = await runProcess({ spec, cwd, timeoutSec, rawStdoutPath, rawStderrPath, env: reviewerEnv });
        if (fs.existsSync(codexLastPath)) {
          try {
            assertSubpathContainedNoSymlink(codexLastPath, roundDir);
            fs.chmodSync(codexLastPath, 0o600);
          } catch {
            // Ignore
          }
        }

        let effectiveStdout = proc.stdout;
        let truncationError: string | null = null;
        if (proc.stdoutTruncated && !proc.timedOut && !proc.ioError) {
          const recovered = await readTruncatedStreamSummary({ agent, rawStdoutPath });
          if (recovered.ok) {
            effectiveStdout = recovered.compactStdout;
          } else {
            truncationError = recovered.error;
          }
        }

        let parsed: ParsedAgentResult;
        if (proc.ioError) {
          parsed = {
            status: 'error',
            text: '',
            runtimeModel: null,
            runtimeEffort: null,
            modelSource: config.configuredModel ? 'config' : 'unknown',
            effortSource: config.effort ? 'config' : 'unknown',
            sessionId: null,
            error: proc.ioError,
            usage: null,
          };
        } else if (truncationError) {
          // Preserve explicit stderr rate-limit classification (e.g. HTTP 429) even when stdout recovery failed.
          const stderrStatus = proc.stderr.trim()
            ? classifyError({
                exitCode: proc.exitCode,
                timedOut: proc.timedOut,
                stdout: '',
                stderr: proc.stderr,
                parsedError: null,
              })
            : 'error';
          const combinedError = proc.stderr.trim()
            ? `${truncationError}; stderr: ${proc.stderr.trim().slice(-300)}`
            : truncationError;
          parsed = {
            status: stderrStatus,
            text: '',
            runtimeModel: null,
            runtimeEffort: null,
            modelSource: config.configuredModel ? 'config' : 'unknown',
            effortSource: config.effort ? 'config' : 'unknown',
            sessionId: null,
            error: combinedError,
            usage: null,
          };
        } else if (agent === 'claude') {
          const settings = readJsonSafe(config.source);
          parsed = parseClaudeOutput({
            stdout: effectiveStdout,
            stderr: proc.stderr,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            settings,
            env: process.env,
          });
        } else if (agent === 'codex') {
          let lastMessageText = '';
          if (fs.existsSync(codexLastPath)) {
            assertSubpathContainedNoSymlink(codexLastPath, roundDir);
            lastMessageText = fs.readFileSync(codexLastPath, 'utf8');
          }
          parsed = parseCodexOutput({
            stdout: effectiveStdout,
            stderr: proc.stderr,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            lastMessageText,
            config,
          });
        } else if (agent === 'agy') {
          parsed = parseAgyOutput({
            stdout: effectiveStdout,
            stderr: proc.stderr,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            config,
          });
        } else {
          // opencode: extract sessionID first, then export session to capture true runtime model/variant.
          const preliminary = parseOpencodeOutput({
            stdout: effectiveStdout,
            stderr: proc.stderr,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            config,
          });
          const exported = preliminary.sessionId ? await fetchOpencodeExport(preliminary.sessionId, cwd) : null;
          parsed = parseOpencodeOutput({
            stdout: effectiveStdout,
            stderr: proc.stderr,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            exportedSession: exported,
            config,
          });
        }

        // Isolate per-reviewer disk write errors so a single ENOSPC never rejects Promise.all
        // or prevents sibling reviewers from finishing and post-run git snapshotting from executing.
        const writeOutErr = tryWriteSecure(outputPath, parsed.text);
        if (writeOutErr) {
          parsed = {
            ...parsed,
            status: 'error',
            error: parsed.error ? `${parsed.error}; ${writeOutErr}` : writeOutErr,
          };
        }

        const hasConfirmedRuntimeModel = parsed.modelSource === 'runtime' && Boolean(parsed.runtimeModel);
        const confirmedRuntimeModel = hasConfirmedRuntimeModel ? parsed.runtimeModel : null;
        const model = confirmedRuntimeModel ?? config.configuredModel ?? 'unknown';
        const modelSource: MetadataSource = hasConfirmedRuntimeModel
          ? 'runtime'
          : config.configuredModel
            ? 'config'
            : 'unknown';

        const hasConfirmedRuntimeEffort = parsed.effortSource === 'runtime' && Boolean(parsed.runtimeEffort);
        const effort = parsed.runtimeEffort ?? config.effort ?? 'default';
        const effortSource: MetadataSource = hasConfirmedRuntimeEffort
          ? 'runtime'
          : parsed.runtimeEffort || config.effort
            ? 'config'
            : 'unknown';

        const bwrapExecEnoent =
          sandboxMode === 'os-bwrap-ro' &&
          proc.exitCode !== 0 &&
          !proc.stdout.trim() &&
          /^bwrap:\s+execvp\b.*No such file or directory/im.test(proc.stderr);

        return {
          record: {
            agent,
            status: parsed.status,
            configuredModel: config.configuredModel,
            runtimeModel: confirmedRuntimeModel,
            model,
            modelSource,
            effort,
            effortSource,
            sandboxMode,
            durationMs: proc.durationMs,
            exitCode: proc.exitCode,
            timedOut: proc.timedOut,
            sessionId: parsed.sessionId,
            outputPath,
            rawStdoutPath,
            rawStderrPath,
            error: parsed.error,
            usage: parsed.usage,
          },
          ioError: Boolean(proc.ioError || writeOutErr),
          spawnErrorCode: proc.spawnErrorCode,
          bwrapExecEnoent,
        };
      } catch (err) {
        return {
          record: makeFailureRecord(
            `Unexpected reviewer error (${agent}): ${err instanceof Error ? err.message : String(err)}`,
            sandboxMode,
          ),
          ioError: true,
          spawnErrorCode: null,
          bwrapExecEnoent: false,
        };
      }
    };

    const maxAttempts = 1 + Math.max(0, maxRetries);
    let firstAttempt: ReviewerAttemptSummary | undefined;
    let lastOutcome = await runSingleReviewerAttempt();
    let attempts = 1;

    while (attempts < maxAttempts) {
      const current = lastOutcome.record;
      if (
        !isRetryableReviewerFailure({
          status: current.status,
          sandboxMode: current.sandboxMode,
          ioError: lastOutcome.ioError,
          spawnErrorCode: lastOutcome.spawnErrorCode,
          bwrapExecEnoent: lastOutcome.bwrapExecEnoent,
        })
      ) {
        break;
      }

      // Fail-closed workspace mutation guard before retrying: never retry if workspace changed.
      const preRetrySnap = captureGitSnapshot(cwd, reviewDir);
      if (!preRetrySnap.isGitRepo || preRetrySnap.error || diffGitSnapshots(snapshot, preRetrySnap).length > 0) {
        break;
      }

      const failedStatus = current.status as Exclude<ReviewerStatus, 'ok'>;
      if (!firstAttempt) {
        firstAttempt = {
          status: failedStatus,
          durationMs: current.durationMs,
          exitCode: current.exitCode,
          sessionId: current.sessionId,
          error: current.error,
        };
      }

      const delayMs = computeRetryDelayMs(failedStatus, retryDelayMs);
      if (delayMs > 0) {
        await sleepMs(delayMs);
        const postDelaySnap = captureGitSnapshot(cwd, reviewDir);
        if (!postDelaySnap.isGitRepo || postDelaySnap.error || diffGitSnapshots(snapshot, postDelaySnap).length > 0) {
          break;
        }
      }

      const backupErr = backupAttemptArtifacts({
        roundDir,
        rawDir,
        filePrefix,
        agent,
        attemptNumber: attempts,
        outputPath,
        rawStdoutPath,
        rawStderrPath,
        codexLastPath,
      });
      if (backupErr) {
        lastOutcome = {
          ...lastOutcome,
          ioError: true,
          record: {
            ...current,
            error: current.error ? `${current.error}; ${backupErr}` : backupErr,
          },
        };
        break;
      }

      attempts += 1;
      lastOutcome = await runSingleReviewerAttempt();
    }

    const retried = attempts > 1;
    const finalRecord = lastOutcome.record;
    const totalDurationMs = retried ? elapsedMs(overallStart) : finalRecord.durationMs;
    const finalError =
      retried && finalRecord.status !== 'ok' && firstAttempt
        ? formatRetriedFailureError({
            attempts,
            firstAttempt,
            finalStatus: finalRecord.status,
            finalExitCode: finalRecord.exitCode,
            finalError: finalRecord.error,
          })
        : finalRecord.error;

    return {
      ...finalRecord,
      durationMs: totalDurationMs,
      error: finalError,
      attempts,
      retried,
      ...(retried && firstAttempt ? { firstAttempt } : {}),
    };
  } catch (err) {
    return makeFailureRecord(
      `Unexpected reviewer error (${agent}): ${err instanceof Error ? err.message : String(err)}`,
      sandboxMode,
    );
  }
}

export function buildGitDiffArgs(options: {
  base: string;
  head?: string | null;
  includeWorkingTree?: boolean;
  scope: ReviewScope;
}): string[] {
  const { base, head = 'HEAD', includeWorkingTree = false, scope } = options;
  const range = includeWorkingTree ? [base] : [`${base}..${head ?? 'HEAD'}`];
  const args = ['diff', ...range, '--'];

  if (scope === 'code') {
    args.push(
      '.',
      ':(exclude,glob)tests/**',
      ':(exclude,glob)**/*.test.*',
      ':(exclude,glob)**/*.spec.*',
      ':(exclude,glob)**/__tests__/**',
    );
  } else if (scope === 'test') {
    args.push(':(glob)tests/**', ':(glob)**/*.test.*', ':(glob)**/*.spec.*', ':(glob)**/__tests__/**');
  } else {
    args.push('.');
  }
  return args;
}

function collectCaseDirs(cwd: string, destCasesDir: string, excludeDir?: string): string[] {
  const copied: string[] = [];
  const skipDirs = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.next', '.venv', 'vendor']);
  const realExclude = excludeDir ? safeRealpath(excludeDir) : null;
  const realDest = safeRealpath(destCasesDir);

  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (skipDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const realFull = safeRealpath(full);
      if (
        (realExclude && isPathInsideOrEqual(realFull, realExclude)) ||
        isPathInsideOrEqual(realFull, realDest)
      ) {
        continue;
      }
      if (/^(?:cases?|testcases?)$/i.test(ent.name)) {
        const rel = path.relative(cwd, full).replace(/[/\\]/g, '__');
        const target = path.join(destCasesDir, rel || ent.name);
        fs.cpSync(full, target, { recursive: true });
        chmodTreeSecure(target);
        copied.push(path.relative(cwd, full));
      } else {
        walk(full, depth + 1);
      }
    }
  };

  walk(cwd, 0);
  return copied;
}

interface ParsedCliArgs {
  command: string;
  flags: Record<string, string | boolean>;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const [command = 'help', ...rest] = argv;
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument "${arg}". Use --flag value syntax.`);
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const key = arg.slice(2, eqIdx);
      const val = arg.slice(eqIdx + 1);
      flags[key] = val;
      continue;
    }
    const key = arg.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }

  return { command, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | null {
  const val = flags[key];
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function getRequiredStringFlag(flags: Record<string, string | boolean>, key: string): string {
  const val = getStringFlag(flags, key);
  if (!val) throw new Error(`Missing required flag --${key}`);
  return val;
}

function getBooleanFlag(flags: Record<string, string | boolean>, key: string): boolean {
  const val = flags[key];
  if (val === undefined) return false;
  if (typeof val === 'boolean') return val;
  const normalized = val.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`Flag --${key} must be a boolean (true/false), got "${val}"`);
}

function getNumberFlag(flags: Record<string, string | boolean>, key: string, fallback: number): number {
  const raw = getStringFlag(flags, key);
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Flag --${key} must be a positive integer, got "${raw}"`);
  }
  return n;
}

function getNonNegativeIntFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback: number,
): number {
  const val = flags[key];
  if (val === undefined) return fallback;
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Flag --${key} must be a non-negative integer, got "${String(val)}"`);
  }
  const raw = val.trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Flag --${key} must be a non-negative integer, got "${raw}"`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Flag --${key} must be a non-negative integer, got "${raw}"`);
  }
  return n;
}

const DEFAULT_TG_SEND_FALLBACK_PATH = '/usr/local/bin/tg-send';
const TG_ALERT_TIMEOUT_MS = 15_000;
const TG_ALERT_MAX_CHARS = 3500;

export function resolveTgAlertConfig(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv = process.env,
): TgAlertConfig {
  let enabled = true;
  const envToggle = env.MULTI_REVIEW_TG_ALERT?.trim().toLowerCase();
  if (envToggle === '0' || envToggle === 'false' || envToggle === 'off' || envToggle === 'no') {
    enabled = false;
  }
  if (flags['tg-alert'] !== undefined) {
    enabled = getBooleanFlag(flags, 'tg-alert');
  }
  if (flags['no-tg-alert'] !== undefined && getBooleanFlag(flags, 'no-tg-alert')) {
    enabled = false;
  }

  const bot = getStringFlag(flags, 'tg-bot') ?? (env.MULTI_REVIEW_TG_BOT?.trim() || null);
  const bin = getStringFlag(flags, 'tg-bin') ?? (env.TG_SEND_BIN?.trim() || null);
  return { enabled, bot, bin };
}

export function parseRepoSlugFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  // Strip credentials if embedded (e.g. https://user:token@github.com/owner/repo.git)
  const sanitized = trimmed.replace(/^(https?:\/\/)[^/\s@]+@/i, '$1');
  // Match SCP-style git@host:owner/repo(.git) or URL-style scheme://host/owner/repo(.git)
  const scpMatch = sanitized.match(/^[^/\s:@]+@[^:\s]+:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/);
  if (scpMatch?.[1]) return scpMatch[1];
  const urlMatch = sanitized.match(/^[a-z][a-z0-9+.-]*:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  if (urlMatch?.[1]) return urlMatch[1];
  return null;
}

function detectRepoContext(cwd: string, repoRoot: string | null): { repoLabel: string; branchLabel: string } {
  let repoLabel = path.basename(repoRoot ?? cwd) || cwd;
  try {
    const remoteUrl = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const slug = parseRepoSlugFromRemoteUrl(remoteUrl);
    if (slug) repoLabel = slug;
  } catch {
    // No origin remote; fall back to directory basename.
  }

  let branchLabel = 'unknown';
  try {
    const branch = execFileSync('git', ['-C', cwd, 'branch', '--show-current'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (branch) {
      branchLabel = branch;
    } else {
      const shortSha = execFileSync('git', ['-C', cwd, 'rev-parse', '--short', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (shortSha) branchLabel = `HEAD@${shortSha}`;
    }
  } catch {
    // Ignore git branch detection failures.
  }

  return { repoLabel, branchLabel };
}

export function buildTgAlertMessage(params: {
  manifest: RunManifest;
  manifestPath: string;
  manifestWriteError: string | null;
  repoLabel: string;
  branchLabel: string;
  hostname?: string | null;
}): string | null {
  const { manifest, manifestPath, manifestWriteError, repoLabel, branchLabel, hostname } = params;
  const failedResults = manifest.results.filter((r) => r.status !== 'ok');
  if (failedResults.length === 0 && !manifest.workspaceMutated && !manifestWriteError) {
    return null;
  }

  const rawHostname = hostname !== undefined && hostname !== null ? hostname : os.hostname();
  const hostLabel = redactSecrets(rawHostname).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim() || 'unknown';
  const phaseLabel = manifest.phase === 'review' ? '盲审' : '质询';
  const totalCount = manifest.requestedReviewers.length;
  let outcome: string;
  if (manifest.workspaceMutated) {
    outcome = '工作区被改动(已中止, exit=3)';
  } else if (manifestWriteError) {
    outcome = 'Manifest 写入失败(exit=1)';
  } else if (!manifest.sufficient) {
    outcome = `阻断中止(${manifest.succeededCount}/${totalCount} 成功, 低于门禁 ${manifest.minRequiredSuccess}, exit=2)`;
  } else {
    outcome = `部分降级(${manifest.succeededCount}/${totalCount} 成功, 继续执行)`;
  }

  const lines: string[] = [
    '🚨 [multi-review-loop 异常报警]',
    `主机: ${hostLabel}`,
    `仓库: ${repoLabel} (分支: ${branchLabel})`,
    `阶段: Round ${manifest.round} ${phaseLabel} | 主控: ${manifest.host ?? 'none'} | 结果: ${outcome}`,
  ];

  if (failedResults.length > 0) {
    lines.push('异常明细:');
    for (const rec of failedResults) {
      const status = rec.status as Exclude<ReviewerStatus, 'ok'>;
      const exitPart = rec.exitCode !== null ? `, exit=${rec.exitCode}` : '';
      const maxDetailLen = rec.retried ? 300 : 240;
      const detail = sanitizeErrorForDisplay(rec.error, status, maxDetailLen);
      lines.push(`- ${rec.agent} [${formatStatusLabel(status)}] (${formatDuration(rec.durationMs)}${exitPart}): ${detail}`);
    }
  }

  if (manifest.workspaceMutated) {
    const shown = manifest.mutatedFiles.slice(0, 10).join(', ');
    const more = manifest.mutatedFiles.length > 10 ? ` (+${manifest.mutatedFiles.length - 10} more)` : '';
    lines.push(`工作区改动: ${shown}${more}`);
  }

  if (manifestWriteError) {
    lines.push(`Manifest 错误: ${redactSecrets(manifestWriteError).slice(0, 240)}`);
  }

  lines.push(`Manifest: ${manifestPath}`);

  const text = lines.join('\n');
  if (text.length <= TG_ALERT_MAX_CHARS) return text;
  return `${text.slice(0, TG_ALERT_MAX_CHARS - 13).trimEnd()}\n…(truncated)`;
}

function resolveTgSendBinary(explicitBin: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  if (explicitBin) {
    if (explicitBin.includes(path.sep)) {
      return fs.existsSync(explicitBin) ? explicitBin : null;
    }
    try {
      return execFileSync('which', [explicitBin], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
    } catch {
      return null;
    }
  }
  try {
    const found = execFileSync('which', ['tg-send'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found) return found;
  } catch {
    // Fall back to standard install path (e.g. systemd environments with minimal PATH).
  }
  if (fs.existsSync(DEFAULT_TG_SEND_FALLBACK_PATH)) {
    return DEFAULT_TG_SEND_FALLBACK_PATH;
  }
  return null;
}

export async function sendTgAlertIfNeeded(params: {
  config: TgAlertConfig;
  manifest: RunManifest;
  manifestPath: string;
  manifestWriteError: string | null;
  cwd: string;
  repoRoot: string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<TgAlertSendResult> {
  const { config, manifest, manifestPath, manifestWriteError, cwd, repoRoot, env = process.env } = params;
  if (!config.enabled) {
    return { attempted: false, sent: false, reason: 'disabled' };
  }

  const { repoLabel, branchLabel } = detectRepoContext(cwd, repoRoot);
  const message = buildTgAlertMessage({
    manifest,
    manifestPath,
    manifestWriteError,
    repoLabel,
    branchLabel,
  });
  if (!message) {
    return { attempted: false, sent: false, reason: 'no_errors' };
  }

  const binPath = resolveTgSendBinary(config.bin, env);
  if (!binPath) {
    console.error('WARNING: tg-send binary not found; skipping Telegram alert');
    return { attempted: false, sent: false, reason: 'binary_not_found' };
  }

  const args = config.bot ? ['-b', config.bot, message] : [message];
  try {
    await execFileAsync(binPath, args, {
      env,
      timeout: TG_ALERT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    return { attempted: true, sent: true, reason: 'ok' };
  } catch (err) {
    const stderr = (err as { stderr?: string | Buffer }).stderr?.toString('utf8')?.trim() ?? '';
    const errMsg = stderr || (err instanceof Error ? err.message : String(err));
    console.error(`WARNING: Failed to send Telegram alert via ${binPath}: ${redactSecrets(errMsg).slice(0, 300)}`);
    return { attempted: true, sent: false, reason: redactSecrets(errMsg).slice(0, 300) };
  }
}

function printHelp(): void {
  console.log(`multi-review-loop review-runner (skill v${readSkillVersion()})
Usage: node --experimental-strip-types --no-warnings review-runner.ts <command> [options]

Commands:
  detect   --host <agent> [--reviewers <csv>] [--allow-self]
  prepare  --review-dir <dir> --base <ref> [--head <ref>] [--include-working-tree] [--scope both|test|code] [--cwd <dir>]
  review   --review-dir <dir> --round <N> --prompt-file <path> (--host <agent> | --reviewers <csv>) [--allow-self] [--allow-unsafe-readonly] [--timeout-sec 2400] [--max-retries 1] [--retry-delay-ms 3000] [--no-tg-alert] [--tg-bot <name>] [--cwd <dir>]
  verify   --review-dir <dir> --round <N> --prompts-dir <dir> [--host <agent>] [--min-success <N>] [--allow-unsafe-readonly] [--timeout-sec 2400] [--max-retries 1] [--retry-delay-ms 3000] [--no-tg-alert] [--tg-bot <name>] [--cwd <dir>]
  timing   --review-dir <dir>

Exit codes:
  0  Success (including partial 2/3 success when >=2 reviewers succeeded)
  1  Usage or runtime error
  2  Insufficient successful reviewers (<2 for multi-agent review, or <1 for single-agent review)
  3  Workspace mutation detected (a reviewer modified repository files)`);
}

function verifyGitCommit(cwd: string, rev: string, label: string): string {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (err) {
    const stderr = (err as { stderr?: string | Buffer }).stderr?.toString('utf8')?.trim() ?? '';
    throw new Error(`Invalid --${label} revision "${rev}": ${stderr || String(err)}`);
  }
}

async function handleDetect(flags: Record<string, string | boolean>): Promise<number> {
  const hostRaw = getStringFlag(flags, 'host');
  const reviewersRaw = getStringFlag(flags, 'reviewers');
  const allowSelf = getBooleanFlag(flags, 'allow-self');

  let host: AgentKind | null = null;
  if (hostRaw) {
    if (!isAgentKind(hostRaw)) {
      throw new Error(`Unsupported --host "${hostRaw}". Expected one of: ${ALL_AGENTS.join(', ')}`);
    }
    host = hostRaw;
  }

  const explicitReviewers = reviewersRaw ? parseAgentList(reviewersRaw) : null;
  const selection =
    host || explicitReviewers
      ? selectReviewers({ host, reviewers: explicitReviewers, allowSelf })
      : { reviewers: [...ALL_AGENTS], minRequiredSuccess: 2 };

  const agents: Record<string, AgentConfigInfo> = {};
  for (const agent of ALL_AGENTS) {
    const info = detectAgentConfig(agent);
    info.available = isCommandAvailable(agent);
    agents[agent] = info;
  }

  console.log(
    JSON.stringify(
      {
        skillVersion: readSkillVersion(),
        host,
        selectedReviewers: selection.reviewers,
        minRequiredSuccess: selection.minRequiredSuccess,
        osReadOnlySandboxAvailable: isBwrapUsable(),
        agents,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function handlePrepare(flags: Record<string, string | boolean>): Promise<number> {
  const reviewDir = path.resolve(getRequiredStringFlag(flags, 'review-dir'));
  const base = getRequiredStringFlag(flags, 'base');
  const head = getStringFlag(flags, 'head') ?? 'HEAD';
  const includeWorkingTree = getBooleanFlag(flags, 'include-working-tree');
  const scopeRaw = getStringFlag(flags, 'scope') ?? 'both';
  const cwd = path.resolve(getStringFlag(flags, 'cwd') ?? process.cwd());

  if (!isReviewScope(scopeRaw)) {
    throw new Error(`Invalid --scope "${scopeRaw}". Expected: both, test, code`);
  }

  const baseSha = verifyGitCommit(cwd, base, 'base');
  const verifiedHeadSha = includeWorkingTree ? verifyGitCommit(cwd, 'HEAD', 'head') : verifyGitCommit(cwd, head, 'head');

  let repoRoot: string | null = null;
  try {
    repoRoot = safeRealpath(
      execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
  } catch {
    repoRoot = null;
  }

  ensureOwnedReviewDir({ reviewDir, repoRoot, requireOwnership: true });
  const casesDir = path.join(reviewDir, 'cases');
  if (scopeRaw !== 'code') {
    assertSubpathContainedNoSymlink(casesDir, reviewDir);
    fs.rmSync(casesDir, { recursive: true, force: true });
    ensureSecureDir(casesDir);
  }

  const diffArgs = buildGitDiffArgs({
    base: baseSha,
    head: verifiedHeadSha,
    includeWorkingTree,
    scope: scopeRaw,
  });
  const diffText = execFileSync('git', ['-C', cwd, ...diffArgs], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });

  const diffPath = path.join(reviewDir, 'input.diff');
  assertSubpathContainedNoSymlink(diffPath, reviewDir);
  writeSecureFile(diffPath, diffText);

  const headSha = includeWorkingTree ? `${verifiedHeadSha}+dirty` : verifiedHeadSha;

  const copiedCaseDirs = scopeRaw === 'code' ? [] : collectCaseDirs(cwd, casesDir, reviewDir);
  const diffLines = diffText ? diffText.split(/\r?\n/).length : 0;
  const untrackedFiles = includeWorkingTree
    ? execFileSync('git', ['-C', cwd, 'ls-files', '--others', '--exclude-standard'], {
        encoding: 'utf8',
      })
        .split(/\r?\n/)
        .filter(Boolean)
    : [];

  console.log(
    JSON.stringify(
      {
        skillVersion: readSkillVersion(),
        reviewDir,
        diffPath,
        casesDir,
        scope: scopeRaw,
        baseSha,
        headSha,
        diffBytes: Buffer.byteLength(diffText, 'utf8'),
        diffLines,
        largeDiffWarning: diffLines > 3000,
        copiedCaseDirs,
        untrackedFiles,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function handleReview(flags: Record<string, string | boolean>): Promise<number> {
  const reviewDir = path.resolve(getRequiredStringFlag(flags, 'review-dir'));
  const round = getNumberFlag(flags, 'round', 1);
  const promptFile = path.resolve(getRequiredStringFlag(flags, 'prompt-file'));
  const hostRaw = getStringFlag(flags, 'host');
  const reviewersRaw = getStringFlag(flags, 'reviewers');
  const allowSelf = getBooleanFlag(flags, 'allow-self');
  const allowUnsafeReadonly = getBooleanFlag(flags, 'allow-unsafe-readonly');
  const timeoutSec = getNumberFlag(flags, 'timeout-sec', DEFAULT_TIMEOUT_SEC);
  const maxRetries = getNonNegativeIntFlag(flags, 'max-retries', DEFAULT_MAX_RETRIES);
  const retryDelayMs = getNonNegativeIntFlag(flags, 'retry-delay-ms', DEFAULT_RETRY_DELAY_MS);
  const cwd = path.resolve(getStringFlag(flags, 'cwd') ?? process.cwd());
  const tgAlertConfig = resolveTgAlertConfig(flags);

  let host: AgentKind | null = null;
  if (hostRaw) {
    if (!isAgentKind(hostRaw)) {
      throw new Error(`Unsupported --host "${hostRaw}". Expected one of: ${ALL_AGENTS.join(', ')}`);
    }
    host = hostRaw;
  }

  const explicitReviewers = reviewersRaw ? parseAgentList(reviewersRaw) : null;
  const { reviewers, minRequiredSuccess } = selectReviewers({
    host,
    reviewers: explicitReviewers,
    allowSelf,
  });

  const prompt = fs.readFileSync(promptFile, 'utf8');
  if (!prompt.trim()) {
    throw new Error(`Prompt file is empty: ${promptFile}`);
  }

  const beforeSnap = captureGitSnapshot(cwd, reviewDir);
  if (!beforeSnap.isGitRepo || beforeSnap.error) {
    throw new Error(
      `Cannot establish pre-review git workspace snapshot in ${cwd}: ${beforeSnap.error ?? 'not a git repository'}`,
    );
  }

  const roundDir = path.join(reviewDir, `round-${round}`);
  ensureOwnedRoundDir({ reviewDir, roundDir, repoRoot: beforeSnap.repoRoot });

  const bwrapAvailable = isBwrapUsable();
  if (!bwrapAvailable && reviewers.some((a) => a === 'agy' || a === 'opencode')) {
    console.error(
      allowUnsafeReadonly
        ? 'WARNING: bwrap OS read-only sandbox unavailable; proceeding with CLI flags + git snapshot guard (--allow-unsafe-readonly).'
        : 'WARNING: bwrap OS read-only sandbox unavailable; agy/opencode will be marked unavailable unless --allow-unsafe-readonly is set.',
    );
  }

  const startedAt = new Date().toISOString();
  const startMark = performance.now();

  const results = await Promise.all(
    reviewers.map((agent) =>
      runSingleReviewer({
        agent,
        prompt,
        reviewDir,
        roundDir,
        filePrefix: 'blind',
        cwd,
        timeoutSec,
        maxRetries,
        retryDelayMs,
        snapshot: beforeSnap,
        bwrapAvailable,
        allowUnsafeReadonly,
      }),
    ),
  );

  const durationMs = elapsedMs(startMark);
  const finishedAt = new Date().toISOString();
  const afterSnap = captureGitSnapshot(cwd, reviewDir);
  const mutatedFiles = diffGitSnapshots(beforeSnap, afterSnap);
  const workspaceMutated = mutatedFiles.length > 0;

  const succeededCount = results.filter((r) => r.status === 'ok').length;
  const failedCount = results.length - succeededCount;
  const sufficient = succeededCount >= minRequiredSuccess;
  const partial = failedCount > 0 && sufficient;

  const manifest: RunManifest = {
    skillVersion: readSkillVersion(),
    phase: 'review',
    round,
    host,
    requestedReviewers: reviewers,
    minRequiredSuccess,
    succeededCount,
    failedCount,
    partial,
    sufficient,
    osReadOnlySandbox: bwrapAvailable,
    workspaceMutated,
    mutatedFiles,
    startedAt,
    finishedAt,
    durationMs,
    hostConfig: host ? detectAgentConfig(host) : null,
    results,
  };

  const manifestPath = path.join(roundDir, 'blind-manifest.json');
  let manifestWriteError: string | null = null;
  try {
    writeSecureFile(manifestPath, JSON.stringify(manifest, null, 2));
  } catch (err) {
    manifestWriteError = `Failed writing ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`ERROR: ${manifestWriteError}`);
  }

  if (!manifestWriteError) {
    // Clear any stale verify-manifest.json from an earlier run of this same round so
    // `timing` cannot pair the new blind review with an obsolete verification pass.
    const staleVerifyManifestPath = path.join(roundDir, 'verify-manifest.json');
    try {
      let staleVerifyStat: fs.Stats | null = null;
      try {
        staleVerifyStat = fs.lstatSync(staleVerifyManifestPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (staleVerifyStat) {
        assertSubpathContainedNoSymlink(staleVerifyManifestPath, roundDir);
        if (!staleVerifyStat.isFile()) {
          throw new Error(`Stale verify manifest path "${staleVerifyManifestPath}" is not a regular file`);
        }
        fs.rmSync(staleVerifyManifestPath, { force: true });
      }
    } catch (err) {
      manifestWriteError = `Failed clearing stale ${staleVerifyManifestPath}: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`ERROR: ${manifestWriteError}`);
    }
  }

  await sendTgAlertIfNeeded({
    config: tgAlertConfig,
    manifest,
    manifestPath,
    manifestWriteError,
    cwd,
    repoRoot: beforeSnap.repoRoot,
  });

  console.log(JSON.stringify({ manifestPath, manifestWriteError, ...manifest }, null, 2));

  if (workspaceMutated) return 3;
  if (manifestWriteError) return 1;
  if (!sufficient) return 2;
  return 0;
}

async function handleVerify(flags: Record<string, string | boolean>): Promise<number> {
  const reviewDir = path.resolve(getRequiredStringFlag(flags, 'review-dir'));
  const round = getNumberFlag(flags, 'round', 1);
  const promptsDir = path.resolve(getRequiredStringFlag(flags, 'prompts-dir'));
  const hostRaw = getStringFlag(flags, 'host');
  const allowUnsafeReadonly = getBooleanFlag(flags, 'allow-unsafe-readonly');
  const timeoutSec = getNumberFlag(flags, 'timeout-sec', DEFAULT_TIMEOUT_SEC);
  const maxRetries = getNonNegativeIntFlag(flags, 'max-retries', DEFAULT_MAX_RETRIES);
  const retryDelayMs = getNonNegativeIntFlag(flags, 'retry-delay-ms', DEFAULT_RETRY_DELAY_MS);
  const cwd = path.resolve(getStringFlag(flags, 'cwd') ?? process.cwd());
  const tgAlertConfig = resolveTgAlertConfig(flags);

  let host: AgentKind | null = null;
  if (hostRaw) {
    if (!isAgentKind(hostRaw)) {
      throw new Error(`Unsupported --host "${hostRaw}". Expected one of: ${ALL_AGENTS.join(', ')}`);
    }
    host = hostRaw;
  }

  const entries = fs.readdirSync(promptsDir, { withFileTypes: true });
  const jobs: Array<{ agent: AgentKind; prompt: string }> = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.txt')) continue;
    const baseName = ent.name.slice(0, -4).toLowerCase();
    if (!isAgentKind(baseName)) {
      throw new Error(
        `Unknown verify prompt file "${ent.name}" in ${promptsDir}. Expected <agent>.txt where agent is one of: ${ALL_AGENTS.join(', ')}`,
      );
    }
    const promptPath = path.join(promptsDir, ent.name);
    if (host && baseName === host) {
      throw new Error(`Refusing verify prompt for host agent "${host}" (${promptPath})`);
    }
    const prompt = fs.readFileSync(promptPath, 'utf8');
    if (prompt.trim()) {
      jobs.push({ agent: baseName, prompt });
    }
  }
  jobs.sort((a, b) => ALL_AGENTS.indexOf(a.agent) - ALL_AGENTS.indexOf(b.agent));

  if (jobs.length === 0) {
    throw new Error(`No non-empty <agent>.txt verify prompt files found in ${promptsDir}`);
  }

  // Verify runs only for reviewers that had missed findings; default min success is 1
  // (individual verify failures are recorded in the table without discarding Step 1 reports).
  const minRequiredSuccess = flags['min-success']
    ? getNumberFlag(flags, 'min-success', 1)
    : 1;

  const beforeSnap = captureGitSnapshot(cwd, reviewDir);
  if (!beforeSnap.isGitRepo || beforeSnap.error) {
    throw new Error(
      `Cannot establish pre-verify git workspace snapshot in ${cwd}: ${beforeSnap.error ?? 'not a git repository'}`,
    );
  }

  const roundDir = path.join(reviewDir, `round-${round}`);
  ensureOwnedRoundDir({ reviewDir, roundDir, repoRoot: beforeSnap.repoRoot });

  const bwrapAvailable = isBwrapUsable();
  if (!bwrapAvailable && jobs.some((j) => j.agent === 'agy' || j.agent === 'opencode')) {
    console.error(
      allowUnsafeReadonly
        ? 'WARNING: bwrap OS read-only sandbox unavailable; proceeding with CLI flags + git snapshot guard (--allow-unsafe-readonly).'
        : 'WARNING: bwrap OS read-only sandbox unavailable; agy/opencode will be marked unavailable unless --allow-unsafe-readonly is set.',
    );
  }

  const startedAt = new Date().toISOString();
  const startMark = performance.now();

  const results = await Promise.all(
    jobs.map((job) =>
      runSingleReviewer({
        agent: job.agent,
        prompt: job.prompt,
        reviewDir,
        roundDir,
        filePrefix: 'verify',
        cwd,
        timeoutSec,
        maxRetries,
        retryDelayMs,
        snapshot: beforeSnap,
        bwrapAvailable,
        allowUnsafeReadonly,
      }),
    ),
  );

  const durationMs = elapsedMs(startMark);
  const finishedAt = new Date().toISOString();
  const afterSnap = captureGitSnapshot(cwd, reviewDir);
  const mutatedFiles = diffGitSnapshots(beforeSnap, afterSnap);
  const workspaceMutated = mutatedFiles.length > 0;

  const succeededCount = results.filter((r) => r.status === 'ok').length;
  const failedCount = results.length - succeededCount;
  const sufficient = succeededCount >= minRequiredSuccess;
  const partial = failedCount > 0 && sufficient;

  const manifest: RunManifest = {
    skillVersion: readSkillVersion(),
    phase: 'verify',
    round,
    host,
    requestedReviewers: jobs.map((j) => j.agent),
    minRequiredSuccess,
    succeededCount,
    failedCount,
    partial,
    sufficient,
    osReadOnlySandbox: bwrapAvailable,
    workspaceMutated,
    mutatedFiles,
    startedAt,
    finishedAt,
    durationMs,
    hostConfig: host ? detectAgentConfig(host) : null,
    results,
  };

  const manifestPath = path.join(roundDir, 'verify-manifest.json');
  let manifestWriteError: string | null = null;
  try {
    writeSecureFile(manifestPath, JSON.stringify(manifest, null, 2));
  } catch (err) {
    manifestWriteError = `Failed writing ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`ERROR: ${manifestWriteError}`);
  }

  await sendTgAlertIfNeeded({
    config: tgAlertConfig,
    manifest,
    manifestPath,
    manifestWriteError,
    cwd,
    repoRoot: beforeSnap.repoRoot,
  });

  console.log(JSON.stringify({ manifestPath, manifestWriteError, ...manifest }, null, 2));

  if (workspaceMutated) return 3;
  if (manifestWriteError) return 1;
  if (!sufficient) return 2;
  return 0;
}

function parsePhaseManifest(params: {
  manifestPath: string;
  reviewDir: string;
  expectedRound: number;
  expectedPhase: 'review' | 'verify';
}): TimingPhaseSummary {
  const { manifestPath, reviewDir, expectedRound, expectedPhase } = params;
  assertSubpathContainedNoSymlink(manifestPath, reviewDir);
  const st = fs.lstatSync(manifestPath);
  if (!st.isFile()) {
    throw new Error(`Manifest path "${manifestPath}" is not a regular file`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Failed to parse manifest "${manifestPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Manifest "${manifestPath}" must be a JSON object`);
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.phase !== undefined && obj.phase !== expectedPhase) {
    throw new Error(
      `Manifest "${manifestPath}" has unexpected phase "${String(obj.phase)}" (expected "${expectedPhase}")`,
    );
  }
  if (obj.round !== undefined && obj.round !== expectedRound) {
    throw new Error(
      `Manifest "${manifestPath}" has unexpected round "${String(obj.round)}" (expected ${expectedRound})`,
    );
  }
  if (!Array.isArray(obj.results)) {
    throw new Error(`Manifest "${manifestPath}" is missing required "results" array`);
  }

  const results: TimingAgentStepRecord[] = [];
  for (let i = 0; i < obj.results.length; i++) {
    const rawRec = obj.results[i];
    if (!rawRec || typeof rawRec !== 'object' || Array.isArray(rawRec)) {
      throw new Error(`Manifest "${manifestPath}" results[${i}] must be an object`);
    }
    const rec = rawRec as Record<string, unknown>;
    if (typeof rec.agent !== 'string' || !isAgentKind(rec.agent)) {
      throw new Error(`Manifest "${manifestPath}" results[${i}] has invalid agent "${String(rec.agent)}"`);
    }
    if (!isReviewerStatus(rec.status)) {
      throw new Error(`Manifest "${manifestPath}" results[${i}] has invalid status "${String(rec.status)}"`);
    }
    if (typeof rec.durationMs !== 'number' || !Number.isFinite(rec.durationMs) || rec.durationMs < 0) {
      throw new Error(
        `Manifest "${manifestPath}" results[${i}] has invalid durationMs "${String(rec.durationMs)}"`,
      );
    }
    const durationMs = Math.round(rec.durationMs);
    const exitCode =
      typeof rec.exitCode === 'number' && Number.isInteger(rec.exitCode) ? rec.exitCode : null;
    const sessionId =
      typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : null;
    const error =
      typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : null;
    let attempts: number | undefined;
    if (rec.attempts !== undefined) {
      if (typeof rec.attempts !== 'number' || !Number.isInteger(rec.attempts) || rec.attempts < 1) {
        throw new Error(
          `Manifest "${manifestPath}" results[${i}] has invalid attempts "${String(rec.attempts)}"`,
        );
      }
      attempts = rec.attempts;
    }
    let retried: boolean | undefined;
    if (rec.retried !== undefined) {
      if (typeof rec.retried !== 'boolean') {
        throw new Error(
          `Manifest "${manifestPath}" results[${i}] has invalid retried "${String(rec.retried)}"`,
        );
      }
      retried = rec.retried;
    }
    const effectiveRetried = retried === true || (attempts !== undefined && attempts > 1);
    results.push({
      agent: rec.agent,
      status: rec.status,
      durationMs,
      duration: formatDuration(durationMs),
      exitCode,
      sessionId,
      error,
      ...(attempts !== undefined ? { attempts } : {}),
      ...(retried !== undefined || effectiveRetried ? { retried: effectiveRetried } : {}),
    });
  }

  const startedAt = typeof obj.startedAt === 'string' && obj.startedAt.trim() ? obj.startedAt.trim() : null;
  const finishedAt = typeof obj.finishedAt === 'string' && obj.finishedAt.trim() ? obj.finishedAt.trim() : null;

  let durationMs: number;
  if (obj.durationMs !== undefined) {
    if (typeof obj.durationMs !== 'number' || !Number.isFinite(obj.durationMs) || obj.durationMs < 0) {
      throw new Error(`Manifest "${manifestPath}" has invalid top-level durationMs "${String(obj.durationMs)}"`);
    }
    durationMs = Math.round(obj.durationMs);
  } else {
    const startMs = startedAt ? Date.parse(startedAt) : Number.NaN;
    const finishMs = finishedAt ? Date.parse(finishedAt) : Number.NaN;
    if (Number.isFinite(startMs) && Number.isFinite(finishMs) && finishMs >= startMs) {
      durationMs = Math.round(finishMs - startMs);
    } else {
      durationMs = results.reduce((max, r) => Math.max(max, r.durationMs), 0);
    }
  }

  const duration = formatDuration(durationMs);
  const phaseLabel = expectedPhase === 'review' ? '盲审' : '质询';
  const details = results
    .map((r) => {
      const retryCount = r.retried ? Math.max(1, (r.attempts ?? 2) - 1) : 0;
      const retrySuffix = retryCount > 0 ? ` (retry ${retryCount})` : '';
      return `\`${r.agent}\` \`${r.duration}${formatStatusSuffix(r.status)}${retrySuffix}\``;
    })
    .join(' · ');
  const markdown = details ? `${phaseLabel} \`${duration}\`（${details}）` : `${phaseLabel} \`${duration}\``;

  return {
    durationMs,
    duration,
    startedAt,
    finishedAt,
    results,
    markdown,
  };
}

export function summarizeReviewTiming(reviewDir: string): ReviewTimingSummary {
  const resolvedDir = path.resolve(reviewDir);
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(resolvedDir);
  } catch (err) {
    throw new Error(
      `Cannot read --review-dir "${resolvedDir}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`--review-dir "${resolvedDir}" must be a non-symlink directory`);
  }

  const roundCandidates: Array<{ round: number; name: string }> = [];
  for (const ent of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
    const match = ent.name.match(/^round-([1-9]\d*)$/);
    if (!match) continue;
    const roundPath = path.join(resolvedDir, ent.name);
    assertSubpathContainedNoSymlink(roundPath, resolvedDir);
    if (!ent.isDirectory()) {
      throw new Error(`Round entry "${roundPath}" is not a directory`);
    }
    roundCandidates.push({ round: Number(match[1]), name: ent.name });
  }
  roundCandidates.sort((a, b) => a.round - b.round);

  const rounds: RoundTimingSummary[] = [];
  const agentOrder: AgentKind[] = [];
  const agentMap = new Map<
    AgentKind,
    {
      blindMs: number;
      verifyMs: number;
      blindCount: number;
      verifyCount: number;
      okCount: number;
      failCount: number;
    }
  >();

  const recordAgent = (rec: TimingAgentStepRecord, phase: 'review' | 'verify') => {
    let acc = agentMap.get(rec.agent);
    if (!acc) {
      acc = { blindMs: 0, verifyMs: 0, blindCount: 0, verifyCount: 0, okCount: 0, failCount: 0 };
      agentMap.set(rec.agent, acc);
      agentOrder.push(rec.agent);
    }
    if (phase === 'review') {
      acc.blindMs += rec.durationMs;
      acc.blindCount += 1;
    } else {
      acc.verifyMs += rec.durationMs;
      acc.verifyCount += 1;
    }
    if (rec.status === 'ok') {
      acc.okCount += 1;
    } else {
      acc.failCount += 1;
    }
  };

  for (const cand of roundCandidates) {
    const roundDir = path.join(resolvedDir, cand.name);
    const blindPath = path.join(roundDir, 'blind-manifest.json');
    const verifyPath = path.join(roundDir, 'verify-manifest.json');

    const hasBlind = (() => {
      try {
        fs.lstatSync(blindPath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    })();
    const hasVerify = (() => {
      try {
        fs.lstatSync(verifyPath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    })();

    if (!hasBlind && !hasVerify) continue;

    const blind = hasBlind
      ? parsePhaseManifest({
          manifestPath: blindPath,
          reviewDir: resolvedDir,
          expectedRound: cand.round,
          expectedPhase: 'review',
        })
      : null;
    const verify = hasVerify
      ? parsePhaseManifest({
          manifestPath: verifyPath,
          reviewDir: resolvedDir,
          expectedRound: cand.round,
          expectedPhase: 'verify',
        })
      : null;

    if (blind) {
      for (const rec of blind.results) recordAgent(rec, 'review');
    }
    if (verify) {
      for (const rec of verify.results) recordAgent(rec, 'verify');
    }

    const roundErrors: ReviewErrorRecord[] = [];
    const collectPhaseErrors = (phaseSummary: TimingPhaseSummary | null, phase: 'review' | 'verify') => {
      if (!phaseSummary) return;
      const phaseLabel = phase === 'review' ? '盲审' : '质询';
      for (const rec of phaseSummary.results) {
        if (rec.status === 'ok') continue;
        roundErrors.push({
          round: cand.round,
          phase,
          phaseLabel,
          agent: rec.agent,
          status: rec.status,
          durationMs: rec.durationMs,
          duration: rec.duration,
          exitCode: rec.exitCode,
          sessionId: rec.sessionId,
          error: sanitizeErrorForDisplay(rec.error, rec.status),
        });
      }
    };
    collectPhaseErrors(blind, 'review');
    collectPhaseErrors(verify, 'verify');

    const wallClockMs = (blind?.durationMs ?? 0) + (verify?.durationMs ?? 0);
    const parts = [blind?.markdown, verify?.markdown].filter((p): p is string => Boolean(p));
    rounds.push({
      round: cand.round,
      blind,
      verify,
      wallClockMs,
      wallClock: formatDuration(wallClockMs),
      markdownLine: `- **本轮用时**：${parts.join('｜')}`,
      errors: roundErrors,
      errorsMarkdown: formatErrorsMarkdown(roundErrors, '#### 本轮异常明细', false),
    });
  }

  if (rounds.length === 0) {
    throw new Error(`No review/verify manifest files found under "${resolvedDir}"`);
  }

  const allErrors = rounds.flatMap((r) => r.errors);
  const errorsMarkdown = formatErrorsMarkdown(allErrors, '### 审查异常明细', true);

  const totalWallClockMs = rounds.reduce((sum, r) => sum + r.wallClockMs, 0);
  const totalWallClock = formatDuration(totalWallClockMs);

  const agents: AgentTimingTotals[] = agentOrder.map((agent) => {
    const acc = agentMap.get(agent)!;
    const totalMs = acc.blindMs + acc.verifyMs;
    return {
      agent,
      totalMs,
      total: formatDuration(totalMs),
      blindMs: acc.blindMs,
      blind: formatDuration(acc.blindMs),
      verifyMs: acc.verifyMs,
      verify: formatDuration(acc.verifyMs),
      blindCount: acc.blindCount,
      verifyCount: acc.verifyCount,
      okCount: acc.okCount,
      failCount: acc.failCount,
    };
  });

  const agentParts = agents
    .map((a) =>
      a.failCount > 0
        ? `\`${a.agent}\` \`${a.total}\` (含${a.failCount}次异常)`
        : `\`${a.agent}\` \`${a.total}\``,
    )
    .join(' · ');
  const summaryLine = agentParts
    ? `- **审查用时**：外部墙钟合计 \`${totalWallClock}\`（各 Agent 累计：${agentParts}）`
    : `- **审查用时**：外部墙钟合计 \`${totalWallClock}\``;

  return {
    skillVersion: readSkillVersion(),
    reviewDir: resolvedDir,
    roundCount: rounds.length,
    totalWallClockMs,
    totalWallClock,
    agents,
    rounds,
    summaryLine,
    errors: allErrors,
    errorsMarkdown,
  };
}

async function handleTiming(flags: Record<string, string | boolean>): Promise<number> {
  const reviewDir = path.resolve(getRequiredStringFlag(flags, 'review-dir'));
  const summary = summarizeReviewTiming(reviewDir);
  console.log(JSON.stringify(summary, null, 2));
  return 0;
}

async function main(): Promise<void> {
  try {
    const { command, flags } = parseCliArgs(process.argv.slice(2));
    if (command === 'help' || command === '--help' || command === '-h' || getBooleanFlag(flags, 'help')) {
      printHelp();
      process.exit(0);
    }

    let code = 0;
    if (command === 'detect') {
      code = await handleDetect(flags);
    } else if (command === 'prepare') {
      code = await handlePrepare(flags);
    } else if (command === 'review') {
      code = await handleReview(flags);
    } else if (command === 'verify') {
      code = await handleVerify(flags);
    } else if (command === 'timing') {
      code = await handleTiming(flags);
    } else {
      throw new Error(`Unknown command "${command}". Run with --help for usage.`);
    }
    process.exit(code);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`ERROR: ${msg}`);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url));

if (isMain) {
  void main();
}
