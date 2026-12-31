import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_TIMEOUT_SEC,
  RATE_LIMIT_MIN_RETRY_DELAY_MS,
  buildGitDiffArgs,
  buildInvocation,
  buildReviewerEnv,
  buildTgAlertMessage,
  captureGitSnapshot,
  classifyError,
  computeRetryDelayMs,
  detectAgentConfig,
  diffGitSnapshots,
  extractOpencodeModelFromExport,
  formatDuration,
  formatInlineCode,
  formatRetriedFailureError,
  isBwrapUsable,
  isRetryableReviewerFailure,
  isTerminalOpencodeFinishReason,
  parseAgyModelAndEffort,
  parseAgyOutput,
  parseAgentList,
  parseClaudeOutput,
  parseCliArgs,
  parseCodexOutput,
  parseOpencodeOutput,
  parseRepoSlugFromRemoteUrl,
  parseSkillVersion,
  parseTopLevelTomlStrings,
  readSkillVersion,
  redactSecrets,
  resolveClaudeEffort,
  resolveTgAlertConfig,
  sanitizeErrorForDisplay,
  sanitizePromptArg,
  selectReviewers,
  summarizeReviewTiming,
  wrapWithOsReadOnlySandbox,
} from './review-runner.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.join(SCRIPT_DIR, 'review-runner.ts');

function cleanTestEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith('GIT_')) continue;
    if (k.startsWith('FAKE_')) continue;
    if (k.startsWith('MULTI_REVIEW_TG_')) continue;
    if (
      k === 'CODEX_HOME' ||
      k === 'ANTHROPIC_MODEL' ||
      k === 'CLAUDE_EFFORT' ||
      k === 'TG_SEND_BIN' ||
      k === 'OPENCODE_CONFIG_CONTENT'
    ) {
      continue;
    }
    env[k] = v;
  }
  // Keep default tests isolated from real Telegram notifications unless a test explicitly enables it.
  return { ...env, MULTI_REVIEW_TG_ALERT: '0', ...overrides };
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initTempGitRepo(t: TestContext): string {
  const dir = makeTempDir(t, 'mrl-git-');
  const gitEnv = cleanTestEnv();
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'tests', 'app.test.ts'), 'export const t = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function runRunnerCli(
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', RUNNER_PATH, ...args],
    {
      cwd: opts?.cwd ?? process.cwd(),
      env: opts?.env ?? cleanTestEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return {
    exitCode: typeof res.status === 'number' ? res.status : 1,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
  };
}

test('parseSkillVersion and readSkillVersion parse SKILL.md metadata.version cleanly', (t) => {
  assert.equal(
    parseSkillVersion('---\nname: multi-review-loop\nmetadata:\n  version: "1.2.3"\n---\n# Body\nversion: "9.9.9"\n'),
    '1.2.3',
  );
  assert.equal(
    parseSkillVersion("\uFEFF---\r\nname: demo\r\nmetadata: # meta block\r\n  author: team\r\n  nested:\r\n    version: '8.8.8'\r\n  version: '2.0.1' # release\r\n---\r\n"),
    '2.0.1',
  );
  assert.equal(
    parseSkillVersion('---\nname: demo\nmetadata:\n  version: 0.9.0-beta.1 # prerelease\n---\n'),
    '0.9.0-beta.1',
  );
  assert.equal(parseSkillVersion('---\nname: demo\nversion: "1.0.0"\n---\n'), '1.0.0');
  assert.equal(
    parseSkillVersion('---\nname: demo\nmetadata:\n  nested:\n    version: "9.9.9"\n---\n'),
    null,
  );
  assert.equal(parseSkillVersion('# No frontmatter\nversion: "1.0.0"\n'), null);
  assert.equal(parseSkillVersion('---\nname: demo\nmetadata:\n  version: ""\n---\n'), null);

  const missingDir = makeTempDir(t, 'mrl-ver-');
  assert.equal(readSkillVersion(path.join(missingDir, 'SKILL.md')), 'unknown');

  const liveVersion = readSkillVersion();
  assert.match(liveVersion, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
  const liveSkillMd = fs.readFileSync(path.resolve(SCRIPT_DIR, '..', 'SKILL.md'), 'utf8');
  assert.equal(parseSkillVersion(liveSkillMd), liveVersion);
});

test('selectReviewers picks the other 3 agents for every host and requires >=2 successes', () => {
  assert.deepEqual(selectReviewers({ host: 'claude' }), {
    reviewers: ['codex', 'agy', 'opencode'],
    minRequiredSuccess: 2,
  });
  assert.deepEqual(selectReviewers({ host: 'codex' }), {
    reviewers: ['claude', 'agy', 'opencode'],
    minRequiredSuccess: 2,
  });
  assert.deepEqual(selectReviewers({ host: 'agy' }), {
    reviewers: ['claude', 'codex', 'opencode'],
    minRequiredSuccess: 2,
  });
  assert.deepEqual(selectReviewers({ host: 'opencode' }), {
    reviewers: ['claude', 'codex', 'agy'],
    minRequiredSuccess: 2,
  });
});

test('selectReviewers sets minRequiredSuccess=1 only for explicit single-model review', () => {
  assert.deepEqual(selectReviewers({ reviewers: ['codex'] }), {
    reviewers: ['codex'],
    minRequiredSuccess: 1,
  });
  assert.deepEqual(selectReviewers({ host: 'claude', reviewers: ['codex', 'agy'] }), {
    reviewers: ['codex', 'agy'],
    minRequiredSuccess: 2,
  });
});

test('selectReviewers blocks self-review unless --allow-self', () => {
  assert.throws(() => selectReviewers({ host: 'claude', reviewers: ['claude', 'codex'] }), /Refusing self-review/);
  assert.deepEqual(selectReviewers({ host: 'claude', reviewers: ['claude', 'codex'], allowSelf: true }), {
    reviewers: ['claude', 'codex'],
    minRequiredSuccess: 2,
  });
  assert.throws(() => selectReviewers({}), /Either --host/);
});

test('parseAgentList deduplicates and validates agent names', () => {
  assert.deepEqual(parseAgentList('codex, Claude, codex'), ['codex', 'claude']);
  assert.throws(() => parseAgentList('codex,unknown'), /Unsupported agent/);
  assert.throws(() => parseAgentList(' , '), /cannot be empty/);
});

test('parseTopLevelTomlStrings reads only top-level keys and handles comments/quotes', () => {
  const toml = `
# top comment
model = "gpt-6.3-astra" # inline comment
model_reasoning_effort = 'xhigh'
hash_val = "foo#bar"

[profiles.fast]
model = "should-ignore"
model_reasoning_effort = "low"
`;
  const kv = parseTopLevelTomlStrings(toml);
  assert.equal(kv.model, 'gpt-6.3-astra');
  assert.equal(kv.model_reasoning_effort, 'xhigh');
  assert.equal(kv.hash_val, 'foo#bar');
});

test('parseAgyModelAndEffort splits model name and effort suffix', () => {
  assert.deepEqual(parseAgyModelAndEffort('Gemini 4 Neon (XHigh)'), {
    model: 'Gemini 4 Neon',
    effort: 'xhigh',
  });
  assert.deepEqual(parseAgyModelAndEffort('Gemini 4 Pro (Medium)'), {
    model: 'Gemini 4 Pro',
    effort: 'medium',
  });
  assert.deepEqual(parseAgyModelAndEffort('Gemini 4 (Experimental)'), {
    model: 'Gemini 4 (Experimental)',
    effort: null,
  });
  assert.deepEqual(parseAgyModelAndEffort(null), { model: null, effort: null });
});

test('detectAgentConfig reads all 4 agent configs from isolated homeDir', (t) => {
  const home = makeTempDir(t, 'mrl-home-');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.codex', 'config.toml'),
    'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "xhigh"\n',
  );

  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({
      model: 'fable',
      effortLevel: 'xhigh',
      modelSettings: { 'claude-fable-5-2': { effortLevel: 'high' } },
    }),
  );

  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }),
  );

  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.config', 'opencode', 'opencode.json'),
    JSON.stringify({ model: 'provider/custom-model', variant: 'max' }),
  );

  const env = {} as NodeJS.ProcessEnv;
  const codexCfg = detectAgentConfig('codex', { homeDir: home, env });
  assert.equal(codexCfg.configuredModel, 'gpt-6.3-astra');
  assert.equal(codexCfg.effort, 'xhigh');

  const claudeCfg = detectAgentConfig('claude', { homeDir: home, env });
  assert.equal(claudeCfg.configuredModel, 'fable');
  assert.equal(claudeCfg.effort, 'xhigh');

  const agyCfg = detectAgentConfig('agy', { homeDir: home, env });
  assert.equal(agyCfg.configuredModel, 'Gemini 4 Neon');
  assert.equal(agyCfg.effort, 'xhigh');

  const ocCfg = detectAgentConfig('opencode', { homeDir: home, env });
  assert.equal(ocCfg.configuredModel, 'provider/custom-model');
  assert.equal(ocCfg.effort, 'max');

  assert.equal(
    resolveClaudeEffort(
      { effortLevel: 'low', modelSettings: { 'claude-fable-5-2': { effortLevel: 'high' } } },
      { CLAUDE_EFFORT: 'max' },
      'claude-fable-5-2',
    ),
    'max',
  );
  assert.equal(
    resolveClaudeEffort(
      { effortLevel: 'low', modelSettings: { 'claude-fable-5-2': { effortLevel: 'high' } } },
      {},
      'claude-fable-5-2',
    ),
    'high',
  );
});

test('buildInvocation produces exact read-only argv arrays with zero model/effort overrides', () => {
  const reviewDir = '/tmp/multi-review/sample';
  const outputFile = '/tmp/multi-review/sample/last.txt';

  const codex = buildInvocation({ agent: 'codex', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.deepEqual(codex, {
    agent: 'codex',
    command: 'codex',
    args: [
      'exec',
      '-s',
      'read-only',
      '--skip-git-repo-check',
      '--json',
      '-o',
      outputFile,
      'Review diff',
    ],
    outputFile,
  });
  assert.equal(codex.args.includes('--ephemeral'), false);

  const claude = buildInvocation({ agent: 'claude', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.deepEqual(claude, {
    agent: 'claude',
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
      'Review diff',
    ],
  });
  assert.equal(claude.args.includes('--no-session-persistence'), false);

  const agy = buildInvocation({ agent: 'agy', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.deepEqual(agy, {
    agent: 'agy',
    command: 'agy',
    args: [
      '--sandbox',
      '--disable-slash-commands',
      '--output-format',
      'json',
      '--print-timeout',
      '300s',
      '--add-dir',
      reviewDir,
      '-p',
      'Review diff',
    ],
  });

  const oc = buildInvocation({ agent: 'opencode', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.deepEqual(oc, {
    agent: 'opencode',
    command: 'opencode',
    args: ['run', '--agent', 'plan', '--archived', '--format', 'json', 'Review diff'],
  });

  assert.equal(sanitizePromptArg('-leading-dash'), '\n-leading-dash');
  assert.equal(sanitizePromptArg('normal prompt'), 'normal prompt');
});

test('parseClaudeOutput selects highest-cost canonicalModel, handles banner/429/timeout/stderr', () => {
  // Primary model is FIRST (not last), has FEWER tokens than helper, HIGHER cost, and distinct map key vs canonicalModel.
  const stdout = JSON.stringify({
    is_error: false,
    session_id: 'sess-123',
    result: '## Findings\nNone',
    usage: { input_tokens: 10, output_tokens: 20 },
    modelUsage: {
      'fable-primary-key': { canonicalModel: 'claude-fable-5-2', costUSD: 0.55, outputTokens: 200 },
      'claude-haiku-helper': { canonicalModel: 'claude-haiku-helper', costUSD: 0.002, outputTokens: 9000 },
    },
  });
  const res = parseClaudeOutput({
    stdout,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    settings: { effortLevel: 'high', modelSettings: { 'claude-fable-5-2': { effortLevel: 'xhigh' } } },
    env: {},
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.runtimeModel, 'claude-fable-5-2');
  assert.equal(res.runtimeEffort, 'xhigh');
  assert.equal(res.text, '## Findings\nNone');

  // Token tie-breaker when costUSD is 0
  const tokenFallback = parseClaudeOutput({
    stdout: JSON.stringify({
      is_error: false,
      result: 'OK',
      modelUsage: {
        'small-model': { canonicalModel: 'small-canonical', costUSD: 0, inputTokens: 10, outputTokens: 20 },
        'large-model': { canonicalModel: 'large-canonical', costUSD: 0, inputTokens: 500, outputTokens: 300 },
      },
    }),
    stderr: '',
    exitCode: 0,
    timedOut: false,
  });
  assert.equal(tokenFallback.runtimeModel, 'large-canonical');

  // Lenient fallback when a hook prints a banner line before the JSON payload
  const withBanner = parseClaudeOutput({
    stdout: `Hook initialized...\n${stdout}\n`,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    settings: { effortLevel: 'xhigh' },
    env: {},
  });
  assert.equal(withBanner.status, 'ok');
  assert.equal(withBanner.runtimeModel, 'claude-fable-5-2');

  // Structured 429 rate-limit error
  const rateLimited = parseClaudeOutput({
    stdout: JSON.stringify({
      is_error: true,
      api_error_status: '429',
      result: 'Rate limit exceeded, please retry later',
    }),
    stderr: '',
    exitCode: 1,
    timedOut: false,
  });
  assert.equal(rateLimited.status, 'rate_limited');
  assert.match(rateLimited.error ?? '', /Rate limit exceeded/);

  // Timeout must short-circuit even when valid stdout exists
  const timedOut = parseClaudeOutput({
    stdout,
    stderr: '',
    exitCode: null,
    timedOut: true,
    settings: { effortLevel: 'xhigh' },
    env: {},
  });
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timedOut.text, '');
  assert.equal(timedOut.runtimeEffort, 'xhigh');

  // Non-JSON failure surfaces stderr instead of generic parse error
  const cliStderrErr = parseClaudeOutput({
    stdout: '',
    stderr: 'Error: Invalid argument usage',
    exitCode: 1,
    timedOut: false,
    settings: null,
    env: {},
  });
  assert.equal(cliStderrErr.status, 'error');
  assert.match(cliStderrErr.error ?? '', /Invalid argument usage/);

  // stream-json NDJSON: selects final type="result" even when followed by trailing hook/rate_limit events
  const streamJson = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-fable-5-2', session_id: 'sess-stream' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '...' }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'file body' }] } }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'sess-stream',
      result: '## Test Findings\nNone\n\n## Code Findings\nNone',
      usage: { input_tokens: 15, output_tokens: 40 },
      modelUsage: {
        'claude-fable-5-2': { canonicalModel: 'claude-fable-5-2', costUSD: 0.42, outputTokens: 40 },
      },
    }),
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }),
  ].join('\n');
  const streamRes = parseClaudeOutput({
    stdout: streamJson,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    settings: { effortLevel: 'high', modelSettings: { 'claude-fable-5-2': { effortLevel: 'xhigh' } } },
    env: {},
  });
  assert.equal(streamRes.status, 'ok');
  assert.equal(streamRes.runtimeModel, 'claude-fable-5-2');
  assert.equal(streamRes.runtimeEffort, 'xhigh');
  assert.equal(streamRes.sessionId, 'sess-stream');
  assert.match(streamRes.text, /## Code Findings/);

  // Incomplete stream-json (missing type="result") must fail closed even on exitCode=0
  const incompleteStream = [
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-fable-5-2', session_id: 'sess-inc' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }),
  ].join('\n');
  const incompleteRes = parseClaudeOutput({
    stdout: incompleteStream,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    settings: { effortLevel: 'xhigh' },
    env: {},
  });
  assert.equal(incompleteRes.status, 'error');
  assert.match(incompleteRes.error ?? '', /missing result event/i);
});

test('parseCodexOutput prefers -o lastMessageText, falls back to JSONL, and classifies 429/timeout', () => {
  const config = { agent: 'codex' as const, configuredModel: 'gpt-6.3-astra', effort: 'xhigh', source: '' };
  const jsonl = [
    JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'From JSONL' } }),
    JSON.stringify({ type: 'turn.completed', usage: { output_tokens: 42 } }),
  ].join('\n');

  const fromFile = parseCodexOutput({
    stdout: jsonl,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    lastMessageText: 'From Output File',
    config,
  });
  assert.equal(fromFile.status, 'ok');
  assert.equal(fromFile.text, 'From Output File');
  assert.equal(fromFile.sessionId, 'th-1');

  const fromJsonl = parseCodexOutput({
    stdout: jsonl,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    lastMessageText: '',
    config,
  });
  assert.equal(fromJsonl.status, 'ok');
  assert.equal(fromJsonl.text, 'From JSONL');

  const rateLimited = parseCodexOutput({
    stdout: '',
    stderr: 'HTTP 429 Too Many Requests: usage limit reached',
    exitCode: 1,
    timedOut: false,
    lastMessageText: '',
    config,
  });
  assert.equal(rateLimited.status, 'rate_limited');

  const timedOut = parseCodexOutput({
    stdout: jsonl,
    stderr: '',
    exitCode: null,
    timedOut: true,
    lastMessageText: 'Partial output before timeout',
    config,
  });
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timedOut.text, '');
  assert.equal(timedOut.runtimeModel, 'gpt-6.3-astra');
});

