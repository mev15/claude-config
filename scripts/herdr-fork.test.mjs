import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'skills', 'hfork', 'scripts', 'herdr-fork.sh');

function createMockBin(tmpDir, { recordFile, waitDelay = '0.25', customSetsid = null }) {
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const mockHerdr = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${recordFile}"
case "\${1:-} \${2:-}" in
  "agent wait")
    sleep ${waitDelay}
    echo '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"idle"}}}'
    ;;
  "tab create")
    echo '{"id":"cli:tab:create","result":{"root_pane":{"pane_id":"w9:p99"}}}'
    ;;
  "agent start")
    echo '{"id":"cli:agent:start","result":{"agent":{"pane_id":"w9:p99","interactive_ready":true}}}'
    ;;
  "agent prompt")
    echo '{"id":"cli:agent:prompt","result":{"type":"agent_prompted"}}'
    ;;
  "notification show")
    echo '{}'
    ;;
  *)
    echo '{}'
    ;;
esac
`;
  const herdrPath = path.join(binDir, 'herdr');
  fs.writeFileSync(herdrPath, mockHerdr, { mode: 0o755 });

  if (customSetsid !== null) {
    const setsidPath = path.join(binDir, 'setsid');
    fs.writeFileSync(setsidPath, customSetsid, { mode: 0o755 });
  }

  return binDir;
}

/**
 * Run herdr-fork.sh in its own process group and immediately SIGKILL -pgid on exit,
 * mirroring AGY run_command's process-group teardown behavior.
 */
function runWithPgKillOnExit(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT_PATH, ...args], {
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (err) {
        if (err.code !== 'ESRCH') throw err;
      }
      resolve({ code, stdout, stderr });
    });
  });
}

async function waitForFileMatch(filePath, pattern, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (pattern.test(content)) return content;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const actual = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '<missing>';
  throw new Error(`Timed out waiting for ${pattern} in ${filePath}; actual:\n${actual}`);
}

function makeBaseEnv(binDir, overrides = {}) {
  const clean = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: process.env.HOME,
    HERDR_ENV: '1',
    HERDR_WORKSPACE_ID: 'w9',
    HERDR_PANE_ID: 'w9:p1',
  };
  return { ...clean, ...overrides };
}

test('agy worker survives immediate SIGKILL -pgid after parent exit and completes full fork', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfork-test-agy-'));
  const recordFile = path.join(tmpDir, 'herdr-calls.log');
  const label = `test-agy-${process.pid}-${Date.now()}`;
  const sessionId = `agy-sess-${process.pid}-${Date.now()}`;
  const logFile = `/tmp/herdr-hfork-agy-${label}.log`;
  const lockFile = `/tmp/herdr-hfork-agy-${sessionId}.lock`;

  try {
    // Seed stale log content to verify synchronous truncation before spawn
    fs.writeFileSync(logFile, '[stale] worker start stale-entry\n');

    const binDir = createMockBin(tmpDir, { recordFile });
    const res = await runWithPgKillOnExit(
      ['--session', '${CLAUDE_SESSION_ID}', '--label', label],
      makeBaseEnv(binDir, {
        ANTIGRAVITY_CONVERSATION_ID: sessionId,
        ANTIGRAVITY_AGENT: '1',
      }),
    );

    assert.equal(res.code, 0, `expected exit 0, got ${res.code}: ${res.stderr}`);
    assert.match(res.stdout, /OK \[agy\]:/);

    const logContent = await waitForFileMatch(logFile, /worker done pane=w9:p99/);
    assert.doesNotMatch(logContent, /stale-entry/);
    assert.match(logContent, new RegExp(`worker start agent=agy session=${sessionId}`));

    const calls = fs.readFileSync(recordFile, 'utf8').trim().split('\n');
    assert.equal(calls[0], 'agent wait w9:p1 --until idle --until done --timeout 30000');
    assert.match(calls[1], new RegExp(`^tab create --workspace w9 --cwd .* --label ${label} --focus$`));
    assert.equal(calls[2], `agent start ${label} --kind agy --pane w9:p99 -- --resume ${sessionId}`);
    assert.equal(calls[3], 'agent prompt w9:p99 /fork');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(logFile, { force: true });
    fs.rmSync(lockFile, { force: true });
  }
});

test('claude and codex workers survive immediate SIGKILL -pgid and run expected commands', async () => {
  for (const tc of [
    {
      agent: 'claude',
      sessionId: `claude-sess-${process.pid}-${Date.now()}`,
      envExtra: (sid) => ({ CLAUDE_CODE_SESSION_ID: sid }),
      expectedStart: (label, sid) => `agent start ${label} --kind claude --pane w9:p99 -- --resume ${sid} --fork-session`,
    },
    {
      agent: 'codex',
      sessionId: `codex-sess-${process.pid}-${Date.now()}`,
      envExtra: (sid) => ({ CODEX_THREAD_ID: sid }),
      expectedStart: (label, sid) => `agent start ${label} --kind codex --pane w9:p99 -- fork ${sid}`,
    },
  ]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `hfork-test-${tc.agent}-`));
    const recordFile = path.join(tmpDir, 'herdr-calls.log');
    const label = `test-${tc.agent}-${process.pid}-${Date.now()}`;
    const logFile = `/tmp/herdr-hfork-${tc.agent}-${label}.log`;
    const lockFile = `/tmp/herdr-hfork-${tc.agent}-${tc.sessionId}.lock`;

    try {
      const binDir = createMockBin(tmpDir, { recordFile });
      const res = await runWithPgKillOnExit(
        ['--label', label],
        makeBaseEnv(binDir, tc.envExtra(tc.sessionId)),
      );

      assert.equal(res.code, 0, `[${tc.agent}] expected exit 0: ${res.stderr}`);
      assert.match(res.stdout, new RegExp(`OK \\[${tc.agent}\\]:`));

      await waitForFileMatch(logFile, /worker done pane=w9:p99/);
      const calls = fs.readFileSync(recordFile, 'utf8').trim().split('\n');
      assert.equal(calls.length, 3, `[${tc.agent}] unexpected calls: ${calls.join(' | ')}`);
      assert.equal(calls[0], 'agent wait w9:p1 --until idle --until done --timeout 30000');
      assert.equal(calls[2], tc.expectedStart(label, tc.sessionId));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(logFile, { force: true });
      fs.rmSync(lockFile, { force: true });
    }
  }
});

test('fallback setsid without -f support still detaches and survives SIGKILL -pgid', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfork-test-nofork-'));
  const recordFile = path.join(tmpDir, 'herdr-calls.log');
  const label = `test-nofork-${process.pid}-${Date.now()}`;
  const sessionId = `agy-nofork-${process.pid}-${Date.now()}`;
  const logFile = `/tmp/herdr-hfork-agy-${label}.log`;
  const lockFile = `/tmp/herdr-hfork-agy-${sessionId}.lock`;

  const realSetsid = '/usr/bin/setsid';
  const compatSetsid = `#!/usr/bin/env bash
