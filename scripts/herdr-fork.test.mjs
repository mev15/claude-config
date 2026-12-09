import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'skills', 'hfork', 'scripts', 'herdr-fork.sh');

function createMockBin(
  tmpDir,
  {
    recordFile,
    parentExitedFile = null,
    waitDoneFile = null,
    customSetsid = null,
    srcFocused = true,
  },
) {
  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const waitLogic = parentExitedFile
    ? `
    waited=0
    while [ ! -f "${parentExitedFile}" ]; do
      waited=$((waited + 1))
      if [ "$waited" -ge 100 ]; then
        echo '{"error":{"code":"timeout","message":"parent did not exit before agent wait"}}' >&2
        exit 1
      fi
      sleep 0.05
    done
`
    : '    sleep 0.1\n';

  const markWaitDone = waitDoneFile ? `    printf '%s\\n' "done" > "${waitDoneFile}"\n` : '';

  const tabCreateCheck = parentExitedFile
    ? `
    if [ ! -f "${parentExitedFile}" ]; then
      echo '{"error":{"code":"sync_violation","message":"tab create ran before parent exited"}}' >&2
      exit 1
    fi
`
    : '';

  let paneCurrentLogic;
  if (srcFocused === 'error') {
    paneCurrentLogic = `    echo '{"error":{"code":"pane_not_found","message":"pane not found"}}' >&2
    exit 1`;
  } else if (srcFocused === 'stdout-true-exit-1') {
    paneCurrentLogic = `    echo '{"id":"cli:pane:current","result":{"pane":{"pane_id":"w9:p1","focused":true}}}'
    exit 1`;
  } else if (srcFocused === 'focus-lost-during-wait') {
    paneCurrentLogic = `    if [ -n "${waitDoneFile ?? ''}" ] && [ -f "${waitDoneFile ?? ''}" ]; then
      echo '{"id":"cli:pane:current","result":{"pane":{"pane_id":"w9:p1","focused":false}}}'
    else
      echo '{"id":"cli:pane:current","result":{"pane":{"pane_id":"w9:p1","focused":true}}}'
    fi`;
  } else {
    const waitGate = waitDoneFile
      ? `    if [ ! -f "${waitDoneFile}" ]; then
      echo '{"error":{"code":"order_violation","message":"pane current ran before agent wait completed"}}' >&2
      exit 1
    fi
`
      : '';
    paneCurrentLogic = `${waitGate}    echo '{"id":"cli:pane:current","result":{"pane":{"pane_id":"w9:p1","focused":${srcFocused ? 'true' : 'false'}}}}'`;
  }

  const mockHerdr = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${recordFile}"
case "\${1:-} \${2:-}" in
  "agent wait")
${waitLogic}${markWaitDone}    echo '{"id":"cli:agent:wait","result":{"agent":{"agent_status":"idle"}}}'
    ;;
  "pane current")
${paneCurrentLogic}
    ;;
  "tab create")
${tabCreateCheck}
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
 * Run herdr-fork.sh in its own process group and immediately SIGKILL -pgid on
 * parent `exit` (not `close`, so descendants holding stdio pipes cannot delay
 * the kill), mirroring AGY run_command's process-group teardown behavior.
 * If `parentExitedFile` is provided, writes it right after SIGKILL so mock
 * `herdr agent wait` can prove the parent returned asynchronously before the
 * worker finished waiting.
 */
