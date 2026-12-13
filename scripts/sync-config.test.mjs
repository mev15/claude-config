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

function makeTempHome(t, prefix = 'sync-config-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full);
      entries.push(ent.isDirectory() ? `${rel}/` : rel);
      if (ent.isDirectory()) walk(full);
    }
  };
  walk(root);
  return entries;
}

function seedTargetHome(home, { ovMode = 0o600, agyMode = 0o600, codexMode = 0o600 } = {}) {
  const claudePath = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(
    claudePath,
    JSON.stringify({
      hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'herdr-hook' }] }] },
      modelSettings: { 'local-model': { effortLevel: 'high' } },
      autoMemoryEnabled: true,
    }, null, 2),
  );

  const codexPath = path.join(home, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(
    codexPath,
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
    { mode: codexMode },
  );
  fs.chmodSync(codexPath, codexMode);

  const agySettingsPath = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(agySettingsPath), { recursive: true });
  fs.writeFileSync(
    agySettingsPath,
    JSON.stringify({
      model: 'local-agy-model',
      trustedWorkspaces: ['/tmp/local-repo'],
      permissions: { allow: ['command(git -C /tmp/local-repo status)', 'command(gh)'] },
    }, null, 2),
    { mode: agyMode },
  );
  fs.chmodSync(agySettingsPath, agyMode);

  const ovPath = path.join(home, '.openviking', 'ovcli.conf');
  fs.mkdirSync(path.dirname(ovPath), { recursive: true });
  const fakeOvKey = 'dummy-ov-credential-value';
  fs.writeFileSync(
    ovPath,
    JSON.stringify({
      url: 'https://ov.example.invalid:1933',
      api_key: fakeOvKey,
      plugin: { autoRecall: true },
    }, null, 2),
    { mode: ovMode },
  );
  fs.chmodSync(ovPath, ovMode);

  return {
    claudePath,
    codexPath,
    agySettingsPath,
    agyConfigPath: path.join(home, '.gemini', 'config', 'config.json'),
    ovPath,
    fakeOvKey,
  };
}

test('mergeJson deep-merges objects, deduplicates primitive & object arrays, handles type changes, and never mutates inputs', () => {
  const target = {
    model: 'private-model',
    permissions: {
      allow: ['command(custom)', 'command(gh)'],
      defaultMode: 'default',
    },
    items: [{ id: 1, tag: 'a' }, { id: 2, tag: 'b' }],
    switched: 'old-string',
    scalarToArr: 'not-array',
    extra: { keep: true },
  };
  const patch = {
    permissions: {
      allow: ['command(gh)', 'command(cp)'],
      defaultMode: 'auto',
    },
    items: [{ id: 1, tag: 'a' }, { id: 3, tag: 'c' }],
    switched: { nested: true },
    scalarToArr: ['x', 'x', 'y'],
    theme: 'dark',
  };

  const targetSnapshot = structuredClone(target);
  const patchSnapshot = structuredClone(patch);

  const merged = mergeJson(target, patch);
  assert.deepEqual(merged, {
    model: 'private-model',
    permissions: {
      allow: ['command(custom)', 'command(gh)', 'command(cp)'],
      defaultMode: 'auto',
    },
    items: [{ id: 1, tag: 'a' }, { id: 2, tag: 'b' }, { id: 3, tag: 'c' }],
    switched: { nested: true },
    scalarToArr: ['x', 'y'],
    extra: { keep: true },
    theme: 'dark',
  });

  // Mutating merged output must not alias or mutate either input
  merged.permissions.allow.push('mutated');
  merged.items[0].tag = 'mutated';
  merged.switched.nested = false;
  assert.deepEqual(target, targetSnapshot);
  assert.deepEqual(patch, patchSnapshot);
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

test('mergeCodexToml updates target keys in place, keeps root keys before first table, and preserves private sections verbatim', () => {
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

  const expected = [
    '# local comment',
    'model = "my-local-model"',
    'approval_policy = "on-request"',
    'model_reasoning_effort = "xhigh"',
    '',
    '[projects."/workspace/demo"]',
    'trust_level = "trusted"',
    '',
    '[features]',
    'memories = false',
    'custom_flag = true',
    'hooks = true',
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
    '[auto_review]',
    'policy = "safe policy"',
    '',
  ].join('\n');

  const first = mergeCodexToml(existing, base);
  assert.equal(first.changed, true);
  assert.equal(first.content, expected);
  assert.deepEqual(first.changes, [
    '+ model_reasoning_effort = "xhigh"',
    '~ approval_policy: "untrusted" -> "on-request"',
    '+ [features].hooks = true',
    '~ [features].memories: true -> false',
    '+ [auto_review].policy = "safe policy"',
  ]);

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
  assert.equal(
    res.content,
    [
      'approval_policy = "on-request"',
      'model = "local-preferred-model"',
      '',
      '[features]',
      'memories = false',
      'custom = true',
      '',
    ].join('\n'),
  );
  assert.equal(mergeCodexToml(res.content, base, overlay).changed, false);
});

test('syncConfigs dry-run leaves all existing files, permissions, and directories untouched', (t) => {
  const tmpHome = makeTempHome(t, 'sync-config-dryrun-');
  const paths = seedTargetHome(tmpHome, { ovMode: 0o644, agyMode: 0o644, codexMode: 0o600 });

  const tracked = [paths.claudePath, paths.codexPath, paths.agySettingsPath, paths.ovPath];
  const before = tracked.map((fp) => ({
    fp,
    content: fs.readFileSync(fp, 'utf8'),
    mode: fs.statSync(fp).mode & 0o777,
    ino: fs.statSync(fp).ino,
  }));

  const treeBefore = listTree(tmpHome);
  const dry = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, apply: false, backup: true });
  assert.deepEqual(
    dry.results.map((r) => [r.name, r.status]),
    [
      ['claude', 'would-update'],
      ['codex', 'would-update'],
      ['agy:settings', 'would-update'],
      ['agy:config', 'would-update'],
      ['openviking', 'would-update'],
    ],
  );

  // Pre-existing credentials must never leak into dry-run summary output
  const drySummary = dry.results.flatMap((r) => r.changes).join('\n');
  assert.equal(drySummary.includes(paths.fakeOvKey), false);
  assert.equal(drySummary.includes('dummy-auth-value'), false);

  // Every existing file must be byte-identical with identical mode & inode, and entire directory tree unchanged
  for (const snap of before) {
    assert.equal(fs.readFileSync(snap.fp, 'utf8'), snap.content);
    assert.equal(fs.statSync(snap.fp).mode & 0o777, snap.mode);
    assert.equal(fs.statSync(snap.fp).ino, snap.ino);
  }
  assert.deepEqual(listTree(tmpHome), treeBefore);
});