if [ "\${1:-}" = "-f" ]; then
  echo "setsid: invalid option -- 'f'" >&2
  exit 1
fi
exec "${realSetsid}" "$@"
`;

  try {
    const binDir = createMockBin(tmpDir, { recordFile, customSetsid: compatSetsid });
    const res = await runWithPgKillOnExit(
      ['--label', label],
      makeBaseEnv(binDir, { ANTIGRAVITY_CONVERSATION_ID: sessionId }),
    );

    assert.equal(res.code, 0, `expected exit 0: ${res.stderr}`);
    await waitForFileMatch(logFile, /worker done pane=w9:p99/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(logFile, { force: true });
    fs.rmSync(lockFile, { force: true });
  }
});

test('worker startup failure returns non-zero and clears dedup lock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfork-test-fail-'));
  const recordFile = path.join(tmpDir, 'herdr-calls.log');
  const label = `test-fail-${process.pid}-${Date.now()}`;
  const sessionId = `agy-fail-${process.pid}-${Date.now()}`;
  const logFile = `/tmp/herdr-hfork-agy-${label}.log`;
  const lockFile = `/tmp/herdr-hfork-agy-${sessionId}.lock`;

  const brokenSetsid = `#!/usr/bin/env bash
if [ "\${1:-}" = "-f" ] && [ "\${2:-}" = "true" ]; then
  exit 0
fi
echo "simulated setsid failure" >&2
exit 0
`;

  try {
    const binDir = createMockBin(tmpDir, { recordFile, customSetsid: brokenSetsid });
    const res = await runWithPgKillOnExit(
      ['--label', label],
      makeBaseEnv(binDir, { ANTIGRAVITY_CONVERSATION_ID: sessionId }),
    );

    assert.notEqual(res.code, 0, 'expected non-zero exit when worker fails to start');
    assert.match(res.stderr, /启动超时/);
    assert.match(res.stderr, /simulated setsid failure/);
    assert.equal(fs.existsSync(lockFile), false, 'lock file should be removed on startup failure');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(logFile, { force: true });
    fs.rmSync(lockFile, { force: true });
  }
});