test('parseAgyOutput and parseOpencodeOutput parse success, runtime model, 429, and timeout', () => {
  const agyCfg = { agent: 'agy' as const, configuredModel: 'Gemini 4 Neon', effort: 'xhigh', source: '' };
  const agyOkJson = JSON.stringify({
    conversation_id: 'conv-1',
    status: 'SUCCESS',
    response: 'All good',
    usage: { total_tokens: 100 },
  });
  const agyOk = parseAgyOutput({
    stdout: agyOkJson,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    config: agyCfg,
  });
  assert.equal(agyOk.status, 'ok');
  assert.equal(agyOk.text, 'All good');
  assert.equal(agyOk.runtimeModel, 'Gemini 4 Neon');

  const agyRateLimited = parseAgyOutput({
    stdout: JSON.stringify({ status: 'ERROR', error: 'RESOURCE_EXHAUSTED: 429 quota exceeded' }),
    stderr: '',
    exitCode: 1,
    timedOut: false,
    config: agyCfg,
  });
  assert.equal(agyRateLimited.status, 'rate_limited');
  assert.match(agyRateLimited.error ?? '', /RESOURCE_EXHAUSTED/);

  const agyTimedOut = parseAgyOutput({
    stdout: agyOkJson,
    stderr: '',
    exitCode: null,
    timedOut: true,
    config: agyCfg,
  });
  assert.equal(agyTimedOut.status, 'timeout');
  assert.equal(agyTimedOut.text, '');

  const ocCfg = { agent: 'opencode' as const, configuredModel: null, effort: null, source: '' };
  const ocJsonl = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc' }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { text: 'Part 1\n' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { text: 'Part 2' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { reason: 'stop', tokens: { output: 99 } } }),
  ].join('\n');
  const exported = {
    messages: [
      { type: 'user', text: 'hi' },
      { type: 'assistant', model: { providerID: 'opencode', id: 'muse-ember-1.1-free', variant: 'high' } },
    ],
  };
  assert.deepEqual(extractOpencodeModelFromExport(exported), {
    model: 'opencode/muse-ember-1.1-free',
    effort: 'high',
  });
  const ocOk = parseOpencodeOutput({
    stdout: ocJsonl,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    exportedSession: exported,
    config: ocCfg,
  });
  assert.equal(ocOk.status, 'ok');
  assert.equal(ocOk.text, 'Part 1\nPart 2');
  assert.equal(ocOk.runtimeModel, 'opencode/muse-ember-1.1-free');
  assert.equal(ocOk.runtimeEffort, 'high');

  const ocErr = parseOpencodeOutput({
    stdout: JSON.stringify({ type: 'error', error: { message: '429 rate limit exceeded' } }),
    stderr: '',
    exitCode: 1,
    timedOut: false,
    config: ocCfg,
  });
  assert.equal(ocErr.status, 'rate_limited');

  const ocTimedOut = parseOpencodeOutput({
    stdout: ocJsonl,
    stderr: '',
    exitCode: null,
    timedOut: true,
    exportedSession: exported,
    config: ocCfg,
  });
  assert.equal(ocTimedOut.status, 'timeout');
  assert.equal(ocTimedOut.text, '');
  assert.equal(ocTimedOut.runtimeModel, 'opencode/muse-ember-1.1-free');

  assert.equal(classifyError({ exitCode: null, timedOut: true, stdout: '', stderr: '' }), 'timeout');
});

test('JSONL parsers enforce terminal completion events and reject progress-only or non-terminal runs', () => {
  assert.equal(isTerminalOpencodeFinishReason('stop'), true);
  assert.equal(isTerminalOpencodeFinishReason('end_turn'), true);
  assert.equal(isTerminalOpencodeFinishReason(null), false);
  assert.equal(isTerminalOpencodeFinishReason('tool-calls'), false);
  assert.equal(isTerminalOpencodeFinishReason('length'), false);

  const ocCfg = { agent: 'opencode' as const, configuredModel: null, effort: null, source: '' };
  const progressStep = [
    JSON.stringify({ type: 'step_start', sessionID: 's1' }),
    JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'Checking diff...' } }),
  ];

  // Missing reason, null reason, non-string reason, tool-calls, length, and empty final stop must ALL fail
  for (const finishPart of [
    {},
    { reason: null },
    { reason: 124 },
    { reason: 'tool-calls' },
    { reason: 'length' },
  ]) {
    const stdout = [...progressStep, JSON.stringify({ type: 'step_finish', sessionID: 's1', part: finishPart })].join('\n');
    assert.equal(
      parseOpencodeOutput({ stdout, stderr: '', exitCode: 0, timedOut: false, config: ocCfg }).status,
      'error',
      `expected error for finish part ${JSON.stringify(finishPart)}`,
    );
  }

  const emptyFinalStop = [
    ...progressStep,
    JSON.stringify({ type: 'step_finish', sessionID: 's1', part: { reason: 'tool-calls' } }),
    JSON.stringify({ type: 'step_start', sessionID: 's1' }),
    JSON.stringify({ type: 'step_finish', sessionID: 's1', part: { reason: 'stop' } }),
  ].join('\n');
  assert.equal(parseOpencodeOutput({ stdout: emptyFinalStop, stderr: '', exitCode: 0, timedOut: false, config: ocCfg }).status, 'error');

  // Two-step complete output returns ONLY the final step text, excluding earlier tool-calls progress text
  const completeTwoStep = [
    ...progressStep,
    JSON.stringify({ type: 'step_finish', sessionID: 's1', part: { reason: 'tool-calls' } }),
    JSON.stringify({ type: 'step_start', sessionID: 's1' }),
    JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'Final report' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 's1', part: { reason: 'end_turn' } }),
  ].join('\n');
  const ocTwo = parseOpencodeOutput({ stdout: completeTwoStep, stderr: '', exitCode: 0, timedOut: false, config: ocCfg });
  assert.equal(ocTwo.status, 'ok');
  assert.equal(ocTwo.text, 'Final report');

  // If a subsequent step_start begins after a prior stop and never finishes, reject instead of reusing prior report
  const interruptedNextStep = [
    completeTwoStep,
    JSON.stringify({ type: 'step_start', sessionID: 's1' }),
    JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'Partial follow-up...' } }),
  ].join('\n');
  assert.equal(
    parseOpencodeOutput({ stdout: interruptedNextStep, stderr: '', exitCode: 0, timedOut: false, config: ocCfg }).status,
    'error',
  );

  // Codex without -o final file MUST see turn.completed
  const cxCfg = { agent: 'codex' as const, configuredModel: 'gpt-test', effort: 'xhigh', source: '' };
  const cxIncomplete = [
    JSON.stringify({ type: 'thread.started', thread_id: 'th-inc' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Inspecting diff...' } }),
  ].join('\n');
  assert.equal(
    parseCodexOutput({ stdout: cxIncomplete, stderr: '', exitCode: 0, timedOut: false, lastMessageText: '', config: cxCfg }).status,
    'error',
  );

  // Numeric Claude api_error_status: 429 and stdout-only HTTP 429 across all 4 parsers + benign app.ts:429
  assert.equal(
    parseClaudeOutput({
      stdout: JSON.stringify({ is_error: true, api_error_status: 429, result: 'Request failed' }),
      stderr: '',
      exitCode: 1,
      timedOut: false,
    }).status,
    'rate_limited',
  );
  assert.equal(parseClaudeOutput({ stdout: 'HTTP 429 Too Many Requests', stderr: '', exitCode: 1, timedOut: false }).status, 'rate_limited');
  assert.equal(parseCodexOutput({ stdout: 'HTTP 429 Too Many Requests', stderr: '', exitCode: 1, timedOut: false, lastMessageText: '', config: cxCfg }).status, 'rate_limited');
  assert.equal(parseAgyOutput({ stdout: 'HTTP 429 Too Many Requests', stderr: '', exitCode: 1, timedOut: false, config: { ...cxCfg, agent: 'agy' } }).status, 'rate_limited');
  assert.equal(parseOpencodeOutput({ stdout: 'HTTP 429 Too Many Requests', stderr: '', exitCode: 1, timedOut: false, config: ocCfg }).status, 'rate_limited');
  assert.equal(
    parseOpencodeOutput({
      stdout: `${JSON.stringify({ type: 'text', part: { text: 'see app.ts:429' } })}\n${JSON.stringify({ type: 'error', error: { message: 'Authentication failed' } })}`,
      stderr: '',
      exitCode: 1,
      timedOut: false,
      config: ocCfg,
    }).status,
    'error',
  );
});

test('wrapWithOsReadOnlySandbox handles bwrap available, non-bwrap fail-closed, and --allow-unsafe-readonly', () => {
  const snap = {
    isGitRepo: true,
    repoRoot: '/tmp/repo',
    gitCommonDir: '/tmp/common.git',
    headSha: 'abc123',
    error: null,
    entries: new Map<string, string>(),
  };

  // bwrap available -> os-bwrap-ro for claude/agy/opencode (with --standalone), codex stays native
  const ocWrapped = wrapWithOsReadOnlySandbox({
    spec: { agent: 'opencode', command: 'opencode', args: ['run', '--agent', 'plan', 'prompt'] },
    snapshot: snap,
    reviewDir: '/tmp/rev',
    cwd: '/tmp/repo',
    bwrapAvailable: true,
  });
  assert.equal(ocWrapped.sandboxMode, 'os-bwrap-ro');
  assert.equal(ocWrapped.blockedReason, null);
  assert.equal(ocWrapped.spec.command, 'bwrap');
  assert.ok(ocWrapped.spec.args.includes('--standalone'));
  assert.ok(ocWrapped.spec.args.includes('/tmp/repo'));
  assert.ok(ocWrapped.spec.args.includes('/tmp/common.git'));

  const cxWrapped = wrapWithOsReadOnlySandbox({
    spec: { agent: 'codex', command: 'codex', args: ['exec'] },
    snapshot: snap,
    reviewDir: '/tmp/rev',
    cwd: '/tmp/repo',
    bwrapAvailable: false,
  });
  assert.equal(cxWrapped.sandboxMode, 'codex-ro-sandbox');
  assert.equal(cxWrapped.blockedReason, null);

  // bwrap unavailable -> claude allowed (cli-only), agy & opencode fail closed unless allowUnsafeReadonly
  assert.equal(
    wrapWithOsReadOnlySandbox({
      spec: { agent: 'claude', command: 'claude', args: ['-p'] },
      snapshot: snap,
      reviewDir: '/tmp/rev',
      cwd: '/tmp/repo',
      bwrapAvailable: false,
    }).sandboxMode,
    'cli-only',
  );
  const agyBlocked = wrapWithOsReadOnlySandbox({
    spec: { agent: 'agy', command: 'agy', args: ['-p', 'x'] },
    snapshot: snap,
    reviewDir: '/tmp/rev',
    cwd: '/tmp/repo',
    bwrapAvailable: false,
  });
  assert.equal(agyBlocked.sandboxMode, 'unavailable');
  assert.match(agyBlocked.blockedReason ?? '', /--allow-unsafe-readonly/);

  const ocBlocked = wrapWithOsReadOnlySandbox({
    spec: { agent: 'opencode', command: 'opencode', args: ['run', 'x'] },
    snapshot: snap,
    reviewDir: '/tmp/rev',
    cwd: '/tmp/repo',
    bwrapAvailable: false,
  });
  assert.equal(ocBlocked.sandboxMode, 'unavailable');

  const agyOverride = wrapWithOsReadOnlySandbox({
    spec: { agent: 'agy', command: 'agy', args: ['-p', 'x'] },
    snapshot: snap,
    reviewDir: '/tmp/rev',
    cwd: '/tmp/repo',
    bwrapAvailable: false,
    allowUnsafeReadonly: true,
  });
  assert.equal(agyOverride.sandboxMode, 'cli-only');
  assert.equal(agyOverride.blockedReason, null);
});