test('syncConfigs apply merges all targets losslessly and second apply performs zero writes', (t) => {
  const tmpHome = makeTempHome(t, 'sync-config-apply-');
  const paths = seedTargetHome(tmpHome);

  const applied = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, apply: true });
  assert.deepEqual(
    applied.results.map((r) => [r.name, r.status]),
    [
      ['claude', 'updated'],
      ['codex', 'updated'],
      ['agy:settings', 'updated'],
      ['agy:config', 'updated'],
      ['openviking', 'updated'],
    ],
  );

  const claudeAfter = JSON.parse(fs.readFileSync(paths.claudePath, 'utf8'));
  assert.equal(claudeAfter.autoMemoryEnabled, false);
  assert.equal(claudeAfter.permissions.defaultMode, 'auto');
  assert.equal(claudeAfter.hooks.SessionStart[0].hooks[0].command, 'herdr-hook');
  assert.deepEqual(claudeAfter.modelSettings, { 'local-model': { effortLevel: 'high' } });

  const agyAfter = JSON.parse(fs.readFileSync(paths.agySettingsPath, 'utf8'));
  assert.equal(agyAfter.model, 'local-agy-model');
  assert.deepEqual(agyAfter.trustedWorkspaces, ['/tmp/local-repo']);
  assert.equal(agyAfter.permissions.allow[0], 'command(git -C /tmp/local-repo status)');
  assert.equal(agyAfter.permissions.allow.filter((x) => x === 'command(gh)').length, 1);
  assert.ok(agyAfter.permissions.allow.includes('mcp(openviking-memory_openviking/read)'));

  const agyCfgAfter = JSON.parse(fs.readFileSync(paths.agyConfigPath, 'utf8'));
  assert.equal(agyCfgAfter.plugins.swarm.enabled, true);

  const ovAfter = JSON.parse(fs.readFileSync(paths.ovPath, 'utf8'));
  assert.equal(ovAfter.url, 'https://ov.example.invalid:1933');
  assert.equal(ovAfter.api_key, paths.fakeOvKey);
  assert.equal(ovAfter.plugin.autoRecall, false);
  assert.equal(ovAfter.plugin.claude_code.autoCapture, false);

  const codexAfter = fs.readFileSync(paths.codexPath, 'utf8');
  assert.match(codexAfter, /^model = "local-codex-model"$/m);
  assert.match(codexAfter, /\[projects\."\/tmp\/local-repo"\]\ntrust_level = "trusted"/);
  assert.match(codexAfter, /\[hooks\.state\."x"\]\nenabled = true/);
  assert.match(codexAfter, /\[mcp_servers\.local\]\nhttp_headers = \{ Authorization = "dummy-auth-value" \}/);
  assert.match(codexAfter, /\[features\]\nhooks = true\nplugin_hooks = true\nmemories = false/);

  // Snapshot file inodes & contents before second apply to prove zero rewrites happen
  const allTargets = [paths.claudePath, paths.codexPath, paths.agySettingsPath, paths.agyConfigPath, paths.ovPath];
  const beforeSecond = allTargets.map((fp) => ({
    fp,
    content: fs.readFileSync(fp, 'utf8'),
    ino: fs.statSync(fp).ino,
  }));

  const treeBeforeSecond = listTree(tmpHome);
  const second = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, apply: true, backup: true });
  assert.deepEqual(
    second.results.map((r) => [r.name, r.status]),
    [
      ['claude', 'unchanged'],
      ['codex', 'unchanged'],
      ['agy:settings', 'unchanged'],
      ['agy:config', 'unchanged'],
      ['openviking', 'unchanged'],
    ],
  );
  for (const snap of beforeSecond) {
    assert.equal(fs.readFileSync(snap.fp, 'utf8'), snap.content);
    assert.equal(fs.statSync(snap.fp).ino, snap.ino, `file should not be rewritten when unchanged: ${snap.fp}`);
  }
  assert.deepEqual(listTree(tmpHome), treeBeforeSecond);
});