function runWithPgKillOnExit(args, env, { parentExitedFile = null, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT_PATH, ...args], {
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exitCode = null;
    let exitSignal = null;

    const killGroup = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (err) {
        if (err.code !== 'ESRCH') throw err;
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killGroup();
      reject(new Error(`herdr-fork.sh timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      killGroup();
      if (!settled && parentExitedFile) {
        fs.writeFileSync(parentExitedFile, `${Date.now()}\n`);
      }
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: exitCode ?? code,
        signal: exitSignal ?? signal,
        stdout,
        stderr,
      });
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

function cleanupGateFiles(logFile) {
  const dir = path.dirname(logFile);
  const prefix = `${path.basename(logFile)}.`;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix) && name.endsWith('.gate')) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }
}

function extractPaneCurrentCalls(calls) {
  return calls.filter((c) => c === 'pane current' || c.startsWith('pane current '));
}

test('agy worker detaches before parent exit, survives immediate SIGKILL -pgid, and completes async fork', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfork-test-agy-'));
  const recordFile = path.join(tmpDir, 'herdr-calls.log');
  const parentExitedFile = path.join(tmpDir, 'parent-exited');
  const waitDoneFile = path.join(tmpDir, 'wait-done');
  const label = `test-agy-${process.pid}-${Date.now()}`;
  const sessionId = `agy-sess-${process.pid}-${Date.now()}`;
  const logFile = `/tmp/herdr-hfork-agy-${label}.log`;
  const lockFile = `/tmp/herdr-hfork-agy-${sessionId}.lock`;

  try {
    fs.writeFileSync(logFile, '[stale] worker start stale-entry\n');

    const binDir = createMockBin(tmpDir, { recordFile, parentExitedFile, waitDoneFile, srcFocused: true });
    const res = await runWithPgKillOnExit(
      ['--session', '${CLAUDE_SESSION_ID}', '--label', label],
      makeBaseEnv(binDir, {
        ANTIGRAVITY_CONVERSATION_ID: sessionId,
        ANTIGRAVITY_AGENT: '1',
      }),
      { parentExitedFile },
    );

    assert.equal(res.code, 0, `expected exit 0, got ${res.code}: ${res.stderr}`);
    assert.match(res.stdout, /OK \[agy\]:/);

    const logContent = await waitForFileMatch(logFile, /worker done pane=w9:p99/);
    assert.equal(fs.existsSync(parentExitedFile), true, 'parentExitedFile should be written on parent exit');
    assert.equal(fs.existsSync(waitDoneFile), true, 'agent wait should finish before pane current');
    assert.doesNotMatch(logContent, /warn: wait idle\/done timed out or failed/);
    assert.doesNotMatch(logContent, /stale-entry/);
    assert.match(logContent, new RegExp(`worker start agent=agy session=${sessionId}`));

    const calls = fs.readFileSync(recordFile, 'utf8').trim().split('\n');
    assert.equal(calls.length, 5, `unexpected calls: ${calls.join(' | ')}`);
    assert.equal(calls[0], 'agent wait w9:p1 --until idle --until done --timeout 30000');
    assert.equal(calls[1], 'pane current --pane w9:p1');
    assert.match(calls[2], new RegExp(`^tab create --workspace w9 --cwd .* --label ${label} --focus$`));
    assert.equal(calls[3], `agent start ${label} --kind agy --pane w9:p99 -- --resume ${sessionId}`);
    assert.equal(calls[4], 'agent prompt w9:p99 /fork');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(logFile, { force: true });
    fs.rmSync(lockFile, { force: true });
    cleanupGateFiles(logFile);
  }
});

test('claude and codex workers survive immediate SIGKILL -pgid and complete async fork', async () => {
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
    const parentExitedFile = path.join(tmpDir, 'parent-exited');
    const waitDoneFile = path.join(tmpDir, 'wait-done');
    const label = `test-${tc.agent}-${process.pid}-${Date.now()}`;
    const logFile = `/tmp/herdr-hfork-${tc.agent}-${label}.log`;
    const lockFile = `/tmp/herdr-hfork-${tc.agent}-${tc.sessionId}.lock`;

    try {
      const binDir = createMockBin(tmpDir, { recordFile, parentExitedFile, waitDoneFile, srcFocused: true });
      const res = await runWithPgKillOnExit(
        ['--label', label],
        makeBaseEnv(binDir, tc.envExtra(tc.sessionId)),
        { parentExitedFile },
      );

      assert.equal(res.code, 0, `[${tc.agent}] expected exit 0: ${res.stderr}`);
      assert.match(res.stdout, new RegExp(`OK \\[${tc.agent}\\]:`));

      const logContent = await waitForFileMatch(logFile, /worker done pane=w9:p99/);
      assert.equal(fs.existsSync(parentExitedFile), true, `[${tc.agent}] parentExitedFile should exist`);
      assert.equal(fs.existsSync(waitDoneFile), true, `[${tc.agent}] waitDoneFile should exist`);
      assert.doesNotMatch(logContent, /warn: wait idle\/done timed out or failed/);
      const calls = fs.readFileSync(recordFile, 'utf8').trim().split('\n');
      assert.equal(calls.length, 4, `[${tc.agent}] unexpected calls: ${calls.join(' | ')}`);
      assert.equal(calls[0], 'agent wait w9:p1 --until idle --until done --timeout 30000');
      assert.equal(calls[1], 'pane current --pane w9:p1');
      assert.match(calls[2], new RegExp(`^tab create --workspace w9 --cwd .* --label ${label} --focus$`));
      assert.equal(calls[3], tc.expectedStart(label, tc.sessionId));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(logFile, { force: true });
      fs.rmSync(lockFile, { force: true });
      cleanupGateFiles(logFile);
    }
  }
});

test('focus policy avoids stealing focus when source pane is unfocused and honors explicit overrides', async () => {
  const cases = [
    {
      name: 'auto-unfocused',
      extraArgs: [],
      envOverrides: {},
      srcFocused: false,
      expectPaneQuery: true,
      expectedFlag: '--no-focus',
    },
    {
      name: 'auto-focus-lost-during-wait',
      extraArgs: [],
      envOverrides: {},
      srcFocused: 'focus-lost-during-wait',
      expectPaneQuery: true,
      expectedFlag: '--no-focus',
    },
    {
      name: 'auto-pane-query-error',
      extraArgs: [],
      envOverrides: {},
      srcFocused: 'error',
      expectPaneQuery: true,
      expectedFlag: '--no-focus',
    },
    {
      name: 'auto-pane-query-stdout-true-exit-1',
      extraArgs: [],
      envOverrides: {},
      srcFocused: 'stdout-true-exit-1',
      expectPaneQuery: true,
      expectedFlag: '--no-focus',
    },
    {
      name: 'auto-no-src-pane',
      extraArgs: [],
      envOverrides: { HERDR_PANE_ID: '' },
      srcFocused: true,
      expectPaneQuery: false,
      expectedFlag: '--no-focus',
    },
    {
      name: 'explicit-no-focus',
      extraArgs: ['--no-focus'],
      envOverrides: {},
      srcFocused: true,
      expectPaneQuery: false,
      expectedFlag: '--no-focus',
    },
    {
      name: 'explicit-focus',
      extraArgs: ['--focus'],
      envOverrides: {},
      srcFocused: false,
      expectPaneQuery: false,
      expectedFlag: '--focus',
    },
    {
      name: 'sync-explicit-no-focus',
      extraArgs: ['--sync', '--no-focus'],
      envOverrides: {},
      srcFocused: true,
      expectPaneQuery: false,
      expectedFlag: '--no-focus',
      sync: true,
    },
  ];

  for (const tc of cases) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `hfork-test-${tc.name}-`));
    const recordFile = path.join(tmpDir, 'herdr-calls.log');
    const parentExitedFile = path.join(tmpDir, 'parent-exited');
    const waitDoneFile = path.join(tmpDir, 'wait-done');
    const label = `test-${tc.name}-${process.pid}-${Date.now()}`;
    const sessionId = `claude-${tc.name}-${process.pid}-${Date.now()}`;
    const logFile = `/tmp/herdr-hfork-claude-${label}.log`;
    const lockFile = `/tmp/herdr-hfork-claude-${sessionId}.lock`;
    const hasSrcWait = !tc.sync && tc.envOverrides.HERDR_PANE_ID !== '';

    try {
      const binDir = createMockBin(tmpDir, {
        recordFile,
        parentExitedFile: hasSrcWait ? parentExitedFile : null,
        waitDoneFile: hasSrcWait ? waitDoneFile : null,
        srcFocused: tc.srcFocused,
      });
      const res = await runWithPgKillOnExit(
        ['--label', label, ...tc.extraArgs],
        makeBaseEnv(binDir, { CLAUDE_CODE_SESSION_ID: sessionId, ...tc.envOverrides }),
        { parentExitedFile: hasSrcWait ? parentExitedFile : null },
      );

      assert.equal(res.code, 0, `[${tc.name}] expected exit 0: ${res.stderr}`);
      if (tc.sync) {
        assert.match(res.stdout, new RegExp(`created tab label=${label} pane=w9:p99 focus=${tc.expectedFlag}`));
      } else {
        const logContent = await waitForFileMatch(logFile, /worker done pane=w9:p99/);
        assert.match(logContent, new RegExp(`created tab label=${label} pane=w9:p99 focus=${tc.expectedFlag}`));
        if (hasSrcWait) {
          assert.equal(fs.existsSync(waitDoneFile), true, `[${tc.name}] waitDoneFile should exist`);
          assert.doesNotMatch(logContent, /warn: wait idle\/done timed out or failed/);
        }
      }

      const calls = fs.readFileSync(recordFile, 'utf8').trim().split('\n');
      const paneQueries = extractPaneCurrentCalls(calls);
      if (tc.expectPaneQuery) {
        assert.deepEqual(paneQueries, ['pane current --pane w9:p1'], `[${tc.name}] unexpected pane queries: ${calls.join(' | ')}`);
      } else {
        assert.deepEqual(paneQueries, [], `[${tc.name}] expected no pane current calls: ${calls.join(' | ')}`);
      }

      const tabCreateCall = calls.find((c) => c.startsWith('tab create '));
      assert.ok(tabCreateCall, `[${tc.name}] missing tab create call`);
      assert.match(
        tabCreateCall,
        new RegExp(`^tab create --workspace w9 --cwd .* --label ${label} ${tc.expectedFlag}$`),
        `[${tc.name}] unexpected tab create args: ${tabCreateCall}`,
      );
      if (tc.expectPaneQuery) {
        const waitIdx = calls.findIndex((c) => c.startsWith('agent wait '));
        const queryIdx = calls.findIndex((c) => c === 'pane current --pane w9:p1');
        const createIdx = calls.findIndex((c) => c.startsWith('tab create '));
        assert.ok(
          waitIdx >= 0 && waitIdx < queryIdx && queryIdx < createIdx,
          `[${tc.name}] pane current must run after agent wait and before tab create: ${calls.join(' | ')}`,
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(logFile, { force: true });
      fs.rmSync(lockFile, { force: true });
      cleanupGateFiles(logFile);
    }
  }
});

test('fallback setsid without -f support preserves focus override, truncates stale log, and survives SIGKILL -pgid', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hfork-test-nofork-'));
  const recordFile = path.join(tmpDir, 'herdr-calls.log');
  const parentExitedFile = path.join(tmpDir, 'parent-exited');
  const waitDoneFile = path.join(tmpDir, 'wait-done');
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
sleep 0.15
exec "${realSetsid}" "$@"
`;

  try {
    // Seed stale marker + delay fallback setsid: parent must truncate first, wait for real worker start,
    // and forward --no-focus so even a focused source pane does not trigger pane current or --focus.
    fs.writeFileSync(logFile, '[stale] worker start stale-fallback\n');

    const binDir = createMockBin(tmpDir, {
      recordFile,
      parentExitedFile,
      waitDoneFile,
      customSetsid: compatSetsid,
      srcFocused: true,
    });
    const res = await runWithPgKillOnExit(
      ['--label', label, '--no-focus'],
      makeBaseEnv(binDir, { ANTIGRAVITY_CONVERSATION_ID: sessionId }),
      { parentExitedFile },
    );

    assert.equal(res.code, 0, `expected exit 0: ${res.stderr}`);
    const logContent = await waitForFileMatch(logFile, /worker done pane=w9:p99/);
    assert.equal(fs.existsSync(parentExitedFile), true, 'parentExitedFile should exist in fallback path');
    assert.equal(fs.existsSync(waitDoneFile), true, 'waitDoneFile should exist in fallback path');
    assert.doesNotMatch(logContent, /warn: wait idle\/done timed out or failed/);
    assert.doesNotMatch(logContent, /stale-fallback/);
    assert.match(logContent, new RegExp(`worker start agent=agy session=${sessionId}`));

    const calls = fs.readFileSync(recordFile, 'utf8').trim().split('\n');
    assert.deepEqual(extractPaneCurrentCalls(calls), [], `expected no pane current calls: ${calls.join(' | ')}`);
    const tabCreateCall = calls.find((c) => c.startsWith('tab create '));
    assert.match(tabCreateCall, new RegExp(`^tab create --workspace w9 --cwd .* --label ${label} --no-focus$`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(logFile, { force: true });
    fs.rmSync(lockFile, { force: true });
    cleanupGateFiles(logFile);
  }
});

test('stale log marker does not mask worker startup failure and dedup lock is cleared', async () => {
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
    // Pre-seed stale 'worker start ' marker: without synchronous truncation before spawn,
    // readiness polling would falsely succeed even though the new worker never started.
    fs.writeFileSync(logFile, '[stale] worker start should-be-truncated\n');

    const binDir = createMockBin(tmpDir, { recordFile, customSetsid: brokenSetsid });
    const res = await runWithPgKillOnExit(
      ['--label', label],
      makeBaseEnv(binDir, { ANTIGRAVITY_CONVERSATION_ID: sessionId }),
    );

    assert.notEqual(res.code, 0, 'expected non-zero exit when worker fails to start');
    assert.match(res.stderr, /启动超时/);
    assert.match(res.stderr, /simulated setsid failure/);
    assert.doesNotMatch(res.stderr, /should-be-truncated/);
    assert.equal(fs.existsSync(lockFile), false, 'lock file should be removed on startup failure');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(logFile, { force: true });
    fs.rmSync(lockFile, { force: true });
    cleanupGateFiles(logFile);
  }
});