test('buildGitDiffArgs builds expected :(glob) filters for both, code, and test scopes', () => {
  assert.deepEqual(buildGitDiffArgs({ base: 'main', head: 'HEAD', scope: 'both' }), ['diff', 'main..HEAD', '--', '.']);
  assert.deepEqual(buildGitDiffArgs({ base: 'main', includeWorkingTree: true, scope: 'code' }), [
    'diff',
    'main',
    '--',
    '.',
    ':(exclude,glob)tests/**',
    ':(exclude,glob)**/*.test.*',
    ':(exclude,glob)**/*.spec.*',
    ':(exclude,glob)**/__tests__/**',
  ]);
  assert.deepEqual(buildGitDiffArgs({ base: 'main', head: 'HEAD', scope: 'test' }), [
    'diff',
    'main..HEAD',
    '--',
    ':(glob)tests/**',
    ':(glob)**/*.test.*',
    ':(glob)**/*.spec.*',
    ':(glob)**/__tests__/**',
  ]);
});

test('captureGitSnapshot & diffGitSnapshots detect edits to clean, untracked, and already-dirty files', (t) => {
  // Isolate direct in-process git calls from any inherited GIT_* hook environment variables.
  const savedGitEnv: Array<[string, string | undefined]> = [];
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) {
      savedGitEnv.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  t.after(() => {
    for (const [key, val] of savedGitEnv) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  const repo = initTempGitRepo(t);
  // Dirty one tracked file before snapshot; keep tests/app.test.ts clean before snapshot.
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n');
  const reviewInsideRepo = path.join(repo, '.tmp-review');
  fs.mkdirSync(reviewInsideRepo, { recursive: true });

  const before = captureGitSnapshot(repo, reviewInsideRepo);
  // Writing inside ignoreDir should not trigger mutation
  fs.writeFileSync(path.join(reviewInsideRepo, 'blind-codex.md'), 'review');
  assert.deepEqual(diffGitSnapshots(before, captureGitSnapshot(repo, reviewInsideRepo)), []);

  // Mutate already-dirty file, previously clean tracked file, and create untracked file
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 3;\n');
  fs.writeFileSync(path.join(repo, 'tests', 'app.test.ts'), 'export const t = 2;\n');
  fs.writeFileSync(path.join(repo, 'rogue.txt'), 'oops\n');
  const after = captureGitSnapshot(repo, reviewInsideRepo);
  assert.deepEqual(diffGitSnapshots(before, after), ['rogue.txt', 'src/app.ts', 'tests/app.test.ts']);
});

test('parseCliArgs parses flags with spaces, equals, and booleans', () => {
  assert.equal(DEFAULT_TIMEOUT_SEC, 2400);
  const parsed = parseCliArgs(['review', '--host=claude', '--round', '2', '--allow-self']);
  assert.equal(parsed.command, 'review');
  assert.equal(parsed.flags.host, 'claude');
  assert.equal(parsed.flags.round, '2');
  assert.equal(parsed.flags['allow-self'], true);
});

test('E2E runner verifies prompt delivery, artifacts, partial/insufficient gates, timeouts, mutation priority, and verify', (t) => {
  const repo = initTempGitRepo(t);
  const fakeBin = makeTempDir(t, 'mrl-bin-');
  const fakeHome = makeTempDir(t, 'mrl-home-');
  const reviewDir = makeTempDir(t, 'mrl-rev-');
  const captureDir = makeTempDir(t, 'mrl-cap-');

  // Configure fake agent home configs
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-test"\nmodel_reasoning_effort = "xhigh"\n');
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({ model: 'fable', effortLevel: 'xhigh' }));
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'Gemini Test (XHigh)' }));
  fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({}));

  // Fake CLI binaries validate non-empty prompt delivery and record received prompts to FAKE_CAPTURE_DIR
  writeExecutable(
    path.join(fakeBin, 'codex'),
    `#!/usr/bin/env bash
PROMPT="\${!#}"
if [ -z "$PROMPT" ]; then echo "missing prompt" >&2; exit 2; fi
if [ -n "\${FAKE_CAPTURE_DIR:-}" ]; then printf "%s" "$PROMPT" > "$FAKE_CAPTURE_DIR/codex.prompt"; fi
if [ "\${FAKE_MUTATE_CODEX:-}" = "1" ]; then
  echo "mutated" > mutated-by-codex.txt
fi
if [ "\${FAKE_FAIL_CODEX:-}" = "429" ]; then
  echo "HTTP 429 rate limit exceeded" >&2
  exit 1
fi
OUT=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then OUT="$a"; fi
  prev="$a"
done
if [ -n "$OUT" ]; then printf "Codex finding ok" > "$OUT"; fi
echo '{"type":"thread.started","thread_id":"th-fake"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Codex jsonl fallback"}}'
echo '{"type":"turn.completed","usage":{"output_tokens":10}}'
`,
  );

  writeExecutable(
    path.join(fakeBin, 'agy'),
    `#!/usr/bin/env bash
PROMPT=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-p" ]; then PROMPT="$a"; fi
  prev="$a"
done
if [ -z "$PROMPT" ]; then echo "missing -p prompt" >&2; exit 2; fi
if [ -n "\${FAKE_CAPTURE_DIR:-}" ]; then printf "%s" "$PROMPT" > "$FAKE_CAPTURE_DIR/agy.prompt"; fi
if [ -n "\${FAKE_SLEEP_AGY:-}" ]; then
  sleep "$FAKE_SLEEP_AGY"
fi
if [ "\${FAKE_FAIL_AGY:-}" = "error" ]; then
  echo "agy internal failure" >&2
  exit 1
fi
echo '{"conversation_id":"conv-fake","status":"SUCCESS","response":"Agy finding ok","usage":{"total_tokens":20}}'
`,
  );

  writeExecutable(
    path.join(fakeBin, 'opencode'),
    `#!/usr/bin/env bash
if [ "$1" = "session" ] && [ "$2" = "export" ]; then
  echo '{"messages":[{"type":"assistant","model":{"providerID":"fakeprov","id":"fake-oc-model","variant":"max"}}]}'
  exit 0
fi
PROMPT="\${!#}"
if [ -z "$PROMPT" ]; then echo "missing prompt" >&2; exit 2; fi
if [ -n "\${FAKE_CAPTURE_DIR:-}" ]; then printf "%s" "$PROMPT" > "$FAKE_CAPTURE_DIR/opencode.prompt"; fi
if [ "\${FAKE_FAIL_OPENCODE:-}" = "429" ]; then
  echo '{"type":"error","error":{"message":"429 quota exceeded"}}'
  exit 1
fi
echo '{"type":"step_start","sessionID":"ses_fake"}'
echo '{"type":"text","sessionID":"ses_fake","part":{"text":"OpenCode finding ok"}}'
echo '{"type":"step_finish","sessionID":"ses_fake","part":{"reason":"stop","tokens":{"output":15}}}'
`,
  );

  writeExecutable(
    path.join(fakeBin, 'claude'),
    `#!/usr/bin/env bash
PROMPT="\${!#}"
if [ -z "$PROMPT" ]; then echo "missing prompt" >&2; exit 2; fi
if [ -n "\${FAKE_CAPTURE_DIR:-}" ]; then printf "%s" "$PROMPT" > "$FAKE_CAPTURE_DIR/claude.prompt"; fi
echo '{"type":"system","subtype":"init","model":"claude-fable-5-2","session_id":"cl-fake"}'
echo '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"reviewing"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"cl-fake","result":"Claude finding ok","modelUsage":{"claude-fable-5-2":{"canonicalModel":"claude-fable-5-2","costUSD":0.1}}}'
`,
  );

  const baseEnv = cleanTestEnv({
    HOME: fakeHome,
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    FAKE_CAPTURE_DIR: captureDir,
  });

  // 1. prepare test (both, code, test scopes incl. root-level test file + cases/ copy)
  fs.mkdirSync(path.join(repo, 'cases'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'cases', 'case-01.md'), '# Case 01\n');
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n');
  fs.writeFileSync(path.join(repo, 'tests', 'app.test.ts'), 'export const t = 2;\n');
  fs.writeFileSync(path.join(repo, 'root.test.ts'), 'export const r = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, env: baseEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'update'], { cwd: repo, env: baseEnv, stdio: 'ignore' });

  const expectedSkillVersion = readSkillVersion();
  const detectRes = runRunnerCli(['detect', '--host', 'claude'], { cwd: repo, env: baseEnv });
  assert.equal(detectRes.exitCode, 0, detectRes.stderr);
  assert.equal(JSON.parse(detectRes.stdout).skillVersion, expectedSkillVersion);

  const prepBoth = runRunnerCli(
    ['prepare', '--review-dir', reviewDir, '--base', 'HEAD~1', '--head', 'HEAD', '--scope', 'both', '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(prepBoth.exitCode, 0, prepBoth.stderr);
  const prepJson = JSON.parse(prepBoth.stdout);
  assert.equal(prepJson.skillVersion, expectedSkillVersion);
  assert.deepEqual(prepJson.copiedCaseDirs, ['cases']);
  assert.ok(fs.existsSync(path.join(reviewDir, 'cases', 'cases', 'case-01.md')));
  const bothDiff = fs.readFileSync(prepJson.diffPath, 'utf8');
  assert.match(bothDiff, /src\/app\.ts/);
  assert.match(bothDiff, /tests\/app\.test\.ts/);
  assert.match(bothDiff, /root\.test\.ts/);

  const prepCode = runRunnerCli(
    ['prepare', '--review-dir', reviewDir, '--base', 'HEAD~1', '--head', 'HEAD', '--scope', 'code', '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(prepCode.exitCode, 0, prepCode.stderr);
  const codeDiff = fs.readFileSync(path.join(reviewDir, 'input.diff'), 'utf8');
  assert.match(codeDiff, /src\/app\.ts/);
  assert.doesNotMatch(codeDiff, /tests\/app\.test\.ts/);
  assert.doesNotMatch(codeDiff, /root\.test\.ts/);

  const prepTest = runRunnerCli(
    ['prepare', '--review-dir', reviewDir, '--base', 'HEAD~1', '--head', 'HEAD', '--scope', 'test', '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(prepTest.exitCode, 0, prepTest.stderr);
  const testDiff = fs.readFileSync(path.join(reviewDir, 'input.diff'), 'utf8');
  assert.match(testDiff, /tests\/app\.test\.ts/);
  assert.match(testDiff, /root\.test\.ts/);
  assert.doesNotMatch(testDiff, /src\/app\.ts/);

  // On environments without usable bwrap (e.g. macOS or nested containers), pass --allow-unsafe-readonly
  // for the multi-agent baseline cases, and explicitly test non-bwrap fail-closed behavior separately below.
  const sandboxFallbackArgs = isBwrapUsable() ? [] : ['--allow-unsafe-readonly'];

  // 2. 3/3 ok (host=claude -> codex, agy, opencode) with realistic multi-line quoted prompt
  const promptText = 'Please review "input.diff"\nCheck edge cases in line 2.';
  const promptPath = path.join(reviewDir, 'prompt.txt');
  fs.writeFileSync(promptPath, promptText);
  const r1 = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(r1.exitCode, 0, r1.stderr);
  const r1Json = JSON.parse(r1.stdout);
  assert.equal(r1Json.skillVersion, expectedSkillVersion);
  assert.equal(r1Json.succeededCount, 3);
  assert.equal(r1Json.partial, false);
  assert.equal(r1Json.sufficient, true);
  assert.equal(fs.readFileSync(path.join(captureDir, 'codex.prompt'), 'utf8'), promptText);
  assert.equal(fs.readFileSync(path.join(captureDir, 'agy.prompt'), 'utf8'), promptText);
  assert.equal(fs.readFileSync(path.join(captureDir, 'opencode.prompt'), 'utf8'), promptText);
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-1', 'blind-codex.md'), 'utf8'), 'Codex finding ok');
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-1', 'blind-agy.md'), 'utf8'), 'Agy finding ok');
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-1', 'blind-opencode.md'), 'utf8'), 'OpenCode finding ok');
  const diskManifest = JSON.parse(fs.readFileSync(r1Json.manifestPath, 'utf8'));
  assert.equal(diskManifest.skillVersion, expectedSkillVersion);
  assert.equal(diskManifest.succeededCount, 3);
  const ocRes = diskManifest.results.find((r: { agent: string }) => r.agent === 'opencode');
  assert.equal(ocRes.model, 'fakeprov/fake-oc-model');
  assert.equal(ocRes.effort, 'max');

  // 3. 2/3 partial ok (codex 429, agy + opencode ok -> exit 0, partial: true)
  const r2 = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '2', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_FAIL_CODEX: '429' } },
  );
  assert.equal(r2.exitCode, 0, r2.stderr);
  const r2Json = JSON.parse(r2.stdout);
  assert.equal(r2Json.succeededCount, 2);
  assert.equal(r2Json.partial, true);
  assert.equal(r2Json.sufficient, true);
  assert.equal(r2Json.results.find((r: { agent: string }) => r.agent === 'codex').status, 'rate_limited');

  // 4. 1/3 insufficient -> exit 2
  const r3 = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '3', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_FAIL_CODEX: '429', FAKE_FAIL_AGY: 'error' } },
  );
  assert.equal(r3.exitCode, 2);
  assert.equal(JSON.parse(r3.stdout).succeededCount, 1);

  // 5. 0/3 all failed -> exit 2
  const rAllFail = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '4', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_FAIL_CODEX: '429', FAKE_FAIL_AGY: 'error', FAKE_FAIL_OPENCODE: '429' } },
  );
  assert.equal(rAllFail.exitCode, 2);
  assert.equal(JSON.parse(rAllFail.stdout).succeededCount, 0);

  // 6. Explicit 2-model review with 1/2 ok (via real subprocess timeout) -> exit 2
  const rTimeout = runRunnerCli(
    [
      'review',
      '--reviewers',
      'codex,agy',
      '--review-dir',
      reviewDir,
      '--round',
      '5',
      '--prompt-file',
      promptPath,
      '--timeout-sec',
      '1',
      '--retry-delay-ms',
      '0',
      '--cwd',
      repo,
      ...sandboxFallbackArgs,
    ],
    { cwd: repo, env: { ...baseEnv, FAKE_SLEEP_AGY: '10' } },
  );
  assert.equal(rTimeout.exitCode, 2);
  const rTimeoutJson = JSON.parse(rTimeout.stdout);
  assert.equal(rTimeoutJson.succeededCount, 1);
  assert.equal(rTimeoutJson.sufficient, false);
  const agyTimeoutRes = rTimeoutJson.results.find((r: { agent: string }) => r.agent === 'agy');
  assert.equal(agyTimeoutRes.status, 'timeout');
  assert.equal(agyTimeoutRes.timedOut, true);

  // 7. Explicit single-reviewer: 1/1 ok -> exit 0; 0/1 failed -> exit 2
  const rSingleOk = runRunnerCli(
    ['review', '--reviewers', 'claude', '--review-dir', reviewDir, '--round', '6', '--prompt-file', promptPath, '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(rSingleOk.exitCode, 0, rSingleOk.stderr);
  const rSingleJson = JSON.parse(rSingleOk.stdout);
  assert.equal(rSingleJson.minRequiredSuccess, 1);
  assert.equal(rSingleJson.results[0].model, 'claude-fable-5-2');
  assert.equal(fs.readFileSync(path.join(captureDir, 'claude.prompt'), 'utf8'), promptText);
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-6', 'blind-claude.md'), 'utf8'), 'Claude finding ok');

  const rSingleFail = runRunnerCli(
    ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '7', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo],
    { cwd: repo, env: { ...baseEnv, FAKE_FAIL_CODEX: '429' } },
  );
  assert.equal(rSingleFail.exitCode, 2);
  assert.equal(JSON.parse(rSingleFail.stdout).succeededCount, 0);

  // 8. verify subcommand: verify per-agent prompt delivery, 2/2 ok, artifacts on disk, and typo rejection
  const verifyPrompts = path.join(reviewDir, 'vprompts');
  fs.mkdirSync(verifyPrompts, { recursive: true });
  const verifyPromptAgy = 'Verify "item 1"\nCheck caller line 10.';
  const verifyPromptOc = 'Verify "item 2"\nCheck edge branch.';
  fs.writeFileSync(path.join(verifyPrompts, 'agy.txt'), verifyPromptAgy);
  fs.writeFileSync(path.join(verifyPrompts, 'opencode.txt'), verifyPromptOc);
  const vOk = runRunnerCli(
    ['verify', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompts-dir', verifyPrompts, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(vOk.exitCode, 0, vOk.stderr);
  const vOkJson = JSON.parse(vOk.stdout);
  assert.equal(vOkJson.skillVersion, expectedSkillVersion);
  assert.deepEqual(vOkJson.requestedReviewers, ['agy', 'opencode']);
  assert.equal(vOkJson.succeededCount, 2);
  assert.equal(vOkJson.failedCount, 0);
  assert.equal(fs.readFileSync(path.join(captureDir, 'agy.prompt'), 'utf8'), verifyPromptAgy);
  assert.equal(fs.readFileSync(path.join(captureDir, 'opencode.prompt'), 'utf8'), verifyPromptOc);
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-1', 'verify-agy.md'), 'utf8'), 'Agy finding ok');
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-1', 'verify-opencode.md'), 'utf8'), 'OpenCode finding ok');
  const vDisk = JSON.parse(fs.readFileSync(vOkJson.manifestPath, 'utf8'));
  assert.equal(vDisk.skillVersion, expectedSkillVersion);
  assert.equal(vDisk.succeededCount, 2);
  assert.equal(typeof vOkJson.durationMs, 'number');
  assert.ok(Number.isInteger(vOkJson.durationMs) && vOkJson.durationMs >= 0);
  assert.equal(vDisk.durationMs, vOkJson.durationMs);

  // 8b. timing subcommand E2E on a clean multi-round session + stale verify cleanup on round rerun
  const timingDir = makeTempDir(t, 'mrl-timing-e2e-');
  const timingR1 = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', timingDir, '--round', '1', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(timingR1.exitCode, 0, timingR1.stderr);
  const timingR1Json = JSON.parse(timingR1.stdout);
  assert.ok(Number.isInteger(timingR1Json.durationMs) && timingR1Json.durationMs >= 0);
  const timingR1Disk = JSON.parse(fs.readFileSync(timingR1Json.manifestPath, 'utf8'));
  assert.equal(timingR1Disk.durationMs, timingR1Json.durationMs);

  const timingVPrompts = path.join(timingDir, 'vprompts');
  fs.mkdirSync(timingVPrompts, { recursive: true });
  fs.writeFileSync(path.join(timingVPrompts, 'agy.txt'), 'Verify timing item 1');
  fs.writeFileSync(path.join(timingVPrompts, 'opencode.txt'), 'Verify timing item 2');
  const timingV1 = runRunnerCli(
    ['verify', '--host', 'claude', '--review-dir', timingDir, '--round', '1', '--prompts-dir', timingVPrompts, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(timingV1.exitCode, 0, timingV1.stderr);

  const timingR2 = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', timingDir, '--round', '2', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(timingR2.exitCode, 0, timingR2.stderr);

  const timingCli = runRunnerCli(['timing', '--review-dir', timingDir], { cwd: repo, env: baseEnv });
  assert.equal(timingCli.exitCode, 0, timingCli.stderr);
  const timingOut = JSON.parse(timingCli.stdout);
  assert.equal(timingOut.skillVersion, expectedSkillVersion);
  assert.equal(timingOut.roundCount, 2);
  assert.deepEqual(
    timingOut.rounds.map((r: { round: number }) => r.round),
    [1, 2],
  );
  assert.ok(timingOut.rounds[0].blind !== null && timingOut.rounds[0].verify !== null);
  assert.ok(timingOut.rounds[1].blind !== null && timingOut.rounds[1].verify === null);
  assert.match(timingOut.rounds[0].markdownLine, /^- \*\*本轮用时\*\*：盲审 `.*`（`codex` .* · `agy` .* · `opencode` .*）｜质询 `.*`（`agy` .* · `opencode` .*）$/);
  assert.match(timingOut.rounds[1].markdownLine, /^- \*\*本轮用时\*\*：盲审 `.*`（`codex` .* · `agy` .* · `opencode` .*）$/);
  assert.match(timingOut.summaryLine, /^- \*\*审查用时\*\*：外部墙钟合计 `.*`（各 Agent 累计：`codex` `.*` · `agy` `.*` · `opencode` `.*`）$/);

  // Rerunning Round 1 blind review MUST clear stale round-1/verify-manifest.json
  const timingR1Rerun = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', timingDir, '--round', '1', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(timingR1Rerun.exitCode, 0, timingR1Rerun.stderr);
  assert.equal(fs.existsSync(path.join(timingDir, 'round-1', 'verify-manifest.json')), false);
  const timingAfterRerun = JSON.parse(
    runRunnerCli(['timing', '--review-dir', timingDir], { cwd: repo, env: baseEnv }).stdout,
  );
  assert.equal(timingAfterRerun.rounds[0].verify, null);
  assert.doesNotMatch(timingAfterRerun.rounds[0].markdownLine, /质询/);

  fs.writeFileSync(path.join(verifyPrompts, 'typo.txt'), 'oops');
  const vBad = runRunnerCli(
    ['verify', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompts-dir', verifyPrompts, '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(vBad.exitCode, 1);
  assert.match(vBad.stderr, /Unknown verify prompt file/);

  // 9a. Workspace mutation on SUCCEEDING review MUST still abort with exit 3
  const rMutOnOk = runRunnerCli(
    ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '8', '--prompt-file', promptPath, '--cwd', repo],
    { cwd: repo, env: { ...baseEnv, FAKE_MUTATE_CODEX: '1' } },
  );
  assert.equal(rMutOnOk.exitCode, 3);
  const rMutOnOkJson = JSON.parse(rMutOnOk.stdout);
  assert.equal(rMutOnOkJson.workspaceMutated, true);
  assert.equal(rMutOnOkJson.sufficient, true);
  assert.deepEqual(rMutOnOkJson.mutatedFiles, ['mutated-by-codex.txt']);
  fs.rmSync(path.join(repo, 'mutated-by-codex.txt'), { force: true });

  // 9b. Workspace mutation takes precedence over insufficient-reviewers exit code (0/1 ok + mutation -> exit 3)
  const rMutAndFail = runRunnerCli(
    ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '9', '--prompt-file', promptPath, '--cwd', repo],
    { cwd: repo, env: { ...baseEnv, FAKE_MUTATE_CODEX: '1', FAKE_FAIL_CODEX: '429' } },
  );
  assert.equal(rMutAndFail.exitCode, 3);
  const rMutJson = JSON.parse(rMutAndFail.stdout);
  assert.equal(rMutJson.workspaceMutated, true);
  assert.equal(rMutJson.sufficient, false);
  assert.deepEqual(rMutJson.mutatedFiles, ['mutated-by-codex.txt']);
  fs.rmSync(path.join(repo, 'mutated-by-codex.txt'), { force: true });

  // 10. Non-bwrap fail-closed vs --allow-unsafe-readonly (via failing bwrap shim on PATH)
  const noBwrapBin = makeTempDir(t, 'mrl-nobwrap-');
  writeExecutable(path.join(noBwrapBin, 'bwrap'), '#!/usr/bin/env bash\nexit 1\n');
  const noBwrapEnv = { ...baseEnv, PATH: `${noBwrapBin}:${baseEnv.PATH ?? ''}` };

  const rNoBwrapBlocked = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '10', '--prompt-file', promptPath, '--cwd', repo],
    { cwd: repo, env: noBwrapEnv },
  );
  assert.equal(rNoBwrapBlocked.exitCode, 2);
  const rNoBwrapJson = JSON.parse(rNoBwrapBlocked.stdout);
  assert.equal(rNoBwrapJson.osReadOnlySandbox, false);
  assert.equal(rNoBwrapJson.succeededCount, 1); // only codex succeeded; agy & opencode marked unavailable
  assert.equal(rNoBwrapJson.results.find((r: { agent: string }) => r.agent === 'agy').sandboxMode, 'unavailable');
  assert.equal(rNoBwrapJson.results.find((r: { agent: string }) => r.agent === 'opencode').sandboxMode, 'unavailable');

  const rNoBwrapOverride = runRunnerCli(
    ['review', '--host', 'claude', '--allow-unsafe-readonly', '--review-dir', reviewDir, '--round', '11', '--prompt-file', promptPath, '--cwd', repo],
    { cwd: repo, env: noBwrapEnv },
  );
  assert.equal(rNoBwrapOverride.exitCode, 0, rNoBwrapOverride.stderr);
  assert.equal(JSON.parse(rNoBwrapOverride.stdout).succeededCount, 3);

  // 11. Strict boolean CLI flags & symlinked runner entrypoint
  const badBool = runRunnerCli(
    ['detect', '--host', 'claude', '--reviewers', 'claude', '--allow-self=false'],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(badBool.exitCode, 1);
  assert.match(badBool.stderr, /Refusing self-review/);

  const symContainer = makeTempDir(t, 'mrl-sym-');
  const symLink = path.join(symContainer, 'linked-skill');
  fs.symlinkSync(path.resolve(SCRIPT_DIR, '..'), symLink);
  const symOut = execFileSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', path.join(symLink, 'scripts', 'review-runner.ts'), '--help'],
    { cwd: repo, env: baseEnv, encoding: 'utf8' },
  );
  assert.match(symOut, /Commands:/);
  assert.ok(symOut.includes(`v${expectedSkillVersion}`), `expected help output to include v${expectedSkillVersion}, got: ${symOut}`);

  // 12. Security guards: repoRoot reviewDir, invalid marker, symlinked round-1, and E2BIG isolation
  const prepRepoRoot = runRunnerCli(
    ['prepare', '--review-dir', repo, '--base', 'HEAD~1', '--head', 'HEAD', '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(prepRepoRoot.exitCode, 1);
  assert.match(prepRepoRoot.stderr, /repository root/);

  const badMarkerDir = makeTempDir(t, 'mrl-badmarker-');
  fs.writeFileSync(path.join(badMarkerDir, '.multi-review-session.json'), '{broken json');
  fs.mkdirSync(path.join(badMarkerDir, 'cases'));
  fs.writeFileSync(path.join(badMarkerDir, 'cases', 'keep.md'), 'keep');
  const prepBadMarker = runRunnerCli(
    ['prepare', '--review-dir', badMarkerDir, '--base', 'HEAD~1', '--head', 'HEAD', '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(prepBadMarker.exitCode, 1);
  assert.ok(fs.existsSync(path.join(badMarkerDir, 'cases', 'keep.md')));

  const extDir = makeTempDir(t, 'mrl-ext-');
  fs.writeFileSync(path.join(extDir, 'keep.txt'), 'safe');
  fs.symlinkSync(extDir, path.join(reviewDir, 'round-12'));
  const rSymRound = runRunnerCli(
    ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '12', '--prompt-file', promptPath, '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(rSymRound.exitCode, 1);
  assert.match(rSymRound.stderr, /symlinked path/);
  assert.deepEqual(fs.readdirSync(extDir), ['keep.txt']);

  const hugePrompt = path.join(reviewDir, 'huge.txt');
  fs.writeFileSync(hugePrompt, 'A'.repeat(200000));
  const rE2big = runRunnerCli(
    ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '13', '--prompt-file', hugePrompt, '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(rE2big.exitCode, 2);
  const rE2bigJson = JSON.parse(rE2big.stdout);
  assert.equal(rE2bigJson.workspaceMutated, false);
  assert.equal(rE2bigJson.results[0].status, 'error');
  assert.match(rE2bigJson.results[0].error, /E2BIG/i);
});

test('formatDuration handles sub-second, rounding rollovers, hours, and non-finite bounds cleanly', () => {
  assert.equal(formatDuration(-10), '0s');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(0.4), '0s');
  assert.equal(formatDuration(Number.NaN), '0s');
  assert.equal(formatDuration(Number.POSITIVE_INFINITY), '0s');
  assert.equal(formatDuration(1), '1ms');
  assert.equal(formatDuration(450), '450ms');
  assert.equal(formatDuration(999), '999ms');
  assert.equal(formatDuration(999.6), '1s');
  assert.equal(formatDuration(1000), '1s');
  assert.equal(formatDuration(1499), '1s');
  assert.equal(formatDuration(1500), '2s');
  assert.equal(formatDuration(59499), '59s');
  assert.equal(formatDuration(59500), '1m00s');
  assert.equal(formatDuration(60000), '1m00s');
  assert.equal(formatDuration(135000), '2m15s');
  assert.equal(formatDuration(1200000), '20m00s');
  assert.equal(formatDuration(3599499), '59m59s');
  assert.equal(formatDuration(3599500), '1h00m00s');
  assert.equal(formatDuration(3661000), '1h01m01s');
});

test('summarizeReviewTiming aggregates multi-round blind/verify manifests, numeric sort, legacy fallback, and failure tags', (t) => {
  const dir = makeTempDir(t, 'mrl-timing-unit-');
  const writeManifest = (round: number, fileName: string, payload: Record<string, unknown>) => {
    const rDir = path.join(dir, `round-${round}`);
    fs.mkdirSync(rDir, { recursive: true });
    fs.writeFileSync(path.join(rDir, fileName), JSON.stringify(payload, null, 2));
  };

  // Round 1: blind + verify (all ok)
  writeManifest(1, 'blind-manifest.json', {
    phase: 'review',
    round: 1,
    startedAt: '2026-12-15T08:00:00.000Z',
    finishedAt: '2026-12-15T08:02:15.000Z',
    durationMs: 135_000,
    results: [
      { agent: 'codex', status: 'ok', durationMs: 72_000 },
      { agent: 'agy', status: 'ok', durationMs: 135_000 },
      { agent: 'opencode', status: 'ok', durationMs: 108_000 },
    ],
  });
  writeManifest(1, 'verify-manifest.json', {
    phase: 'verify',
    round: 1,
    startedAt: '2026-12-15T08:03:00.000Z',
    finishedAt: '2026-12-15T08:03:48.000Z',
    durationMs: 48_000,
    results: [
      { agent: 'codex', status: 'ok', durationMs: 35_000 },
      { agent: 'opencode', status: 'ok', durationMs: 48_000 },
    ],
  });

  // Round 2: blind only (legacy v1.0.0 manifest without top-level durationMs -> ISO diff fallback)
  writeManifest(2, 'blind-manifest.json', {
    phase: 'review',
    round: 2,
    startedAt: '2026-12-15T08:10:00.000Z',
    finishedAt: '2026-12-15T08:11:05.000Z',
    results: [
      { agent: 'codex', status: 'ok', durationMs: 42_000 },
      { agent: 'agy', status: 'ok', durationMs: 65_000 },
      { agent: 'opencode', status: 'ok', durationMs: 51_000 },
    ],
  });

  // Round 3: unrun placeholder directory (no manifest) -> should be ignored
  fs.mkdirSync(path.join(dir, 'round-3'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'round-3', 'prompt-blind.txt'), 'draft');

  // Round 10: numeric ordering check + failure statuses + skewed legacy timestamps fallback to max(results)
  writeManifest(10, 'blind-manifest.json', {
    phase: 'review',
    round: 10,
    startedAt: '2026-12-15T08:20:00.000Z',
    finishedAt: '2026-12-15T08:19:00.000Z', // skewed backwards -> falls back to max(results) = 1200000
    results: [
      { agent: 'codex', status: 'ok', durationMs: 30_000, exitCode: 0, error: null },
      { agent: 'agy', status: 'timeout', durationMs: 1_200_000, exitCode: null, error: 'Timed out waiting for agy CLI' },
      {
        agent: 'opencode',
        status: 'rate_limited',
        durationMs: 3_200,
        exitCode: 1,
        error: `HTTP 429 quota exceeded with ${'Bearer'} ${'synthetic_tok_123456'}\nplease retry later`,
      },
    ],
  });
  writeManifest(10, 'verify-manifest.json', {
    phase: 'verify',
    round: 10,
    durationMs: 1_200,
    results: [
      {
        agent: 'opencode',
        status: 'error',
        durationMs: 800,
        exitCode: 1,
        error: 'Cancelled a request for input this run cannot answer: `Web Search`',
      },
    ],
  });

  const summary = summarizeReviewTiming(dir);
  assert.equal(summary.roundCount, 3);
  assert.deepEqual(
    summary.rounds.map((r) => r.round),
    [1, 2, 10],
  );

  assert.equal(
    summary.rounds[0].markdownLine,
    '- **本轮用时**：盲审 `2m15s`（`codex` `1m12s` · `agy` `2m15s` · `opencode` `1m48s`）｜质询 `48s`（`codex` `35s` · `opencode` `48s`）',
  );
  assert.deepEqual(summary.rounds[0].errors, []);
  assert.equal(summary.rounds[0].errorsMarkdown, null);
  assert.equal(
    summary.rounds[1].markdownLine,
    '- **本轮用时**：盲审 `1m05s`（`codex` `42s` · `agy` `1m05s` · `opencode` `51s`）',
  );
  assert.deepEqual(summary.rounds[1].errors, []);
  assert.equal(summary.rounds[1].errorsMarkdown, null);
  assert.equal(
    summary.rounds[2].markdownLine,
    '- **本轮用时**：盲审 `20m00s`（`codex` `30s` · `agy` `20m00s timeout` · `opencode` `3s 429`）｜质询 `1s`（`opencode` `800ms error`）',
  );

  // Error details extracted per-round and aggregated across rounds with secret redaction & safe inline code
  assert.equal(summary.rounds[2].errors.length, 3);
  assert.equal(summary.errors.length, 3);
  assert.equal(summary.errors[0].agent, 'agy');
  assert.equal(summary.errors[0].status, 'timeout');
  assert.equal(summary.errors[0].exitCode, null);
  assert.equal(summary.errors[0].error, 'Timed out waiting for agy CLI');

  assert.equal(summary.errors[1].agent, 'opencode');
  assert.equal(summary.errors[1].status, 'rate_limited');
  assert.equal(summary.errors[1].exitCode, 1);
  assert.equal(summary.errors[1].error, 'HTTP 429 quota exceeded with Bearer [REDACTED] please retry later');

  assert.equal(summary.errors[2].phase, 'verify');
  assert.equal(summary.errors[2].phaseLabel, '质询');
  assert.equal(summary.errors[2].agent, 'opencode');
  assert.equal(summary.errors[2].status, 'error');
  assert.equal(summary.errors[2].error, 'Cancelled a request for input this run cannot answer: `Web Search`');

  assert.equal(
    summary.rounds[2].errorsMarkdown,
    [
      '#### 本轮异常明细',
      '- **盲审 · `agy`**（`timeout`，用时 `20m00s`）：`Timed out waiting for agy CLI`',
      '- **盲审 · `opencode`**（`429 (rate_limited)`，用时 `3s`，`exit=1`）：`HTTP 429 quota exceeded with Bearer [REDACTED] please retry later`',
      '- **质询 · `opencode`**（`error`，用时 `800ms`，`exit=1`）：`` Cancelled a request for input this run cannot answer: `Web Search` ``',
    ].join('\n'),
  );
  assert.equal(
    summary.errorsMarkdown,
    [
      '### 审查异常明细',
      '- **Round 10 · 盲审 · `agy`**（`timeout`，用时 `20m00s`）：`Timed out waiting for agy CLI`',
      '- **Round 10 · 盲审 · `opencode`**（`429 (rate_limited)`，用时 `3s`，`exit=1`）：`HTTP 429 quota exceeded with Bearer [REDACTED] please retry later`',
      '- **Round 10 · 质询 · `opencode`**（`error`，用时 `800ms`，`exit=1`）：`` Cancelled a request for input this run cannot answer: `Web Search` ``',
    ].join('\n'),
  );

  // Total wall clock: (135000+48000) + 65000 + (1200000+1200) = 1449200ms -> 24m09s
  assert.equal(summary.totalWallClockMs, 1_449_200);
  assert.equal(summary.totalWallClock, '24m09s');

  const codex = summary.agents.find((a) => a.agent === 'codex')!;
  assert.equal(codex.totalMs, 179_000);
  assert.equal(codex.blindMs, 144_000);
  assert.equal(codex.verifyMs, 35_000);
  assert.equal(codex.blindCount, 3);
  assert.equal(codex.verifyCount, 1);
  assert.equal(codex.okCount, 4);
  assert.equal(codex.failCount, 0);

  const agy = summary.agents.find((a) => a.agent === 'agy')!;
  assert.equal(agy.totalMs, 1_400_000);
  assert.equal(agy.failCount, 1);

  const opencode = summary.agents.find((a) => a.agent === 'opencode')!;
  assert.equal(opencode.totalMs, 211_000);
  assert.equal(opencode.failCount, 2);

  assert.equal(
    summary.summaryLine,
    '- **审查用时**：外部墙钟合计 `24m09s`（各 Agent 累计：`codex` `2m59s` · `agy` `23m20s` (含1次异常) · `opencode` `3m31s` (含2次异常)）',
  );
});

test('summarizeReviewTiming fails closed on symlinks, missing manifests, and corrupt manifest fields', (t) => {
  // Empty dir -> error
  const emptyDir = makeTempDir(t, 'mrl-timing-empty-');
  assert.throws(() => summarizeReviewTiming(emptyDir), /No review\/verify manifest files found/);

  // Symlinked reviewDir -> error
  const symParent = makeTempDir(t, 'mrl-timing-symparent-');
  const symReviewDir = path.join(symParent, 'link-dir');
  fs.symlinkSync(emptyDir, symReviewDir);
  assert.throws(() => summarizeReviewTiming(symReviewDir), /non-symlink directory/);

  // Symlinked round dir -> error
  const symRoundParent = makeTempDir(t, 'mrl-timing-symround-');
  const extRound = makeTempDir(t, 'mrl-timing-extround-');
  fs.symlinkSync(extRound, path.join(symRoundParent, 'round-1'));
  assert.throws(() => summarizeReviewTiming(symRoundParent), /symlinked path/);

  // Symlinked manifest file -> error
  const symFileParent = makeTempDir(t, 'mrl-timing-symfile-');
  const extFileDir = makeTempDir(t, 'mrl-timing-extfile-');
  const extFile = path.join(extFileDir, 'blind-manifest.json');
  fs.writeFileSync(extFile, JSON.stringify({ phase: 'review', round: 1, durationMs: 1000, results: [] }));
  fs.mkdirSync(path.join(symFileParent, 'round-1'));
  fs.symlinkSync(extFile, path.join(symFileParent, 'round-1', 'blind-manifest.json'));
  assert.throws(() => summarizeReviewTiming(symFileParent), /symlinked path/);

  // Corrupt phase / round / negative durationMs -> error
  const badPhaseDir = makeTempDir(t, 'mrl-timing-badphase-');
  fs.mkdirSync(path.join(badPhaseDir, 'round-1'));
  fs.writeFileSync(
    path.join(badPhaseDir, 'round-1', 'blind-manifest.json'),
    JSON.stringify({ phase: 'verify', round: 1, durationMs: 1000, results: [] }),
  );
  assert.throws(() => summarizeReviewTiming(badPhaseDir), /unexpected phase/);

  const badRoundDir = makeTempDir(t, 'mrl-timing-badround-');
  fs.mkdirSync(path.join(badRoundDir, 'round-2'));
  fs.writeFileSync(
    path.join(badRoundDir, 'round-2', 'blind-manifest.json'),
    JSON.stringify({ phase: 'review', round: 1, durationMs: 1000, results: [] }),
  );
  assert.throws(() => summarizeReviewTiming(badRoundDir), /unexpected round/);

  const badDurDir = makeTempDir(t, 'mrl-timing-baddur-');
  fs.mkdirSync(path.join(badDurDir, 'round-1'));
  fs.writeFileSync(
    path.join(badDurDir, 'round-1', 'blind-manifest.json'),
    JSON.stringify({
      phase: 'review',
      round: 1,
      durationMs: -5,
      results: [{ agent: 'codex', status: 'ok', durationMs: 100 }],
    }),
  );
  assert.throws(() => summarizeReviewTiming(badDurDir), /invalid top-level durationMs/);
});

test('error sanitization, secret redaction, inline code escaping, and repo slug parsing handle edge cases', () => {
  const syntheticBearer = `${'Bearer'} ${'synthetic_tok_999999'}`;
  const syntheticKey = `${'sk'}-${'testtoken1234567890'}`;
  assert.equal(redactSecrets(`Authorization: ${syntheticBearer}`), 'Authorization: Bearer [REDACTED]');
  assert.equal(redactSecrets(`key=${syntheticKey}`), 'key=[REDACTED]');
  assert.equal(redactSecrets('https://user:pass123@example.com/org/repo.git'), 'https://[REDACTED]@example.com/org/repo.git');

  assert.equal(sanitizeErrorForDisplay(null, 'rate_limited'), 'Rate limited (HTTP 429 / quota exceeded)');
  assert.equal(sanitizeErrorForDisplay('', 'timeout'), 'Timed out waiting for reviewer CLI');
  assert.equal(sanitizeErrorForDisplay('  line1\n\tline2  ', 'error'), 'line1 line2');
  assert.equal(sanitizeErrorForDisplay('a'.repeat(50), 'error', 10), 'aaaaaaaaa…');

  assert.equal(formatInlineCode('plain error'), '`plain error`');
  assert.equal(formatInlineCode('contains `backticks` here'), '``contains `backticks` here``');
  assert.equal(formatInlineCode('`leading'), '`` `leading ``');

  assert.equal(parseRepoSlugFromRemoteUrl('https://github.com/octocat/hello-world.git'), 'octocat/hello-world');
  assert.equal(parseRepoSlugFromRemoteUrl('https://token@github.com/octocat/hello-world.git'), 'octocat/hello-world');
  assert.equal(parseRepoSlugFromRemoteUrl('git@github.com:octocat/hello-world.git'), 'octocat/hello-world');
  assert.equal(parseRepoSlugFromRemoteUrl('not-a-url'), null);
});

test('detectAgentConfig parses opencode model#variant and buildReviewerEnv injects headless websearch fallback safely', (t) => {
  const fakeHome = makeTempDir(t, 'mrl-oc-cfg-');
  const ocDir = path.join(fakeHome, '.config', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const ocCfgPath = path.join(ocDir, 'opencode.json');

  // 1. model#variant without top-level variant and without websearch -> extracts variant & injects websearch random
  fs.writeFileSync(ocCfgPath, JSON.stringify({ model: 'deepseek/deepseek-flash#max' }));
  const detected = detectAgentConfig('opencode', { homeDir: fakeHome, env: {} });
  assert.equal(detected.configuredModel, 'deepseek/deepseek-flash');
  assert.equal(detected.effort, 'max');

  const envInjected = buildReviewerEnv('opencode', ocCfgPath, { PATH: '/usr/bin' });
  assert.equal(envInjected.OPENCODE_CONFIG_CONTENT, JSON.stringify({ websearch: { provider: 'random' } }));
  assert.equal(envInjected.OPENVIKING_AUTO_CAPTURE, '0');

  // 2. Non-opencode agents -> OPENCODE_CONFIG_CONTENT untouched, OPENVIKING_AUTO_CAPTURE=0 injected by default
  for (const agent of ['claude', 'codex', 'agy'] as const) {
    const envAgent = buildReviewerEnv(agent, ocCfgPath, { PATH: '/usr/bin' });
    assert.equal(envAgent.OPENCODE_CONFIG_CONTENT, undefined);
    assert.equal(envAgent.OPENVIKING_AUTO_CAPTURE, '0');
  }

  // 3. Explicit websearch: false or provider in opencode.json -> OPENCODE_CONFIG_CONTENT untouched, OPENVIKING_AUTO_CAPTURE=0 still set
  fs.writeFileSync(ocCfgPath, JSON.stringify({ model: 'deepseek/deepseek-flash', variant: 'high', websearch: false }));
  const envWsFalse = buildReviewerEnv('opencode', ocCfgPath, { PATH: '/usr/bin' });
  assert.equal(envWsFalse.OPENCODE_CONFIG_CONTENT, undefined);
  assert.equal(envWsFalse.OPENVIKING_AUTO_CAPTURE, '0');
  fs.writeFileSync(ocCfgPath, JSON.stringify({ model: 'deepseek/deepseek-flash', websearch: { provider: 'exa' } }));
  const envWsExa = buildReviewerEnv('opencode', ocCfgPath, { PATH: '/usr/bin' });
  assert.equal(envWsExa.OPENCODE_CONFIG_CONTENT, undefined);
  assert.equal(envWsExa.OPENVIKING_AUTO_CAPTURE, '0');

  // 4. Caller already supplied OPENCODE_CONFIG_CONTENT -> preserved while injecting OPENVIKING_AUTO_CAPTURE=0
  const presetOcOnly = { PATH: '/usr/bin', OPENCODE_CONFIG_CONTENT: '{"websearch":false}' };
  const resolvedOcOnly = buildReviewerEnv('opencode', path.join(ocDir, 'missing.json'), presetOcOnly);
  assert.equal(resolvedOcOnly.OPENCODE_CONFIG_CONTENT, '{"websearch":false}');
  assert.equal(resolvedOcOnly.OPENVIKING_AUTO_CAPTURE, '0');

  // 5. Caller explicitly supplied OPENVIKING_AUTO_CAPTURE -> never overwritten (and reference-equal when no mutation needed)
  const presetBoth = { PATH: '/usr/bin', OPENCODE_CONFIG_CONTENT: '{"websearch":false}', OPENVIKING_AUTO_CAPTURE: '1' };
  assert.equal(buildReviewerEnv('opencode', path.join(ocDir, 'missing.json'), presetBoth), presetBoth);
  assert.equal(buildReviewerEnv('claude', ocCfgPath, presetBoth), presetBoth);
});

test('resolveTgAlertConfig and buildTgAlertMessage cover flags, env toggles, partial/insufficient/mutation cases', () => {
  assert.deepEqual(resolveTgAlertConfig({}, {}), { enabled: true, bot: null, bin: null });
  assert.deepEqual(resolveTgAlertConfig({}, { MULTI_REVIEW_TG_ALERT: '0', MULTI_REVIEW_TG_BOT: 'monitor', TG_SEND_BIN: '/opt/tg-send' }), {
    enabled: false,
    bot: 'monitor',
    bin: '/opt/tg-send',
  });
  assert.deepEqual(resolveTgAlertConfig({ 'no-tg-alert': true, 'tg-bot': 'claude' }, { MULTI_REVIEW_TG_ALERT: '1' }), {
    enabled: false,
    bot: 'claude',
    bin: null,
  });
  assert.deepEqual(resolveTgAlertConfig({ 'tg-alert': 'true', 'tg-bot': 'monitor' }, { MULTI_REVIEW_TG_ALERT: '0' }), {
    enabled: true,
    bot: 'monitor',
    bin: null,
  });

  const baseResult = (overrides: Record<string, unknown>) => ({
    agent: 'opencode' as const,
    status: 'ok' as const,
    configuredModel: 'm',
    runtimeModel: 'm',
    model: 'm',
    modelSource: 'runtime' as const,
    effort: 'max',
    effortSource: 'runtime' as const,
    sandboxMode: 'os-bwrap-ro' as const,
    durationMs: 1000,
    exitCode: 0,
    timedOut: false,
    sessionId: null,
    outputPath: '/tmp/out.md',
    rawStdoutPath: '/tmp/out.stdout',
    rawStderrPath: '/tmp/out.stderr',
    error: null,
    usage: null,
    ...overrides,
  });

  const baseManifest = {
    skillVersion: '1.2.0',
    phase: 'review' as const,
    round: 1,
    host: 'agy' as const,
    requestedReviewers: ['claude', 'codex', 'opencode'] as const,
    minRequiredSuccess: 2,
    succeededCount: 3,
    failedCount: 0,
    partial: false,
    sufficient: true,
    osReadOnlySandbox: true,
    workspaceMutated: false,
    mutatedFiles: [] as string[],
    startedAt: '2026-12-15T09:00:00.000Z',
    finishedAt: '2026-12-15T09:01:00.000Z',
    durationMs: 60_000,
    hostConfig: null,
    results: [baseResult({ agent: 'claude' }), baseResult({ agent: 'codex' }), baseResult({ agent: 'opencode' })],
  };

  // All ok -> no alert
  assert.equal(
    buildTgAlertMessage({
      manifest: { ...baseManifest, requestedReviewers: [...baseManifest.requestedReviewers] },
      manifestPath: '/tmp/m/round-1/blind-manifest.json',
      manifestWriteError: null,
      repoLabel: 'octocat/demo',
      branchLabel: 'feat/test',
    }),
    null,
  );

  // Partial 2/3 with 429 -> alert with hostname and details
  const partialMsg = buildTgAlertMessage({
    manifest: {
      ...baseManifest,
      requestedReviewers: [...baseManifest.requestedReviewers],
      succeededCount: 2,
      failedCount: 1,
      partial: true,
      sufficient: true,
      results: [
        baseResult({ agent: 'claude' }),
        baseResult({ agent: 'codex' }),
        baseResult({
          agent: 'opencode',
          status: 'rate_limited',
          durationMs: 93_245,
          exitCode: 1,
          error: 'HTTP 429 rate limit exceeded',
        }),
      ],
    },
    manifestPath: '/tmp/m/round-1/blind-manifest.json',
    manifestWriteError: null,
    repoLabel: 'octocat/demo',
    branchLabel: 'feat/test',
    hostname: 'worker-01',
  })!;
  assert.match(partialMsg, /🚨 \[multi-review-loop 异常报警\]/);
  assert.match(partialMsg, /^主机: worker-01$/m);
  assert.match(partialMsg, /仓库: octocat\/demo \(分支: feat\/test\)/);
  assert.match(partialMsg, /部分降级\(2\/3 成功, 继续执行\)/);
  assert.match(partialMsg, /opencode \[429 \(rate_limited\)\] \(1m33s, exit=1\): HTTP 429 rate limit exceeded/);

  // Blank/whitespace hostname falls back to 'unknown', while omitted hostname defaults to os.hostname()
  const fallbackHostMsg = buildTgAlertMessage({
    manifest: {
      ...baseManifest,
      requestedReviewers: [...baseManifest.requestedReviewers],
      workspaceMutated: true,
      mutatedFiles: ['src/index.ts'],
    },
    manifestPath: '/tmp/m/round-1/blind-manifest.json',
    manifestWriteError: null,
    repoLabel: 'octocat/demo',
    branchLabel: 'feat/test',
    hostname: '  \n\t  ',
  })!;
  assert.match(fallbackHostMsg, /^主机: unknown$/m);

  // Workspace mutated -> exit=3 alert with default os.hostname() and mutated files
  const mutMsg = buildTgAlertMessage({
    manifest: {
      ...baseManifest,
      requestedReviewers: [...baseManifest.requestedReviewers],
      workspaceMutated: true,
      mutatedFiles: ['src/index.ts'],
    },
    manifestPath: '/tmp/m/round-1/blind-manifest.json',
    manifestWriteError: null,
    repoLabel: 'octocat/demo',
    branchLabel: 'feat/test',
  })!;
  const expectedDefaultHost = (os.hostname().replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim() || 'unknown');
  assert.equal(mutMsg.split('\n')[1], `主机: ${expectedDefaultHost}`);
  assert.match(mutMsg, /工作区被改动\(已中止, exit=3\)/);
  assert.match(mutMsg, /工作区改动: src\/index\.ts/);
});

test('E2E tg-send alerting fires on 429, timeout, verify error, honors --no-tg-alert/--tg-bot, and never alters exit codes', (t) => {
  const repo = initTempGitRepo(t);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/octocat/demo-repo.git'], {
    cwd: repo,
    env: cleanTestEnv(),
    stdio: 'ignore',
  });

  const fakeHome = makeTempDir(t, 'mrl-tg-home-');
  const fakeBin = makeTempDir(t, 'mrl-tg-bin-');
  const reviewDir = makeTempDir(t, 'mrl-tg-review-');
  const alertLog = path.join(makeTempDir(t, 'mrl-tg-log-'), 'alerts.jsonl');
  const ocEnvCapture = path.join(makeTempDir(t, 'mrl-tg-ocenv-'), 'oc-env.txt');

  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-5.4"\nmodel_reasoning_effort = "xhigh"\n');
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'Gemini 3.1 Pro (High)' }));
  fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), { recursive: true });
  // Intentionally omit `websearch` here to verify runner injects headless fallback env
  fs.writeFileSync(path.join(fakeHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: 'fakeprov/fake-oc-model', variant: 'max' }));

  writeExecutable(
    path.join(fakeBin, 'codex'),
    `#!/usr/bin/env bash
OUT=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then OUT="$2"; shift 2; continue; fi
  shift
done
if [ "\${FAKE_FAIL_CODEX:-}" = "429" ]; then
  echo "HTTP 429 Too Many Requests: upstream quota exceeded" >&2
  exit 1
fi
printf '%s' "Codex ok" > "$OUT"
echo '{"type":"thread.started","thread_id":"th-tg"}'
echo '{"type":"turn.completed","usage":{"input_tokens":5}}'
`,
  );

  writeExecutable(
    path.join(fakeBin, 'agy'),
    `#!/usr/bin/env bash
if [ -n "\${FAKE_SLEEP_AGY:-}" ]; then sleep "$FAKE_SLEEP_AGY"; fi
echo '{"status":"SUCCESS","response":"Agy ok","conversation_id":"agy-tg"}'
`,
  );

  writeExecutable(
    path.join(fakeBin, 'opencode'),
    `#!/usr/bin/env bash
if [ "$1" = "session" ] && [ "$2" = "export" ]; then
  echo '{"messages":[{"type":"assistant","model":{"providerID":"fakeprov","id":"fake-oc-model","variant":"max"}}]}'
  exit 0
fi
printf '%s' "\${OPENCODE_CONFIG_CONTENT:-}" > "${ocEnvCapture}"
if [ "\${FAKE_FAIL_OPENCODE:-}" = "websearch" ]; then
  echo '{"type":"error","sessionID":"ses_tg","error":{"type":"unknown","message":"Cancelled a request for input this run cannot answer: Web Search"}}'
  exit 1
fi
echo '{"type":"step_start","sessionID":"ses_tg"}'
echo '{"type":"text","sessionID":"ses_tg","part":{"text":"OpenCode ok"}}'
echo '{"type":"step_finish","sessionID":"ses_tg","part":{"reason":"stop","tokens":{"output":5}}}'
`,
  );

  const mockTgSend = path.join(fakeBin, 'tg-send');
  writeExecutable(
    mockTgSend,
    `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.FAKE_TG_FAIL === '1') {
  console.error('simulated telegram network error');
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(alertLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
  );

  const envWithTg = cleanTestEnv({
    HOME: fakeHome,
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    MULTI_REVIEW_TG_ALERT: '1',
    TG_SEND_BIN: mockTgSend,
  });
  const sandboxFallbackArgs = isBwrapUsable() ? [] : ['--allow-unsafe-readonly'];

  // Initialize session marker via prepare before writing prompt into reviewDir
  const prep = runRunnerCli(
    ['prepare', '--review-dir', reviewDir, '--base', 'HEAD', '--head', 'HEAD', '--cwd', repo],
    { cwd: repo, env: envWithTg },
  );
  assert.equal(prep.exitCode, 0, prep.stderr);

  const promptPath = path.join(reviewDir, 'prompt.txt');
  fs.writeFileSync(promptPath, 'Review prompt for tg alert tests');

  // 1. All 3/3 ok -> zero TG alerts, and opencode received headless websearch fallback env
  const rOk = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: envWithTg },
  );
  assert.equal(rOk.exitCode, 0, rOk.stderr);
  assert.equal(fs.existsSync(alertLog), false);
  assert.equal(fs.readFileSync(ocEnvCapture, 'utf8'), JSON.stringify({ websearch: { provider: 'random' } }));

  // 2. Partial 2/3 (codex 429) -> exit 0, default bot alert sent with 429 + repo slug + error detail
  const r429 = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '2', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...envWithTg, FAKE_FAIL_CODEX: '429' } },
  );
  assert.equal(r429.exitCode, 0, r429.stderr);
  assert.equal(JSON.parse(r429.stdout).partial, true);
  let logged = fs.readFileSync(alertLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].length, 1); // default bot: no `-b` flag
  assert.match(logged[0][0], /🚨 \[multi-review-loop 异常报警\]/);
  assert.match(logged[0][0], /^主机: .+/m);
  assert.match(logged[0][0], /仓库: octocat\/demo-repo \(分支: main\)/);
  assert.match(logged[0][0], /Round 2 盲审/);
  assert.match(logged[0][0], /codex \[429 \(rate_limited\)\]/);
  assert.match(logged[0][0], /upstream quota exceeded/);

  // 3. Timeout blocking run (exit 2) + --tg-bot monitor -> alert passes `-b monitor`
  const rTimeout = runRunnerCli(
    [
      'review',
      '--reviewers',
      'codex,agy',
      '--review-dir',
      reviewDir,
      '--round',
      '3',
      '--prompt-file',
      promptPath,
      '--timeout-sec',
      '1',
      '--retry-delay-ms',
      '0',
      '--tg-bot',
      'monitor',
      '--cwd',
      repo,
      ...sandboxFallbackArgs,
    ],
    { cwd: repo, env: { ...envWithTg, FAKE_SLEEP_AGY: '10' } },
  );
  assert.equal(rTimeout.exitCode, 2);
  logged = fs.readFileSync(alertLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.equal(logged.length, 2);
  assert.equal(logged[1][0], '-b');
  assert.equal(logged[1][1], 'monitor');
  assert.match(logged[1][2], /阻断中止\(1\/2 成功/);
  assert.match(logged[1][2], /agy \[timeout\]/);

  // 4. --no-tg-alert suppresses alert even on error
  const rMuted = runRunnerCli(
    [
      'review',
      '--host',
      'claude',
      '--review-dir',
      reviewDir,
      '--round',
      '4',
      '--prompt-file',
      promptPath,
      '--retry-delay-ms',
      '0',
      '--no-tg-alert',
      '--cwd',
      repo,
      ...sandboxFallbackArgs,
    ],
    { cwd: repo, env: { ...envWithTg, FAKE_FAIL_OPENCODE: 'websearch' } },
  );
  assert.equal(rMuted.exitCode, 0, rMuted.stderr);
  logged = fs.readFileSync(alertLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.equal(logged.length, 2);

  // 5. Failing tg-send binary must NOT change runner exit code or corrupt JSON stdout
  const rTgFail = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '5', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...envWithTg, FAKE_FAIL_OPENCODE: 'websearch', FAKE_TG_FAIL: '1' } },
  );
  assert.equal(rTgFail.exitCode, 0);
  assert.match(rTgFail.stderr, /WARNING: Failed to send Telegram alert/);
  assert.equal(JSON.parse(rTgFail.stdout).failedCount, 1);

  // 6. verify phase failure triggers TG alert with 质询 label, and timing surfaces exact error markdown
  const vPrompts = path.join(reviewDir, 'vprompts');
  fs.mkdirSync(vPrompts, { recursive: true });
  fs.writeFileSync(path.join(vPrompts, 'opencode.txt'), 'Verify item');
  const vFail = runRunnerCli(
    ['verify', '--host', 'claude', '--review-dir', reviewDir, '--round', '2', '--prompts-dir', vPrompts, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...envWithTg, FAKE_FAIL_OPENCODE: 'websearch' } },
  );
  assert.equal(vFail.exitCode, 2);
  logged = fs.readFileSync(alertLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.equal(logged.length, 3);
  assert.match(logged[2][0], /Round 2 质询/);
  assert.match(logged[2][0], /Cancelled a request for input this run cannot answer: Web Search/);

  const timingOut = JSON.parse(runRunnerCli(['timing', '--review-dir', reviewDir], { cwd: repo, env: envWithTg }).stdout);
  const round2 = timingOut.rounds.find((r: { round: number }) => r.round === 2);
  assert.ok(round2.errorsMarkdown);
  assert.match(round2.errorsMarkdown, /盲审 · `codex`/);
  assert.match(round2.errorsMarkdown, /upstream quota exceeded/);
  assert.match(round2.errorsMarkdown, /质询 · `opencode`/);
  assert.match(round2.errorsMarkdown, /Cancelled a request for input this run cannot answer: Web Search/);
});

test('retry policy helpers, timing retry annotations, and retry manifest validation behave as specified', (t) => {
  assert.equal(DEFAULT_MAX_RETRIES, 1);
  assert.equal(DEFAULT_RETRY_DELAY_MS, 3000);
  assert.equal(RATE_LIMIT_MIN_RETRY_DELAY_MS, 5000);

  // Backoff rules: rate_limited uses Math.max(retryDelayMs, 5000) when >0, obeys 0 when 0
  assert.equal(computeRetryDelayMs('error', 3000), 3000);
  assert.equal(computeRetryDelayMs('timeout', 3000), 3000);
  assert.equal(computeRetryDelayMs('rate_limited', 3000), 5000);
  assert.equal(computeRetryDelayMs('rate_limited', 7500), 7500);
  assert.equal(computeRetryDelayMs('rate_limited', 0), 0);
  assert.equal(computeRetryDelayMs('error', 0), 0);
  assert.equal(computeRetryDelayMs('timeout', -10), 0);

  // Retryable vs non-retryable classification
  assert.equal(isRetryableReviewerFailure({ status: 'ok', sandboxMode: 'codex-ro-sandbox', ioError: false, spawnErrorCode: null }), false);
  assert.equal(isRetryableReviewerFailure({ status: 'error', sandboxMode: 'codex-ro-sandbox', ioError: false, spawnErrorCode: null }), true);
  assert.equal(isRetryableReviewerFailure({ status: 'rate_limited', sandboxMode: 'os-bwrap-ro', ioError: false, spawnErrorCode: null }), true);
  assert.equal(isRetryableReviewerFailure({ status: 'timeout', sandboxMode: 'cli-only', ioError: false, spawnErrorCode: null }), true);
  assert.equal(isRetryableReviewerFailure({ status: 'error', sandboxMode: 'unavailable', ioError: false, spawnErrorCode: null }), false);
  assert.equal(isRetryableReviewerFailure({ status: 'error', sandboxMode: 'os-bwrap-ro', ioError: true, spawnErrorCode: null }), false);
  assert.equal(isRetryableReviewerFailure({ status: 'error', sandboxMode: 'codex-ro-sandbox', ioError: false, spawnErrorCode: 'ENOENT' }), false);
  assert.equal(isRetryableReviewerFailure({ status: 'error', sandboxMode: 'codex-ro-sandbox', ioError: false, spawnErrorCode: 'E2BIG' }), false);
  assert.equal(
    isRetryableReviewerFailure({ status: 'error', sandboxMode: 'os-bwrap-ro', ioError: false, spawnErrorCode: null, bwrapExecEnoent: true }),
    false,
  );

  // Combined error formatting summarizes both attempts clearly
  const combined = formatRetriedFailureError({
    attempts: 2,
    firstAttempt: {
      status: 'rate_limited',
      durationMs: 1200,
      exitCode: 1,
      sessionId: 's1',
      error: 'HTTP 429 quota exceeded',
    },
    finalStatus: 'error',
    finalExitCode: 1,
    finalError: 'Content flagged for possible cybersecurity risk',
  });
  assert.match(combined, /^重试1次仍失败 \| attempt1\(rate_limited,exit=1\): HTTP 429 quota exceeded \| attempt2\(error,exit=1\): Content flagged for possible cybersecurity risk$/);

  // summarizeReviewTiming annotates (retry 1) on self-healed ok without emitting errors, and rejects invalid retry fields
  const dir = makeTempDir(t, 'mrl-timing-retry-');
  const r1 = path.join(dir, 'round-1');
  fs.mkdirSync(r1, { recursive: true });
  fs.writeFileSync(
    path.join(r1, 'blind-manifest.json'),
    JSON.stringify({
      phase: 'review',
      round: 1,
      durationMs: 130_000,
      results: [
        { agent: 'codex', status: 'ok', durationMs: 130_000, attempts: 2, retried: true },
        { agent: 'agy', status: 'ok', durationMs: 45_000, attempts: 1, retried: false },
      ],
    }),
  );
  const summary = summarizeReviewTiming(dir);
  assert.equal(summary.rounds[0].markdownLine, '- **本轮用时**：盲审 `2m10s`（`codex` `2m10s (retry 1)` · `agy` `45s`）');
  assert.deepEqual(summary.rounds[0].errors, []);
  assert.equal(summary.rounds[0].errorsMarkdown, null);
  assert.equal(summary.rounds[0].blind?.results[0].attempts, 2);
  assert.equal(summary.rounds[0].blind?.results[0].retried, true);

  const badAttemptsDir = makeTempDir(t, 'mrl-timing-badattempts-');
  fs.mkdirSync(path.join(badAttemptsDir, 'round-1'));
  fs.writeFileSync(
    path.join(badAttemptsDir, 'round-1', 'blind-manifest.json'),
    JSON.stringify({
      phase: 'review',
      round: 1,
      durationMs: 1000,
      results: [{ agent: 'codex', status: 'ok', durationMs: 1000, attempts: 0 }],
    }),
  );
  assert.throws(() => summarizeReviewTiming(badAttemptsDir), /invalid attempts/);

  const badRetriedDir = makeTempDir(t, 'mrl-timing-badretried-');
  fs.mkdirSync(path.join(badRetriedDir, 'round-1'));
  fs.writeFileSync(
    path.join(badRetriedDir, 'round-1', 'blind-manifest.json'),
    JSON.stringify({
      phase: 'review',
      round: 1,
      durationMs: 1000,
      results: [{ agent: 'codex', status: 'ok', durationMs: 1000, retried: 'yes' }],
    }),
  );
  assert.throws(() => summarizeReviewTiming(badRetriedDir), /invalid retried/);
});

test('E2E auto-retry covers self-healing, retry exhaustion, non-retryable exclusions, workspace mutation guard, and --max-retries 0', (t) => {
  const repo = initTempGitRepo(t);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/octocat/retry-demo.git'], {
    cwd: repo,
    env: cleanTestEnv(),
    stdio: 'ignore',
  });

  const fakeHome = makeTempDir(t, 'mrl-retry-home-');
  const fakeBin = makeTempDir(t, 'mrl-retry-bin-');
  const reviewDir = makeTempDir(t, 'mrl-retry-review-');
  const stateDir = makeTempDir(t, 'mrl-retry-state-');
  const alertLog = path.join(makeTempDir(t, 'mrl-retry-alerts-'), 'alerts.jsonl');

  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-test-model', effortLevel: 'high' }));
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-5.4"\nmodel_reasoning_effort = "xhigh"\n');
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'Gemini 3.1 Pro (High)' }));
  fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: 'fakeprov/fake-oc-model', variant: 'max', websearch: false }));

  // Stateful codex shim: counts calls in stateDir/codex.count
  writeExecutable(
    path.join(fakeBin, 'codex'),
    `#!/usr/bin/env bash
COUNT_FILE="${stateDir}/codex.count"
N=0
if [ -f "$COUNT_FILE" ]; then N=$(cat "$COUNT_FILE"); fi
N=$((N + 1))
printf '%s' "$N" > "$COUNT_FILE"
OUT=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then OUT="$2"; shift 2; continue; fi
  shift
done
if [ "\${FAKE_CODEX_MODE:-}" = "mutate_then_fail" ]; then
  echo "mutated" > "${repo}/mutated-on-attempt1.txt"
  echo "Attempt 1 failed after mutating" >&2
  exit 1
fi
if [ "\${FAKE_CODEX_MODE:-}" = "fail_once_cyber" ] && [ "$N" -eq 1 ]; then
  printf '%s' "attempt1 partial last msg" > "$OUT"
  echo '{"type":"thread.started","thread_id":"th-a1"}'
  echo '{"type":"turn.failed","error":{"message":"This content was flagged for possible cybersecurity risk"}}'
  echo "cybersecurity risk stderr attempt 1" >&2
  exit 1
fi
if [ "\${FAKE_CODEX_MODE:-}" = "fail_twice" ]; then
  if [ "$N" -eq 1 ]; then
    echo "HTTP 429 quota exceeded on attempt 1" >&2
    exit 1
  fi
  echo "cybersecurity risk error on attempt 2" >&2
  exit 1
fi
printf '%s' "Codex attempt $N ok" > "$OUT"
echo '{"type":"thread.started","thread_id":"th-a2"}'
echo '{"type":"turn.completed","usage":{"input_tokens":10}}'
`,
  );

  // Stateful claude shim: supports fail_once_safeguard (emits non-empty result text with is_error=true on attempt 1 -> non-empty .md backup)
  writeExecutable(
    path.join(fakeBin, 'claude'),
    `#!/usr/bin/env bash
COUNT_FILE="${stateDir}/claude.count"
N=0
if [ -f "$COUNT_FILE" ]; then N=$(cat "$COUNT_FILE"); fi
N=$((N + 1))
printf '%s' "$N" > "$COUNT_FILE"
if [ "\${FAKE_CLAUDE_MODE:-}" = "fail_once_safeguard" ] && [ "$N" -eq 1 ]; then
  echo '{"type":"result","is_error":true,"result":"API Error: safeguards flagged this message","session_id":"cl-a1"}'
  echo "claude attempt 1 stderr" >&2
  exit 1
fi
echo '{"type":"result","is_error":false,"result":"Claude attempt '"$N"' ok","session_id":"cl-a2","modelUsage":{"claude-test-model":{"canonicalModel":"claude-test-model","costUSD":0.01}}}'
`,
  );

  writeExecutable(
    path.join(fakeBin, 'agy'),
    `#!/usr/bin/env bash
COUNT_FILE="${stateDir}/agy.count"
N=0
if [ -f "$COUNT_FILE" ]; then N=$(cat "$COUNT_FILE"); fi
N=$((N + 1))
printf '%s' "$N" > "$COUNT_FILE"
if [ "\${FAKE_AGY_MODE:-}" = "fail_twice" ]; then
  echo "agy backend 503 attempt $N" >&2
  exit 1
fi
echo '{"status":"SUCCESS","response":"Agy attempt '"$N"' ok","conversation_id":"agy-ok"}'
`,
  );

  writeExecutable(
    path.join(fakeBin, 'opencode'),
    `#!/usr/bin/env bash
if [ "$1" = "session" ] && [ "$2" = "export" ]; then
  echo '{"messages":[{"type":"assistant","model":{"providerID":"fakeprov","id":"fake-oc-model","variant":"max"}}]}'
  exit 0
fi
echo '{"type":"step_start","sessionID":"ses_ok"}'
echo '{"type":"text","sessionID":"ses_ok","part":{"text":"OpenCode ok"}}'
echo '{"type":"step_finish","sessionID":"ses_ok","part":{"reason":"stop","tokens":{"output":5}}}'
`,
  );

  const mockTgSend = path.join(fakeBin, 'tg-send');
  writeExecutable(
    mockTgSend,
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(alertLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
  );

  const resetCounters = () => {
    for (const f of ['codex.count', 'claude.count', 'agy.count']) {
      fs.rmSync(path.join(stateDir, f), { force: true });
    }
  };
  const readCount = (name: string): number => {
    const p = path.join(stateDir, `${name}.count`);
    return fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8').trim()) : 0;
  };
  const readAlerts = (): string[][] => {
    if (!fs.existsSync(alertLog)) return [];
    const raw = fs.readFileSync(alertLog, 'utf8').trim();
    return raw ? raw.split('\n').map((l) => JSON.parse(l) as string[]) : [];
  };

  const baseEnv = cleanTestEnv({
    HOME: fakeHome,
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    MULTI_REVIEW_TG_ALERT: '1',
    TG_SEND_BIN: mockTgSend,
  });
  const sandboxFallbackArgs = isBwrapUsable() ? [] : ['--allow-unsafe-readonly'];

  const prep = runRunnerCli(
    ['prepare', '--review-dir', reviewDir, '--base', 'HEAD', '--head', 'HEAD', '--cwd', repo],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(prep.exitCode, 0, prep.stderr);
  const promptPath = path.join(reviewDir, 'prompt.txt');
  fs.writeFileSync(promptPath, 'Review prompt for retry tests');

  // 1a. Self-heal on attempt 2 (codex exit=1 cybersecurity false-positive) -> partial: false, attempt1.* backed up, timing shows (retry 1), zero TG alerts
  resetCounters();
  const rSelfHeal = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_CODEX_MODE: 'fail_once_cyber' } },
  );
  assert.equal(rSelfHeal.exitCode, 0, rSelfHeal.stderr);
  const rSelfHealJson = JSON.parse(rSelfHeal.stdout);
  assert.equal(rSelfHealJson.succeededCount, 3);
  assert.equal(rSelfHealJson.failedCount, 0);
  assert.equal(rSelfHealJson.partial, false);
  assert.equal(rSelfHealJson.sufficient, true);
  assert.equal(readCount('codex'), 2);
  assert.equal(readAlerts().length, 0);

  const codexHealed = rSelfHealJson.results.find((r: { agent: string }) => r.agent === 'codex');
  assert.equal(codexHealed.status, 'ok');
  assert.equal(codexHealed.attempts, 2);
  assert.equal(codexHealed.retried, true);
  assert.equal(codexHealed.error, null);
  assert.equal(codexHealed.firstAttempt.status, 'error');
  assert.equal(codexHealed.firstAttempt.exitCode, 1);
  assert.match(codexHealed.firstAttempt.error, /cybersecurity risk/);

  const rawR1 = path.join(reviewDir, 'round-1', 'raw');
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-1', 'blind-codex.md'), 'utf8'), 'Codex attempt 2 ok');
  assert.match(fs.readFileSync(path.join(rawR1, 'blind-codex.attempt1.stdout'), 'utf8'), /cybersecurity risk/);
  assert.match(fs.readFileSync(path.join(rawR1, 'blind-codex.attempt1.stderr'), 'utf8'), /attempt 1/);
  assert.equal(fs.readFileSync(path.join(rawR1, 'blind-codex.attempt1.last.txt'), 'utf8'), 'attempt1 partial last msg');

  // Verify timing shows (retry 1) and zero errors
  const timingR1 = JSON.parse(runRunnerCli(['timing', '--review-dir', reviewDir], { cwd: repo, env: baseEnv }).stdout);
  assert.match(timingR1.rounds[0].markdownLine, /`codex` `[^`]+ \(retry 1\)`/);
  assert.deepEqual(timingR1.rounds[0].errors, []);
  assert.equal(timingR1.rounds[0].errorsMarkdown, null);

  // 1b. Non-empty .md backup (claude is_error=true with non-empty result text on attempt 1 -> backed up to raw/blind-claude.attempt1.md)
  resetCounters();
  const rClaudeHeal = runRunnerCli(
    ['review', '--reviewers', 'claude', '--review-dir', reviewDir, '--round', '2', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_CLAUDE_MODE: 'fail_once_safeguard' } },
  );
  assert.equal(rClaudeHeal.exitCode, 0, rClaudeHeal.stderr);
  assert.equal(readCount('claude'), 2);
  assert.equal(readAlerts().length, 0);
  const rawR2 = path.join(reviewDir, 'round-2', 'raw');
  assert.equal(fs.readFileSync(path.join(rawR2, 'blind-claude.attempt1.md'), 'utf8'), 'API Error: safeguards flagged this message');
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-2', 'blind-claude.md'), 'utf8'), 'Claude attempt 2 ok');

  // Rerunning round 2 cleanly on attempt 1 must clear stale attempt1.* backups
  resetCounters();
  const rClaudeCleanRerun = runRunnerCli(
    ['review', '--reviewers', 'claude', '--review-dir', reviewDir, '--round', '2', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: baseEnv },
  );
  assert.equal(rClaudeCleanRerun.exitCode, 0, rClaudeCleanRerun.stderr);
  assert.equal(fs.existsSync(path.join(rawR2, 'blind-claude.attempt1.md')), false);
  assert.equal(fs.existsSync(path.join(rawR2, 'blind-claude.attempt1.stdout')), false);

  // 1c. verify subcommand also self-heals on retry 1 with zero TG alerts and (retry 1) in timing
  resetCounters();
  const vPromptsDir = path.join(reviewDir, 'verify-prompts');
  fs.mkdirSync(vPromptsDir, { recursive: true });
  fs.writeFileSync(path.join(vPromptsDir, 'codex.txt'), 'Verify item 1');
  const vSelfHeal = runRunnerCli(
    ['verify', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompts-dir', vPromptsDir, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_CODEX_MODE: 'fail_once_cyber' } },
  );
  assert.equal(vSelfHeal.exitCode, 0, vSelfHeal.stderr);
  assert.equal(readCount('codex'), 2);
  assert.equal(readAlerts().length, 0);
  assert.equal(fs.existsSync(path.join(rawR1, 'verify-codex.attempt1.stdout')), true);
  assert.equal(fs.readFileSync(path.join(reviewDir, 'round-1', 'verify-codex.md'), 'utf8'), 'Codex attempt 2 ok');
  const timingAfterVerify = JSON.parse(runRunnerCli(['timing', '--review-dir', reviewDir], { cwd: repo, env: baseEnv }).stdout);
  assert.match(timingAfterVerify.rounds[0].markdownLine, /质询 `[^`]+`（`codex` `[^`]+ \(retry 1\)`）/);

  // 2a. Retry 1 still fails -> 2/3 partial degradation (exit 0, partial: true), error / errorsMarkdown / TG alert include both attempts
  resetCounters();
  const rPartialFail = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '3', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_CODEX_MODE: 'fail_twice' } },
  );
  assert.equal(rPartialFail.exitCode, 0, rPartialFail.stderr);
  const rPartialJson = JSON.parse(rPartialFail.stdout);
  assert.equal(rPartialJson.succeededCount, 2);
  assert.equal(rPartialJson.failedCount, 1);
  assert.equal(rPartialJson.partial, true);
  assert.equal(readCount('codex'), 2);
  const codexTwice = rPartialJson.results.find((r: { agent: string }) => r.agent === 'codex');
  assert.equal(codexTwice.status, 'error');
  assert.equal(codexTwice.attempts, 2);
  assert.equal(codexTwice.retried, true);
  assert.equal(codexTwice.firstAttempt.status, 'rate_limited');
  assert.match(codexTwice.error, /重试1次仍失败/);
  assert.match(codexTwice.error, /HTTP 429 quota exceeded on attempt 1/);
  assert.match(codexTwice.error, /cybersecurity risk error on attempt 2/);
  assert.equal(fs.existsSync(path.join(reviewDir, 'round-3', 'raw', 'blind-codex.attempt1.stderr')), true);

  let alerts = readAlerts();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][0], /部分降级\(2\/3 成功/);
  assert.match(alerts[0][0], /重试1次仍失败/);
  assert.match(alerts[0][0], /HTTP 429 quota exceeded on attempt 1/);
  assert.match(alerts[0][0], /cybersecurity risk error on attempt 2/);

  const timingR3 = JSON.parse(runRunnerCli(['timing', '--review-dir', reviewDir], { cwd: repo, env: baseEnv }).stdout);
  const round3Summary = timingR3.rounds.find((r: { round: number }) => r.round === 3);
  assert.match(round3Summary.markdownLine, /`codex` `[^`]+ error \(retry 1\)`/);
  assert.match(round3Summary.errorsMarkdown, /重试1次仍失败/);
  assert.match(round3Summary.errorsMarkdown, /HTTP 429 quota exceeded on attempt 1/);
  assert.match(round3Summary.errorsMarkdown, /cybersecurity risk error on attempt 2/);

  // 2b. Retry 1 still fails on 2/3 reviewers (<2 succeeded) -> exit 2 with TG alert summarizing both attempts
  resetCounters();
  const rInsuffFail = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '4', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_CODEX_MODE: 'fail_twice', FAKE_AGY_MODE: 'fail_twice' } },
  );
  assert.equal(rInsuffFail.exitCode, 2);
  const rInsuffJson = JSON.parse(rInsuffFail.stdout);
  assert.equal(rInsuffJson.succeededCount, 1);
  assert.equal(rInsuffJson.sufficient, false);
  assert.equal(readCount('codex'), 2);
  assert.equal(readCount('agy'), 2);
  alerts = readAlerts();
  assert.equal(alerts.length, 2);
  assert.match(alerts[1][0], /阻断中止\(1\/3 成功/);
  assert.match(alerts[1][0], /agy backend 503 attempt 1/);
  assert.match(alerts[1][0], /agy backend 503 attempt 2/);

  // 3a. Non-retryable: sandboxMode === 'unavailable' -> attempts === 1, retried === false, no attempt1.*
  const noBwrapBin = makeTempDir(t, 'mrl-retry-nobwrap-');
  writeExecutable(path.join(noBwrapBin, 'bwrap'), '#!/usr/bin/env bash\nexit 1\n');
  const rUnavail = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '5', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--no-tg-alert', '--cwd', repo],
    { cwd: repo, env: { ...baseEnv, PATH: `${noBwrapBin}:${baseEnv.PATH ?? ''}` } },
  );
  assert.equal(rUnavail.exitCode, 2);
  const rUnavailJson = JSON.parse(rUnavail.stdout);
  const agyUnavail = rUnavailJson.results.find((r: { agent: string }) => r.agent === 'agy');
  assert.equal(agyUnavail.sandboxMode, 'unavailable');
  assert.equal(agyUnavail.attempts, 1);
  assert.equal(agyUnavail.retried, false);
  assert.equal(agyUnavail.firstAttempt, undefined);
  assert.equal(fs.existsSync(path.join(reviewDir, 'round-5', 'raw', 'blind-agy.attempt1.stderr')), false);

  // 3b. Non-retryable: spawn ENOENT (both direct codex missing and bwrap-wrapped agy missing) -> attempts === 1, retried === false
  const emptyBinDir = makeTempDir(t, 'mrl-retry-emptybin-');
  // Provide only minimal system PATH excluding fakeBin (and ensure codex/agy aren't resolved by pointing to emptyBinDir + /usr/bin + /bin)
  const enoentEnv = cleanTestEnv({
    HOME: fakeHome,
    PATH: `${emptyBinDir}:/usr/bin:/bin`,
  });
  // Verify codex is not in /usr/bin:/bin before testing direct ENOENT; if installed globally, shadow via non-existent command check only when absent
  const codexInSys = spawnSync('which', ['codex'], { env: enoentEnv }).status === 0;
  if (!codexInSys) {
    const rEnoentCodex = runRunnerCli(
      ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '6', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--no-tg-alert', '--cwd', repo],
      { cwd: repo, env: enoentEnv },
    );
    assert.equal(rEnoentCodex.exitCode, 2);
    const rEnoentCodexJson = JSON.parse(rEnoentCodex.stdout);
    assert.equal(rEnoentCodexJson.results[0].attempts, 1);
    assert.equal(rEnoentCodexJson.results[0].retried, false);
    assert.equal(rEnoentCodexJson.results[0].firstAttempt, undefined);
    assert.equal(fs.existsSync(path.join(reviewDir, 'round-6', 'raw', 'blind-codex.attempt1.stderr')), false);
  }
  const agyInSys = spawnSync('which', ['agy'], { env: enoentEnv }).status === 0;
  if (!agyInSys) {
    const rEnoentAgy = runRunnerCli(
      ['review', '--reviewers', 'agy', '--review-dir', reviewDir, '--round', '7', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--no-tg-alert', '--cwd', repo, ...sandboxFallbackArgs],
      { cwd: repo, env: enoentEnv },
    );
    assert.equal(rEnoentAgy.exitCode, 2);
    const rEnoentAgyJson = JSON.parse(rEnoentAgy.stdout);
    assert.equal(rEnoentAgyJson.results[0].attempts, 1);
    assert.equal(rEnoentAgyJson.results[0].retried, false);
    assert.equal(rEnoentAgyJson.results[0].firstAttempt, undefined);
    assert.equal(fs.existsSync(path.join(reviewDir, 'round-7', 'raw', 'blind-agy.attempt1.stderr')), false);
  }

  // 3c. Non-retryable: workspace mutated on attempt 1 -> diffGitSnapshots aborts retry immediately (count === 1, exit 3)
  resetCounters();
  const rMutNoRetry = runRunnerCli(
    ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '8', '--prompt-file', promptPath, '--retry-delay-ms', '0', '--no-tg-alert', '--cwd', repo],
    { cwd: repo, env: { ...baseEnv, FAKE_CODEX_MODE: 'mutate_then_fail' } },
  );
  assert.equal(rMutNoRetry.exitCode, 3);
  const rMutNoRetryJson = JSON.parse(rMutNoRetry.stdout);
  assert.equal(rMutNoRetryJson.workspaceMutated, true);
  assert.equal(readCount('codex'), 1);
  assert.equal(rMutNoRetryJson.results[0].attempts, 1);
  assert.equal(rMutNoRetryJson.results[0].retried, false);
  assert.equal(rMutNoRetryJson.results[0].firstAttempt, undefined);
  assert.equal(fs.existsSync(path.join(reviewDir, 'round-8', 'raw', 'blind-codex.attempt1.stderr')), false);
  fs.rmSync(path.join(repo, 'mutated-on-attempt1.txt'), { force: true });

  // 4a. --max-retries 0 disables automatic retry even when attempt 2 would have succeeded
  resetCounters();
  const rNoRetry = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '9', '--prompt-file', promptPath, '--max-retries', '0', '--retry-delay-ms', '0', '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_CODEX_MODE: 'fail_once_cyber' } },
  );
  assert.equal(rNoRetry.exitCode, 0, rNoRetry.stderr);
  const rNoRetryJson = JSON.parse(rNoRetry.stdout);
  assert.equal(rNoRetryJson.partial, true);
  assert.equal(rNoRetryJson.succeededCount, 2);
  assert.equal(readCount('codex'), 1);
  const codexNoRetry = rNoRetryJson.results.find((r: { agent: string }) => r.agent === 'codex');
  assert.equal(codexNoRetry.status, 'error');
  assert.equal(codexNoRetry.attempts, 1);
  assert.equal(codexNoRetry.retried, false);
  assert.equal(codexNoRetry.firstAttempt, undefined);
  assert.doesNotMatch(codexNoRetry.error, /重试1次仍失败/);
  assert.equal(fs.existsSync(path.join(reviewDir, 'round-9', 'raw', 'blind-codex.attempt1.stderr')), false);
  alerts = readAlerts();
  assert.equal(alerts.length, 3);

  // 4b. Invalid --max-retries and --retry-delay-ms values fail closed with exit 1
  for (const badArgs of [
    ['--max-retries', '-1'],
    ['--max-retries', '1.5'],
    ['--max-retries', 'abc'],
    ['--max-retries'],
    ['--retry-delay-ms', '-5'],
    ['--retry-delay-ms', 'nope'],
  ]) {
    const res = runRunnerCli(
      ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '10', '--prompt-file', promptPath, ...badArgs, '--cwd', repo],
      { cwd: repo, env: baseEnv },
    );
    assert.equal(res.exitCode, 1, `expected exit 1 for ${badArgs.join(' ')}`);
    assert.match(res.stderr, /non-negative integer/);
  }
});