test('syncConfigs tightens loose permissions to 0600 on updated files, backups, and newly created sensitive configs', (t) => {
  const tmpHome = makeTempHome(t, 'sync-config-perms-');
  const paths = seedTargetHome(tmpHome, { ovMode: 0o644, agyMode: 0o644, codexMode: 0o644 });
  // Remove codex config so we also cover newly created Codex config permission
  fs.rmSync(paths.codexPath);

  const ovBeforeContent = fs.readFileSync(paths.ovPath, 'utf8');
  assert.equal(fs.statSync(paths.ovPath).mode & 0o777, 0o644);
  assert.equal(fs.statSync(paths.agySettingsPath).mode & 0o777, 0o644);

  syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, apply: true, backup: true });

  // Loose 0644 ovcli.conf must tighten to 0600, and its backup must also be 0600 with original content
  assert.equal(fs.statSync(paths.ovPath).mode & 0o777, 0o600);
  const ovBackups = fs.readdirSync(path.dirname(paths.ovPath)).filter((f) => f.startsWith('ovcli.conf.bak-'));
  assert.equal(ovBackups.length, 1);
  const ovBakPath = path.join(path.dirname(paths.ovPath), ovBackups[0]);
  assert.equal(fs.statSync(ovBakPath).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(ovBakPath, 'utf8'), ovBeforeContent);

  // Loose 0644 AGY settings must tighten to 0600; newly created AGY config & Codex config must be 0600
  assert.equal(fs.statSync(paths.agySettingsPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(paths.agyConfigPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(paths.codexPath).mode & 0o777, 0o600);
});

