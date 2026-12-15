import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildGitDiffArgs,
  buildInvocation,
  captureGitSnapshot,
  classifyError,
  detectAgentConfig,
  diffGitSnapshots,
  extractOpencodeModelFromExport,
  isBwrapUsable,
  isTerminalOpencodeFinishReason,
  parseAgyModelAndEffort,
  parseAgyOutput,
  parseAgentList,
  parseClaudeOutput,
  parseCliArgs,
  parseCodexOutput,
  parseOpencodeOutput,
  parseSkillVersion,
  parseTopLevelTomlStrings,
  readSkillVersion,
  resolveClaudeEffort,
  sanitizePromptArg,
  selectReviewers,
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
    if (k === 'CODEX_HOME' || k === 'ANTHROPIC_MODEL' || k === 'CLAUDE_EFFORT') continue;
    env[k] = v;
  }
  return { ...env, ...overrides };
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
  try {
    const stdout = execFileSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', RUNNER_PATH, ...args],
      {
        cwd: opts?.cwd ?? process.cwd(),
        env: opts?.env ?? cleanTestEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof e.status === 'number' ? e.status : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    };
  }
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
      '--ephemeral',
      '--skip-git-repo-check',
      '--json',
      '-o',
      outputFile,
      'Review diff',
    ],
    outputFile,
  });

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
      '--no-session-persistence',
      '--output-format',
      'stream-json',
      '--verbose',
      '--add-dir',
      reviewDir,
      '--',
      'Review diff',
    ],
  });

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
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '2', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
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
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '3', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
    { cwd: repo, env: { ...baseEnv, FAKE_FAIL_CODEX: '429', FAKE_FAIL_AGY: 'error' } },
  );
  assert.equal(r3.exitCode, 2);
  assert.equal(JSON.parse(r3.stdout).succeededCount, 1);

  // 5. 0/3 all failed -> exit 2
  const rAllFail = runRunnerCli(
    ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '4', '--prompt-file', promptPath, '--cwd', repo, ...sandboxFallbackArgs],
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
    ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '7', '--prompt-file', promptPath, '--cwd', repo],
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
