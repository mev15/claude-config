import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mergeJson,
  redactJson,
  mergeCodexToml,
  codexOverlayToSections,
  parseArgs,
  syncConfigs,
  planHookSyncCommands,
} from './sync-config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('mergeJson deep-merges objects, deduplicates arrays in order, and does not mutate inputs', () => {
  const target = {
    model: 'private-model',
    permissions: {
      allow: ['command(custom)', 'command(gh)'],
      defaultMode: 'default',
    },
    extra: { keep: true },
  };
  const patch = {
    permissions: {
      allow: ['command(gh)', 'command(cp)'],
      defaultMode: 'auto',
    },
    theme: 'dark',
  };

  const merged = mergeJson(target, patch);
  assert.deepEqual(merged, {
    model: 'private-model',
    permissions: {
      allow: ['command(custom)', 'command(gh)', 'command(cp)'],
      defaultMode: 'auto',
    },
    extra: { keep: true },
    theme: 'dark',
  });
  // Original objects remain unmutated
  assert.deepEqual(target.permissions.allow, ['command(custom)', 'command(gh)']);
  assert.equal(target.permissions.defaultMode, 'default');
  assert.equal('theme' in target, false);
});

test('redactJson masks sensitive keys recursively while keeping non-sensitive fields intact', () => {
  const sample = {
    url: 'https://example.invalid',
    api_key: 'dummy-value',
    nested: {
      Authorization: 'dummy-header',
      token: 'dummy-token',
      safe: 'visible',
    },
  };
  assert.deepEqual(redactJson(sample), {
    url: 'https://example.invalid',
    api_key: '<redacted>',
    nested: {
      Authorization: '<redacted>',
      token: '<redacted>',
      safe: 'visible',
    },
  });
});