test('syncConfigs redacts modified and newly added sensitive fields in JSON and TOML diffs while saving raw values on disk', (t) => {
  const tmpHome = makeTempHome(t, 'sync-config-redact-');

  // Existing files with old sensitive values (top-level + nested inside existing object)
  const claudePath = path.join(tmpHome, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(
    claudePath,
    JSON.stringify({
      api_key: 'old-claude-secret',
      customAuth: { access_token: 'old-nested-token' },
      theme: 'light',
    }, null, 2),
  );

  const codexPath = path.join(tmpHome, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(
    codexPath,
    'approval_policy = "untrusted"\napi_key = "old-codex-secret"\n',
    { mode: 0o600 },
  );

  const localOverlayPath = path.join(tmpHome, 'local.json');
  fs.writeFileSync(
    localOverlayPath,
    JSON.stringify({
      claude: {
        api_key: 'new-claude-secret',
        customAuth: { access_token: 'new-nested-token' },
        env: { CUSTOM_TOKEN: 'added-claude-token' },
      },
      codex: {
        root: {
          api_key: 'new-codex-secret',
          bearer_token: 'added-codex-token',
        },
      },
    }),
  );

  const dry = syncConfigs({
    repoRoot: REPO_ROOT,
    home: tmpHome,
    targets: ['claude', 'codex'],
    localPath: localOverlayPath,
    apply: false,
  });

  const claudeChanges = dry.results.find((r) => r.name === 'claude').changes.join('\n');
  const codexChanges = dry.results.find((r) => r.name === 'codex').changes.join('\n');
  const combined = `${claudeChanges}\n${codexChanges}`;

  // Neither old nor new sensitive values may appear anywhere in diff summaries
  for (const secret of [
    'old-claude-secret',
    'new-claude-secret',
    'old-nested-token',
    'new-nested-token',
    'added-claude-token',
    'old-codex-secret',
    'new-codex-secret',
    'added-codex-token',
  ]) {
    assert.equal(combined.includes(secret), false, `secret leaked in diff output: ${secret}`);
  }

  // Redacted placeholders must be shown for modified keys and newly added nested objects, while ordinary diffs remain visible
  assert.match(claudeChanges, /~ api_key: <redacted>/);
  assert.match(claudeChanges, /~ customAuth\.access_token: <redacted>/);
  const envLine = claudeChanges.split('\n').find((line) => line.startsWith('+ env = '));
  assert.ok(envLine, `expected newly added env summary line, got:\n${claudeChanges}`);
  assert.equal(JSON.parse(envLine.slice('+ env = '.length)).CUSTOM_TOKEN, '<redacted>');
  assert.match(claudeChanges, /~ theme: "light" -> "dark"/);
  assert.match(codexChanges, /~ api_key: <redacted> -> <redacted>/);
  assert.match(codexChanges, /\+ bearer_token = <redacted>/);
  assert.match(codexChanges, /~ approval_policy: "untrusted" -> "on-request"/);

  // Applying writes the actual unredacted values to disk
  syncConfigs({
    repoRoot: REPO_ROOT,
    home: tmpHome,
    targets: ['claude', 'codex'],
    localPath: localOverlayPath,
    apply: true,
  });

  const claudeDisk = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.equal(claudeDisk.api_key, 'new-claude-secret');
  assert.equal(claudeDisk.customAuth.access_token, 'new-nested-token');
  assert.equal(claudeDisk.env.CUSTOM_TOKEN, 'added-claude-token');

  const codexDisk = fs.readFileSync(codexPath, 'utf8');
  assert.match(codexDisk, /^api_key = "new-codex-secret"$/m);
  assert.match(codexDisk, /^bearer_token = "added-codex-token"$/m);
});

test('syncConfigs skips missing ovcli.conf and preserves malformed target JSON without overwriting', (t) => {
  const tmpHome = makeTempHome(t, 'sync-config-edge-');

  const res = syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, targets: ['openviking'], apply: true });
  assert.deepEqual(res.results.map((r) => [r.name, r.status]), [['openviking', 'skipped']]);
  assert.equal(fs.existsSync(path.join(tmpHome, '.openviking', 'ovcli.conf')), false);

  // Malformed target JSON must throw and leave original file completely untouched
  const brokenPath = path.join(tmpHome, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(brokenPath), { recursive: true });
  fs.writeFileSync(brokenPath, '{ broken json');
  assert.throws(
    () => syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, targets: ['claude'], apply: true }),
    /Failed to parse JSON/,
  );
  assert.equal(fs.readFileSync(brokenPath, 'utf8'), '{ broken json');

  // Non-object root JSON (array) must also be rejected
  fs.writeFileSync(brokenPath, '["not", "an", "object"]');
  assert.throws(
    () => syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, targets: ['claude'], apply: true }),
    /root value must be a JSON object/,
  );
  assert.equal(fs.readFileSync(brokenPath, 'utf8'), '["not", "an", "object"]');
});

