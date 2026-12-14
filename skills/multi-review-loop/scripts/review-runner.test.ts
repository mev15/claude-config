import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildGitDiffArgs,
  buildInvocation,
  captureGitSnapshot,
  classifyError,
  detectAgentConfig,
  diffGitSnapshots,
  extractOpencodeModelFromExport,
  parseAgyModelAndEffort,
  parseAgyOutput,
  parseAgentList,
  parseClaudeOutput,
  parseCliArgs,
  parseCodexOutput,
  parseOpencodeOutput,
  parseTopLevelTomlStrings,
  resolveClaudeEffort,
  sanitizePromptArg,
  selectReviewers,
} from './review-runner.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.join(SCRIPT_DIR, 'review-runner.ts');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(): string {
  const dir = makeTempDir('mrl-git-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'tests', 'app.test.ts'), 'export const t = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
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
        env: opts?.env ?? process.env,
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

test('detectAgentConfig reads all 4 agent configs from isolated homeDir', () => {
  const home = makeTempDir('mrl-home-');
  try {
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

    // Env overrides for Claude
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
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('buildInvocation uses strict read-only flags and never overrides default model or effort', () => {
  const reviewDir = '/tmp/multi-review/sample';
  const outputFile = '/tmp/multi-review/sample/last.txt';

  const codex = buildInvocation({ agent: 'codex', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.equal(codex.command, 'codex');
  assert.ok(codex.args.includes('-s') && codex.args.includes('read-only'));
  assert.ok(codex.args.includes('--ephemeral'));
  assert.ok(!codex.args.includes('-m') && !codex.args.includes('--model'));

  const claude = buildInvocation({ agent: 'claude', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.equal(claude.command, 'claude');
  assert.ok(claude.args.includes('--permission-mode') && claude.args.includes('plan'));
  assert.ok(claude.args.includes('--disallowedTools'));
  assert.ok(claude.args.includes('--no-session-persistence'));
  assert.ok(claude.args.includes('--add-dir') && claude.args.includes(reviewDir));
  assert.equal(claude.args[claude.args.indexOf('--') + 1], 'Review diff');
  assert.ok(claude.args.indexOf('--add-dir') < claude.args.indexOf('--'));
  assert.ok(!claude.args.includes('--model') && !claude.args.includes('--effort'));

  const agy = buildInvocation({ agent: 'agy', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.equal(agy.command, 'agy');
  assert.ok(agy.args.includes('--sandbox'));
  assert.ok(agy.args.includes('--disable-slash-commands'));
  assert.ok(agy.args.includes('--add-dir') && agy.args.includes(reviewDir));
  assert.equal(agy.args[agy.args.indexOf('-p') + 1], 'Review diff');
  assert.ok(!agy.args.includes('--model') && !agy.args.includes('--effort'));

  const oc = buildInvocation({ agent: 'opencode', prompt: 'Review diff', reviewDir, outputFile, timeoutSec: 300 });
  assert.equal(oc.command, 'opencode');
  assert.ok(oc.args.includes('--agent') && oc.args.includes('plan'));
  assert.ok(oc.args.includes('--archived'));
  assert.ok(!oc.args.includes('-m') && !oc.args.includes('--model'));

  assert.equal(sanitizePromptArg('-leading-dash'), '\n-leading-dash');
  assert.equal(sanitizePromptArg('normal prompt'), 'normal prompt');
});

test('parseClaudeOutput selects primary canonicalModel and resolves effort', () => {
  const stdout = JSON.stringify({
    is_error: false,
    session_id: 'sess-123',
    result: '## Findings\nNone',
    usage: { input_tokens: 10, output_tokens: 20 },
    modelUsage: {
      'claude-haiku-helper': { canonicalModel: 'claude-haiku-helper', costUSD: 0.001, outputTokens: 50 },
      'claude-fable-5-2': { canonicalModel: 'claude-fable-5-2', costUSD: 0.55, outputTokens: 200 },
    },
  });
  const res = parseClaudeOutput({
    stdout,
    stderr: '',
    exitCode: 0,
    timedOut: false,
    settings: { effortLevel: 'xhigh' },
    env: {},
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.runtimeModel, 'claude-fable-5-2');
  assert.equal(res.runtimeEffort, 'xhigh');
  assert.equal(res.text, '## Findings\nNone');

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

  // When stdout is empty/non-JSON and stderr has the real CLI error, surface stderr instead of generic parse error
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
});

test('parseCodexOutput prefers -o lastMessageText and falls back to JSONL', () => {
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
});

test('parseAgyOutput and parseOpencodeOutput parse success, runtime model, and errors', () => {
  const agyCfg = { agent: 'agy' as const, configuredModel: 'Gemini 4 Neon', effort: 'xhigh', source: '' };
  const agyOk = parseAgyOutput({
    stdout: JSON.stringify({ conversation_id: 'conv-1', status: 'SUCCESS', response: 'All good', usage: { total_tokens: 100 } }),
    stderr: '',
    exitCode: 0,
    timedOut: false,
    config: agyCfg,
  });
  assert.equal(agyOk.status, 'ok');
  assert.equal(agyOk.text, 'All good');
  assert.equal(agyOk.runtimeModel, 'Gemini 4 Neon');

  const ocCfg = { agent: 'opencode' as const, configuredModel: null, effort: null, source: '' };
  const ocJsonl = [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_abc' }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { text: 'Part 1\n' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_abc', part: { text: 'Part 2' } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'ses_abc', part: { tokens: { output: 99 } } }),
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
  assert.equal(classifyError({ exitCode: null, timedOut: true, stdout: '', stderr: '' }), 'timeout');
});

test('buildGitDiffArgs builds expected filters for both, code, and test scopes', () => {
  assert.deepEqual(buildGitDiffArgs({ base: 'main', head: 'HEAD', scope: 'both' }), ['diff', 'main..HEAD', '--', '.']);
  assert.deepEqual(buildGitDiffArgs({ base: 'main', includeWorkingTree: true, scope: 'code' }), [
    'diff',
    'main',
    '--',
    '.',
    ':!tests/',
    ':!**/*.test.*',
    ':!**/*.spec.*',
    ':!**/__tests__/**',
  ]);
  assert.deepEqual(buildGitDiffArgs({ base: 'main', head: 'HEAD', scope: 'test' }), [
    'diff',
    'main..HEAD',
    '--',
    'tests/**',
    '**/*.test.*',
    '**/*.spec.*',
    '**/__tests__/**',
  ]);
});

test('captureGitSnapshot & diffGitSnapshots detect edits to clean, untracked, and already-dirty files', () => {
  const repo = initTempGitRepo();
  try {
    // Dirty one tracked file before snapshot
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n');
    const reviewInsideRepo = path.join(repo, '.tmp-review');
    fs.mkdirSync(reviewInsideRepo, { recursive: true });

    const before = captureGitSnapshot(repo, reviewInsideRepo);
    // Writing inside ignoreDir should not trigger mutation
    fs.writeFileSync(path.join(reviewInsideRepo, 'blind-codex.md'), 'review');
    assert.deepEqual(diffGitSnapshots(before, captureGitSnapshot(repo, reviewInsideRepo)), []);

    // Mutating already-dirty file + creating untracked file MUST be detected
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 3;\n');
    fs.writeFileSync(path.join(repo, 'rogue.txt'), 'oops\n');
    const after = captureGitSnapshot(repo, reviewInsideRepo);
    assert.deepEqual(diffGitSnapshots(before, after), ['rogue.txt', 'src/app.ts']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('parseCliArgs parses flags with spaces, equals, and booleans', () => {
  const parsed = parseCliArgs(['review', '--host=claude', '--round', '2', '--allow-self']);
  assert.equal(parsed.command, 'review');
  assert.equal(parsed.flags.host, 'claude');
  assert.equal(parsed.flags.round, '2');
  assert.equal(parsed.flags['allow-self'], true);
});

test('E2E runner handles 3/3 ok, 2/3 partial ok, 1/3 insufficient failure, single-reviewer ok, mutation exit 3, and verify', () => {
  const repo = initTempGitRepo();
  const fakeBin = makeTempDir('mrl-bin-');
  const fakeHome = makeTempDir('mrl-home-');
  const reviewDir = makeTempDir('mrl-rev-');

  try {
    // Configure fake agent home configs
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'model = "gpt-test"\nmodel_reasoning_effort = "xhigh"\n');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({ model: 'fable', effortLevel: 'xhigh' }));
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ model: 'Gemini Test (XHigh)' }));
    fs.mkdirSync(path.join(fakeHome, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.config', 'opencode', 'opencode.json'), JSON.stringify({}));

    // Create fake CLI binaries controlled via FAKE_FAIL_<AGENT> and FAKE_MUTATE_<AGENT> env vars
    writeExecutable(
      path.join(fakeBin, 'codex'),
      `#!/usr/bin/env bash
if [ "\${FAKE_FAIL_CODEX:-}" = "429" ]; then
  echo "HTTP 429 rate limit exceeded" >&2
  exit 1
fi
if [ "\${FAKE_MUTATE_CODEX:-}" = "1" ]; then
  echo "mutated" > mutated-by-codex.txt
fi
OUT=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then OUT="$a"; fi
  prev="$a"
done
if [ -n "$OUT" ]; then printf "Codex finding ok" > "$OUT"; fi
echo '{"type":"thread.started","thread_id":"th-fake"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Codex finding ok"}}'
echo '{"type":"turn.completed","usage":{"output_tokens":10}}'
`,
    );

    writeExecutable(
      path.join(fakeBin, 'agy'),
      `#!/usr/bin/env bash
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
if [ "\${FAKE_FAIL_OPENCODE:-}" = "429" ]; then
  echo '{"type":"error","error":{"message":"429 quota exceeded"}}'
  exit 1
fi
echo '{"type":"step_start","sessionID":"ses_fake"}'
echo '{"type":"text","sessionID":"ses_fake","part":{"text":"OpenCode finding ok"}}'
echo '{"type":"step_finish","sessionID":"ses_fake","part":{"tokens":{"output":15}}}'
`,
    );

    writeExecutable(
      path.join(fakeBin, 'claude'),
      `#!/usr/bin/env bash
echo '{"is_error":false,"session_id":"cl-fake","result":"Claude finding ok","modelUsage":{"claude-fable-5-2":{"canonicalModel":"claude-fable-5-2","costUSD":0.1}}}'
`,
    );

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    };

    // 1. prepare test (with cases/ doc and code+test edits)
    fs.mkdirSync(path.join(repo, 'cases'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'cases', 'case-01.md'), '# Case 01\n');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(repo, 'tests', 'app.test.ts'), 'export const t = 2;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update'], { cwd: repo, stdio: 'ignore' });

    const prep = runRunnerCli(
      ['prepare', '--review-dir', reviewDir, '--base', 'HEAD~1', '--head', 'HEAD', '--scope', 'both', '--cwd', repo],
      { cwd: repo, env: baseEnv },
    );
    assert.equal(prep.exitCode, 0, prep.stderr);
    const prepJson = JSON.parse(prep.stdout);
    assert.ok(prepJson.diffLines > 0);
    assert.deepEqual(prepJson.copiedCaseDirs, ['cases']);
    assert.ok(fs.existsSync(path.join(reviewDir, 'cases', 'cases', 'case-01.md')));

    // 2. 3/3 ok (host=claude -> codex, agy, opencode)
    const promptPath = path.join(reviewDir, 'prompt.txt');
    fs.writeFileSync(promptPath, 'Please review input.diff');
    const r1 = runRunnerCli(
      ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompt-file', promptPath, '--cwd', repo],
      { cwd: repo, env: baseEnv },
    );
    assert.equal(r1.exitCode, 0, r1.stderr);
    const r1Json = JSON.parse(r1.stdout);
    assert.equal(r1Json.succeededCount, 3);
    assert.equal(r1Json.partial, false);
    assert.equal(r1Json.sufficient, true);
    const ocRes = r1Json.results.find((r: { agent: string }) => r.agent === 'opencode');
    assert.equal(ocRes.model, 'fakeprov/fake-oc-model');
    assert.equal(ocRes.effort, 'max');

    // 3. 2/3 partial ok (codex 429, agy + opencode ok -> exit 0, partial: true)
    const r2 = runRunnerCli(
      ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '2', '--prompt-file', promptPath, '--cwd', repo],
      { cwd: repo, env: { ...baseEnv, FAKE_FAIL_CODEX: '429' } },
    );
    assert.equal(r2.exitCode, 0, r2.stderr);
    const r2Json = JSON.parse(r2.stdout);
    assert.equal(r2Json.succeededCount, 2);
    assert.equal(r2Json.partial, true);
    assert.equal(r2Json.sufficient, true);
    assert.equal(r2Json.results.find((r: { agent: string }) => r.agent === 'codex').status, 'rate_limited');

    // 4. 1/3 insufficient (codex 429 + agy error -> exit 2!)
    const r3 = runRunnerCli(
      ['review', '--host', 'claude', '--review-dir', reviewDir, '--round', '3', '--prompt-file', promptPath, '--cwd', repo],
      { cwd: repo, env: { ...baseEnv, FAKE_FAIL_CODEX: '429', FAKE_FAIL_AGY: 'error' } },
    );
    assert.equal(r3.exitCode, 2);
    const r3Json = JSON.parse(r3.stdout);
    assert.equal(r3Json.succeededCount, 1);
    assert.equal(r3Json.sufficient, false);

    // 5. Explicit single-reviewer review: 1/1 ok -> exit 0
    const rSingle = runRunnerCli(
      ['review', '--reviewers', 'claude', '--review-dir', reviewDir, '--round', '4', '--prompt-file', promptPath, '--cwd', repo],
      { cwd: repo, env: baseEnv },
    );
    assert.equal(rSingle.exitCode, 0, rSingle.stderr);
    const rSingleJson = JSON.parse(rSingle.stdout);
    assert.equal(rSingleJson.minRequiredSuccess, 1);
    assert.equal(rSingleJson.results[0].model, 'claude-fable-5-2');

    // 6. verify subcommand: valid prompts succeed; typo prompt filename rejected
    const verifyPrompts = path.join(reviewDir, 'vprompts');
    fs.mkdirSync(verifyPrompts, { recursive: true });
    fs.writeFileSync(path.join(verifyPrompts, 'agy.txt'), 'Verify item #1');
    fs.writeFileSync(path.join(verifyPrompts, 'opencode.txt'), 'Verify item #2');
    const vOk = runRunnerCli(
      ['verify', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompts-dir', verifyPrompts, '--cwd', repo],
      { cwd: repo, env: baseEnv },
    );
    assert.equal(vOk.exitCode, 0, vOk.stderr);
    const vOkJson = JSON.parse(vOk.stdout);
    assert.deepEqual(vOkJson.requestedReviewers, ['agy', 'opencode']);

    fs.writeFileSync(path.join(verifyPrompts, 'typo.txt'), 'oops');
    const vBad = runRunnerCli(
      ['verify', '--host', 'claude', '--review-dir', reviewDir, '--round', '1', '--prompts-dir', verifyPrompts, '--cwd', repo],
      { cwd: repo, env: baseEnv },
    );
    assert.equal(vBad.exitCode, 1);
    assert.match(vBad.stderr, /Unknown verify prompt file/);

    // 7. Workspace mutation detection -> exit 3
    const rMut = runRunnerCli(
      ['review', '--reviewers', 'codex', '--review-dir', reviewDir, '--round', '5', '--prompt-file', promptPath, '--cwd', repo],
      { cwd: repo, env: { ...baseEnv, FAKE_MUTATE_CODEX: '1' } },
    );
    assert.equal(rMut.exitCode, 3);
    const rMutJson = JSON.parse(rMut.stdout);
    assert.equal(rMutJson.workspaceMutated, true);
    assert.deepEqual(rMutJson.mutatedFiles, ['mutated-by-codex.txt']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(fakeBin, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(reviewDir, { recursive: true, force: true });
  }
});