test('mergeCodexToml updates target keys in place, keeps root keys before first table, and preserves private sections', () => {
  const existing = [
    '# local comment',
    'model = "my-local-model"',
    'approval_policy = "untrusted"',
    '',
    '[projects."/workspace/demo"]',
    'trust_level = "trusted"',
    '',
    '[features]',
    'memories = true',
    'custom_flag = true',
    '',
    '[hooks.state."plugin:session_start:0:0"]',
    'trusted_hash = "sha256:abc"',
    '',
    '[[custom_array]]',
    'name = "keep-me"',
    '',
    '[mcp_servers.private]',
    'url = "https://example.invalid/mcp"',
    'http_headers = { Authorization = "dummy-value" }',
    '',
  ].join('\n');

  const base = [
    'model_reasoning_effort = "xhigh"',
    'approval_policy = "on-request"',
    '',
    '[features]',
    'hooks = true',
    'memories = false',
    '',
    '[auto_review]',
    'policy = "safe policy"',
    '',
  ].join('\n');

  const first = mergeCodexToml(existing, base);
  assert.equal(first.changed, true);

  // Root keys must stay before the first [table]
  const firstTableIdx = first.content.indexOf('[projects."/workspace/demo"]');
  const effortIdx = first.content.indexOf('model_reasoning_effort = "xhigh"');
  assert.ok(effortIdx > 0 && effortIdx < firstTableIdx, 'root key must precede first table');

  // Unmentioned keys, comments, projects, hooks.state, array-of-tables, and mcp_servers preserved verbatim
  assert.match(first.content, /^# local comment/m);
  assert.match(first.content, /^model = "my-local-model"$/m);
  assert.match(first.content, /^approval_policy = "on-request"$/m);
  assert.match(first.content, /^memories = false$/m);
  assert.match(first.content, /^custom_flag = true$/m);
  assert.match(first.content, /^hooks = true$/m);
  assert.match(first.content, /\[hooks\.state\."plugin:session_start:0:0"\]\ntrusted_hash = "sha256:abc"/);
  assert.match(first.content, /\[\[custom_array\]\]\nname = "keep-me"/);
  assert.match(first.content, /\[mcp_servers\.private\]\nurl = "https:\/\/example\.invalid\/mcp"/);
  assert.match(first.content, /\[auto_review\]\npolicy = "safe policy"/);

  // Second merge must be 100% idempotent
  const second = mergeCodexToml(first.content, base);
  assert.equal(second.changed, false);
  assert.deepEqual(second.changes, []);
  assert.equal(second.content, first.content);

  // Tightly packed existing file with zero semantic differences must not trigger whitespace-only diff
  const tightExisting = 'approval_policy = "on-request"\n[features]\nmemories = false\n';
  const tightBase = 'approval_policy = "on-request"\n\n[features]\nmemories = false\n';
  const noOp = mergeCodexToml(tightExisting, tightBase);
  assert.equal(noOp.changed, false);
  assert.deepEqual(noOp.changes, []);
  assert.equal(noOp.content, tightExisting);
});

test('mergeCodexToml initializes from empty file and applies local overlay', () => {
  const base = 'approval_policy = "on-request"\n\n[features]\nmemories = false\n';
  const overlay = codexOverlayToSections({
    root: { model: 'local-preferred-model' },
    features: { custom: true },
  });
  const res = mergeCodexToml('', base, overlay);
  assert.equal(res.changed, true);
  assert.match(res.content, /^model = "local-preferred-model"$/m);
  assert.match(res.content, /^approval_policy = "on-request"$/m);
  assert.match(res.content, /^custom = true$/m);
  assert.equal(mergeCodexToml(res.content, base, overlay).changed, false);
});

test('syncConfigs dry-run makes no writes, apply merges safely and is idempotent, and secrets stay redacted', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-config-test-'));
  try {
    // Seed realistic pre-existing target machine configs containing private state & credentials
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'herdr-hook' }] }] },
        modelSettings: { 'local-model': { effortLevel: 'high' } },
        autoMemoryEnabled: true,
      }, null, 2),
    );

    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'config.toml'),
      [
        'model = "local-codex-model"',
        '[projects."/tmp/local-repo"]',
        'trust_level = "trusted"',
        '[hooks.state."x"]',
        'enabled = true',
        '[mcp_servers.local]',
        'http_headers = { Authorization = "dummy-auth-value" }',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    fs.mkdirSync(path.join(tmpHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        model: 'local-agy-model',
        trustedWorkspaces: ['/tmp/local-repo'],
        permissions: { allow: ['command(git -C /tmp/local-repo status)', 'command(gh)'] },
      }, null, 2),
      { mode: 0o600 },
    );

    fs.mkdirSync(path.join(tmpHome, '.openviking'), { recursive: true });
    const fakeOvKey = 'dummy-ov-credential-value';
    fs.writeFileSync(
      path.join(tmpHome, '.openviking', 'ovcli.conf'),
      JSON.stringify({
        url: 'https://ov.example.invalid:1933',
        api_key: fakeOvKey,
        plugin: { autoRecall: true },
      }, null, 2),
      { mode: 0o600 },
    );

    // 1. Dry-run must not modify files and must not leak credentials in change summaries
    const dry = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, apply: false });
    assert.ok(dry.results.every((r) => r.status === 'would-update'));
    const allSummaryText = dry.results.flatMap((r) => r.changes).join('\n');
    assert.equal(allSummaryText.includes(fakeOvKey), false);
    assert.equal(allSummaryText.includes('dummy-auth-value'), false);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'config.json')), false);

    // 2. Apply writes merged configs while preserving private fields & 0600 permissions
    const applied = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, apply: true, backup: true });
    assert.ok(applied.results.every((r) => r.status === 'updated'));

    const claudeAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.claude', 'settings.json'), 'utf8'));
    assert.equal(claudeAfter.autoMemoryEnabled, false);
    assert.equal(claudeAfter.permissions.defaultMode, 'auto');
    assert.deepEqual(claudeAfter.hooks.SessionStart[0].hooks[0].command, 'herdr-hook');
    assert.deepEqual(claudeAfter.modelSettings, { 'local-model': { effortLevel: 'high' } });

    const agyAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    assert.equal(agyAfter.model, 'local-agy-model');
    assert.deepEqual(agyAfter.trustedWorkspaces, ['/tmp/local-repo']);
    assert.equal(agyAfter.permissions.allow[0], 'command(git -C /tmp/local-repo status)');
    assert.equal(agyAfter.permissions.allow.filter((x) => x === 'command(gh)').length, 1);
    assert.ok(agyAfter.permissions.allow.includes('mcp(openviking-memory_openviking/read)'));

    const agyCfgAfter = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'config.json'), 'utf8'));
    assert.equal(agyCfgAfter.plugins.swarm.enabled, true);

    const ovPath = path.join(tmpHome, '.openviking', 'ovcli.conf');
    const ovAfter = JSON.parse(fs.readFileSync(ovPath, 'utf8'));
    assert.equal(ovAfter.url, 'https://ov.example.invalid:1933');
    assert.equal(ovAfter.api_key, fakeOvKey);
    assert.equal(ovAfter.plugin.autoRecall, false);
    assert.equal(ovAfter.plugin.claude_code.autoCapture, false);
    assert.equal(fs.statSync(ovPath).mode & 0o777, 0o600);
    // Backup of ovcli.conf must also be 0600
    const ovBackups = fs.readdirSync(path.join(tmpHome, '.openviking')).filter((f) => f.startsWith('ovcli.conf.bak-'));
    assert.equal(ovBackups.length, 1);
    assert.equal(fs.statSync(path.join(tmpHome, '.openviking', ovBackups[0])).mode & 0o777, 0o600);

    const codexAfter = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.match(codexAfter, /^model = "local-codex-model"$/m);
    assert.match(codexAfter, /^memories = false$/m);
    assert.match(codexAfter, /\[mcp_servers\.local\]/);

    // 3. Re-running apply must be completely idempotent
    const second = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, apply: true });
    assert.ok(second.results.every((r) => r.status === 'unchanged'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('syncConfigs skips missing ovcli.conf instead of creating credential-less file and rejects malformed JSON', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-config-edge-'));
  try {
    const res = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, targets: ['openviking'], apply: true });
    assert.equal(res.results[0].status, 'skipped');
    assert.equal(fs.existsSync(path.join(tmpHome, '.openviking', 'ovcli.conf')), false);

    // Malformed target JSON must throw rather than silently overwrite
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.claude', 'settings.json'), '{ broken json');
    assert.throws(
      () => syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, targets: ['claude'], apply: true }),
      /Failed to parse JSON/,
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('syncConfigs supports --local private overlay and --only filtering', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-config-local-'));
  try {
    const localFile = path.join(tmpHome, 'local-overlay.json');
    fs.writeFileSync(
      localFile,
      JSON.stringify({
        agy: {
          settings: {
            model: 'private-override-model',
            permissions: { allow: ['command(private-tool)'] },
          },
        },
        codex: {
          root: { model: 'private-codex-model' },
        },
      }),
    );

    syncConfigs({
      repoRoot: REPO_ROOT,
      home: tmpHome,
      targets: ['agy', 'codex'],
      localPath: localFile,
      apply: true,
    });

    const agySettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    assert.equal(agySettings.model, 'private-override-model');
    assert.ok(agySettings.permissions.allow.includes('command(private-tool)'));
    assert.ok(agySettings.permissions.allow.includes('command(gh)'));

    const codexToml = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
    assert.match(codexToml, /^model = "private-codex-model"$/m);
    assert.equal(fs.existsSync(path.join(tmpHome, '.claude', 'settings.json')), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('planHookSyncCommands plans herdr and OV updates only for installed hosts and executes only on apply', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-config-hooks-'));
  try {
    fs.mkdirSync(path.join(tmpHome, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'openviking-memory@openviking': [] } }),
    );
    fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex', 'config.toml'),
      '[plugins."openviking-memory@openviking"]\nenabled = true\n',
    );

    const installed = new Set(['herdr', 'claude', 'codex', 'agy']);
    const plan = planHookSyncCommands({
      targets: ['claude', 'codex', 'agy', 'openviking'],
      home: tmpHome,
      hasCmd: (c) => installed.has(c),
    });

    const cmds = plan.actions.map((a) => `${a.cmd} ${a.args.join(' ')}`);
    assert.deepEqual(cmds, [
      'herdr integration install claude',
      'herdr integration install codex',
      'herdr integration install antigravity-cli',
      'claude plugin marketplace update openviking',
      'claude plugin update openviking-memory@openviking',
      'codex plugin marketplace upgrade openviking',
    ]);

    const ran = [];
    syncConfigs({
      repoRoot: REPO_ROOT,
      home: tmpHome,
      targets: ['claude'],
      apply: false,
      syncHooks: true,
      hasCmd: (c) => installed.has(c),
      execCmd: (cmd, args) => ran.push([cmd, args]),
    });
    assert.equal(ran.length, 0);

    syncConfigs({
      repoRoot: REPO_ROOT,
      home: tmpHome,
      targets: ['claude'],
      apply: true,
      syncHooks: true,
      hasCmd: (c) => installed.has(c),
      execCmd: (cmd, args) => ran.push([cmd, args]),
    });
    assert.equal(ran.length, 3);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('parseArgs validates flags and rejects unknown options', () => {
  const def = parseArgs([]);
  assert.equal(def.apply, false);
  assert.equal(def.syncHooks, false);
  assert.deepEqual(def.targets, ['claude', 'codex', 'agy', 'openviking']);

  const custom = parseArgs(['--apply', '--only', 'claude,agy', '--backup', '--sync-hooks']);
  assert.equal(custom.apply, true);
  assert.equal(custom.backup, true);
  assert.equal(custom.syncHooks, true);
  assert.deepEqual(custom.targets, ['claude', 'agy']);

  assert.throws(() => parseArgs(['--unknown']), /Unknown option/);
  assert.throws(() => parseArgs(['--only']), /--only requires/);
});