test('syncConfigs applies --local overlay with higher precedence than base configs and validates errors', (t) => {
  const tmpHome = makeTempHome(t, 'sync-config-local-');
  const ovPath = path.join(tmpHome, '.openviking', 'ovcli.conf');
  fs.mkdirSync(path.dirname(ovPath), { recursive: true });
  fs.writeFileSync(ovPath, JSON.stringify({ url: 'https://ov.example.invalid', api_key: 'dummy' }), { mode: 0o600 });

  const localFile = path.join(tmpHome, 'local-overlay.json');
  fs.writeFileSync(
    localFile,
    JSON.stringify({
      claude: { theme: 'light' },
      agy: {
        settings: {
          model: 'private-override-model',
          toolPermission: 'ask',
          permissions: { allow: ['command(private-tool)'] },
        },
      },
      codex: {
        root: { model: 'private-codex-model', approval_policy: 'never' },
        features: { memories: true },
      },
      openviking: {
        autoRecall: true,
      },
    }),
  );

  // Verify --local and --home parsing integrates cleanly with syncConfigs,
  // and guard against any parseArgs regression writing to real os.homedir().
  const opts = parseArgs(['--apply', '--only', 'agy,codex,openviking', '--local', localFile, '--home', tmpHome]);
  assert.equal(opts.home, path.resolve(tmpHome));
  assert.equal(opts.localPath, path.resolve(localFile));
  syncConfigs({
    repoRoot: REPO_ROOT,
    home: opts.home,
    targets: opts.targets,
    localPath: opts.localPath,
    apply: opts.apply,
  });

  const agySettings = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
  assert.equal(agySettings.model, 'private-override-model');
  assert.equal(agySettings.toolPermission, 'ask'); // overrides base "always-proceed"
  assert.ok(agySettings.permissions.allow.includes('command(private-tool)'));
  assert.ok(agySettings.permissions.allow.includes('command(gh)'));

  const codexToml = fs.readFileSync(path.join(tmpHome, '.codex', 'config.toml'), 'utf8');
  assert.match(codexToml, /^model = "private-codex-model"$/m);
  assert.match(codexToml, /^approval_policy = "never"$/m); // overrides base "on-request"
  assert.match(codexToml, /^memories = true$/m); // overrides base false

  const ovAfter = JSON.parse(fs.readFileSync(ovPath, 'utf8'));
  assert.equal(ovAfter.plugin.autoRecall, true); // overrides base false
  assert.equal(ovAfter.plugin.claude_code.autoCapture, false); // non-conflicting base key kept

  // Claude was excluded by --only
  assert.equal(fs.existsSync(path.join(tmpHome, '.claude', 'settings.json')), false);

  // Missing local file and unknown target must throw
  assert.throws(
    () => syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, localPath: path.join(tmpHome, 'missing.json') }),
    /Local overlay file not found/,
  );
  assert.throws(
    () => syncConfigs({ repoRoot: REPO_ROOT, home: tmpHome, targets: ['unknown-host'] }),
    /Unknown target/,
  );
});

test('planHookSyncCommands respects missing herdr, partial host installs, missing OV plugins, and executes exact commands only on apply + --sync-hooks', (t) => {
  const tmpHome = makeTempHome(t, 'sync-config-hooks-');

  // 1. Neither herdr nor OV plugins installed; only claude CLI present
  const onlyClaudePlan = planHookSyncCommands({
    targets: ['claude', 'codex', 'agy', 'openviking'],
    home: tmpHome,
    hasCmd: (c) => c === 'claude',
  });
  assert.deepEqual(onlyClaudePlan.actions, []);
  assert.ok(onlyClaudePlan.notes.some((n) => /herdr not found/.test(n)));
  assert.ok(onlyClaudePlan.notes.some((n) => /Claude OpenViking plugin not yet installed/.test(n)));

  // 2. herdr + claude + codex installed, but OV plugins NOT installed yet -> only herdr integrations planned
  const noPluginPlan = planHookSyncCommands({
    targets: ['claude', 'codex', 'agy'],
    home: tmpHome,
    hasCmd: (c) => ['herdr', 'claude', 'codex'].includes(c),
  });
  assert.deepEqual(
    noPluginPlan.actions.map((a) => [a.cmd, a.args]),
    [
      ['herdr', ['integration', 'install', 'claude']],
      ['herdr', ['integration', 'install', 'codex']],
    ],
  );
  assert.ok(noPluginPlan.notes.some((n) => /Codex OpenViking plugin not yet installed/.test(n)));

  // 2b. Plugin registry / codex config exist with OTHER plugins, but NOT openviking-memory -> still skip OV updates
  fs.mkdirSync(path.join(tmpHome, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'typescript-lsp@claude-plugins-official': [] } }),
  );
  fs.mkdirSync(path.join(tmpHome, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, '.codex', 'config.toml'),
    'approval_policy = "on-request"\n[plugins."other-plugin@other"]\nenabled = true\n',
  );
  const otherPluginsPlan = planHookSyncCommands({
    targets: ['claude', 'codex', 'agy'],
    home: tmpHome,
    hasCmd: (c) => ['herdr', 'claude', 'codex'].includes(c),
  });
  assert.deepEqual(
    otherPluginsPlan.actions.map((a) => [a.cmd, a.args]),
    [
      ['herdr', ['integration', 'install', 'claude']],
      ['herdr', ['integration', 'install', 'codex']],
    ],
  );
  assert.ok(otherPluginsPlan.notes.some((n) => /Claude OpenViking plugin not yet installed/.test(n)));
  assert.ok(otherPluginsPlan.notes.some((n) => /Codex OpenViking plugin not yet installed/.test(n)));

  // 3. Seed installed OV plugins for claude and codex, plus all binaries present
  fs.writeFileSync(
    path.join(tmpHome, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'openviking-memory@openviking': [] } }),
  );
  fs.writeFileSync(
    path.join(tmpHome, '.codex', 'config.toml'),
    '[plugins."openviking-memory@openviking"]\nenabled = true\n',
  );

  const installed = new Set(['herdr', 'claude', 'codex', 'agy']);
  const fullPlan = planHookSyncCommands({
    targets: ['claude', 'codex', 'agy', 'openviking'],
    home: tmpHome,
    hasCmd: (c) => installed.has(c),
  });
  assert.deepEqual(
    fullPlan.actions.map((a) => `${a.cmd} ${a.args.join(' ')}`),
    [
      'herdr integration install claude',
      'herdr integration install codex',
      'herdr integration install antigravity-cli',
      'claude plugin marketplace update openviking',
      'claude plugin update openviking-memory@openviking',
      'codex plugin marketplace upgrade openviking',
    ],
  );

  // Without --sync-hooks, apply must execute zero external commands
  const ranWithoutFlag = [];
  syncConfigs({
    repoRoot: REPO_ROOT,
    home: tmpHome,
    targets: ['claude'],
    apply: true,
    syncHooks: false,
    hasCmd: (c) => installed.has(c),
    execCmd: (cmd, args) => ranWithoutFlag.push([cmd, args]),
  });
  assert.deepEqual(ranWithoutFlag, []);

  // With --sync-hooks + dry-run, still zero external commands
  const ranDry = [];
  syncConfigs({
    repoRoot: REPO_ROOT,
    home: tmpHome,
    targets: ['claude'],
    apply: false,
    syncHooks: true,
    hasCmd: (c) => installed.has(c),
    execCmd: (cmd, args) => ranDry.push([cmd, args]),
  });
  assert.deepEqual(ranDry, []);

  // With --sync-hooks + --apply + --only claude, exact 3 Claude commands execute
  const ranApply = [];
  syncConfigs({
    repoRoot: REPO_ROOT,
    home: tmpHome,
    targets: ['claude'],
    apply: true,
    syncHooks: true,
    hasCmd: (c) => installed.has(c),
    execCmd: (cmd, args) => ranApply.push([cmd, args]),
  });
  assert.deepEqual(ranApply, [
    ['herdr', ['integration', 'install', 'claude']],
    ['claude', ['plugin', 'marketplace', 'update', 'openviking']],
    ['claude', ['plugin', 'update', 'openviking-memory@openviking']],
  ]);
});

test('parseArgs validates all flags and rejects missing values or unknown options', () => {
  const def = parseArgs([]);
  assert.equal(def.apply, false);
  assert.equal(def.syncHooks, false);
  assert.equal(def.backup, false);
  assert.equal(def.localPath, null);
  assert.deepEqual(def.targets, ['claude', 'codex', 'agy', 'openviking']);

  const custom = parseArgs([
    '--apply',
    '--dry-run',
    '--only', 'claude,agy',
    '--backup',
    '--sync-hooks',
    '--local', '/tmp/my-local.json',
    '--home', '/tmp/my-home',
  ]);
  assert.equal(custom.apply, false); // --dry-run overrides earlier --apply
  assert.equal(custom.backup, true);
  assert.equal(custom.syncHooks, true);
  assert.deepEqual(custom.targets, ['claude', 'agy']);
  assert.equal(custom.localPath, path.resolve('/tmp/my-local.json'));
  assert.equal(custom.home, path.resolve('/tmp/my-home'));

  assert.throws(() => parseArgs(['--unknown']), /Unknown option/);
  assert.throws(() => parseArgs(['--only']), /--only requires/);
  assert.throws(() => parseArgs(['--local']), /--local requires/);
  assert.throws(() => parseArgs(['--home']), /--home requires/);
});
