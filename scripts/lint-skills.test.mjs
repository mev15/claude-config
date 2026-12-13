import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  lintSkillFrontmatter,
  lintPrivacyContent,
  lintConfigBaseFile,
  lintReadmePresentState,
  lintRepo,
} from './lint-skills.mjs';

test('lintSkillFrontmatter catches unquoted # and unquoted bracket argument-hint', () => {
  const badHash = [
    '---',
    'name: demo',
    'description: Handle Fixes #N automatically',
    '---',
    '# Body',
  ].join('\n');
  assert.equal(lintSkillFrontmatter(badHash, 'skills/demo/SKILL.md').length, 1);

  const badHint = [
    '---',
    'name: demo',
    'description: "Handle Fixes #N automatically"',
    'argument-hint: [init|migrate]',
    '---',
  ].join('\n');
  assert.equal(lintSkillFrontmatter(badHint, 'skills/demo/SKILL.md').length, 1);

  const valid = [
    '---',
    'name: demo',
    'description: "Handle Fixes #N automatically"',
    'argument-hint: "[init|migrate]"',
    '---',
  ].join('\n');
  assert.deepEqual(lintSkillFrontmatter(valid, 'skills/demo/SKILL.md'), []);
});

test('lintPrivacyContent flags synthetic private IPs, tailnet hosts, and tokens', () => {
  assert.equal(lintPrivacyContent('host = 100.64.12.34', 'README.md').length, 1);
  assert.equal(lintPrivacyContent('url = https://box.tail12345.ts.net', 'README.md').length, 1);
  assert.equal(lintPrivacyContent('token = ghp_abcdefghijklmnopqrstuvwxyz1234', 'README.md').length, 1);
  assert.equal(lintPrivacyContent('key = sk-demo-key-1234567890abcdef123456', 'README.md').length, 1);
  assert.equal(lintPrivacyContent('Authorization = "Bearer abcdefghijklmnopqrstuvwxyz1234"', 'README.md').length, 1);
  assert.equal(lintPrivacyContent('"api_key": "ZGVtbw.YWxpY2U.c2VjcmV0MTIzNDU2Nzg5MA"', 'README.md').length, 1);
  assert.equal(lintPrivacyContent('path = /root/project/private', 'README.md').length, 1);
  assert.deepEqual(lintPrivacyContent('public example https://example.com', 'README.md'), []);
  assert.deepEqual(lintPrivacyContent('Authorization: Bearer <YOUR_TOKEN>', 'README.md'), []);
  assert.deepEqual(lintPrivacyContent('whitelist = 100.64.0.0/10', 'provision.sh'), []);
});

test('lintConfigBaseFile blocks secrets, machine-specific keys, invalid JSON, and home paths in config files', () => {
  const secretAndMachine = lintConfigBaseFile(
    JSON.stringify({ api_key: 'x', trustedWorkspaces: ['/tmp'] }),
    'config/agy/settings.base.json',
  );
  assert.equal(secretAndMachine.length, 2);
  assert.match(secretAndMachine[0], /config\/agy\/settings\.base\.json:.*'api_key'/);
  assert.match(secretAndMachine[1], /config\/agy\/settings\.base\.json:.*'trustedWorkspaces'/);

  const homePathErrs = lintConfigBaseFile(
    JSON.stringify({ permissions: { allow: ['command(git -C /home/alice/repo fetch)'] } }),
    'config/agy/settings.base.json',
  );
  assert.equal(homePathErrs.length, 1);
  assert.match(homePathErrs[0], /hardcoded home path in 'permissions\.allow\[0\]'/);

  const badJsonErrs = lintConfigBaseFile('{ broken', 'config/claude/broken.json');
  assert.equal(badJsonErrs.length, 1);
  assert.match(badJsonErrs[0], /config\/claude\/broken\.json: invalid JSON/);

  const tomlProjErrs = lintConfigBaseFile('[projects."/tmp"]\ntrust_level = "trusted"\n', 'config/codex/base.toml');
  assert.equal(tomlProjErrs.length, 1);
  assert.match(tomlProjErrs[0], /config\/codex\/base\.toml:1: forbidden machine-specific\/credential TOML section/);

  const tomlHookErrs = lintConfigBaseFile('[hooks.state."x"]\nenabled = true\n', 'config/codex/base.toml');
  assert.equal(tomlHookErrs.length, 1);
  assert.match(tomlHookErrs[0], /config\/codex\/base\.toml:1: forbidden machine-specific\/credential TOML section/);

  const tomlKeyErrs = lintConfigBaseFile('api_key = "demo"\n', 'config/codex/base.toml');
  assert.equal(tomlKeyErrs.length, 1);
  assert.match(tomlKeyErrs[0], /config\/codex\/base\.toml:1: forbidden credential key/);

  assert.deepEqual(
    lintConfigBaseFile(JSON.stringify({ colorScheme: 'dark', permissions: { allow: ['command(gh)'] } }), 'config/agy/settings.base.json'),
    [],
  );
  assert.deepEqual(
    lintConfigBaseFile('approval_policy = "on-request"\n\n[features]\nmemories = false\n', 'config/codex/base.toml'),
    [],
  );
});

test('lintReadmePresentState flags retired/migration phrasing', () => {
  assert.equal(lintReadmePresentState('旧脚本已退役，请看新方案', 'README.md').length, 1);
  assert.deepEqual(lintReadmePresentState('当前提供统一 CLI 入口。', 'README.md'), []);
});

test('lintRepo passes cleanly on live repo and wires privacy + config base gates end-to-end', (t) => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.deepEqual(lintRepo(repoRoot), []);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-skills-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  execFileSync('git', ['init', '-q', tmp]);
  // 1. Untracked doc leaking private workspace path
  fs.writeFileSync(path.join(tmp, 'REVIEW_SUMMARY.md'), 'Leaked /root/' + 'project/secret\n');
  // 2. Nested Authorization key inside config JSON
  fs.mkdirSync(path.join(tmp, 'config', 'agy'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'config', 'agy', 'settings.base.json'),
    JSON.stringify({ mcp: { headers: { Authorization: 'dummy' } } }, null, 2),
  );
  // 3. Forbidden TOML section + credential key inside config TOML
  fs.mkdirSync(path.join(tmp, 'config', 'codex'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'config', 'codex', 'base.toml'),
    '[mcp_servers.private]\napi_key = "demo"\n',
  );
  // 4. Malformed JSON inside config/
  fs.mkdirSync(path.join(tmp, 'config', 'claude'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'config', 'claude', 'broken.json'), '{ invalid');

  const errs = lintRepo(tmp);
  assert.ok(errs.some((e) => /REVIEW_SUMMARY\.md:1:.*Hardcoded private workspace path/.test(e)), `missing markdown leak error: ${errs}`);
  assert.ok(errs.some((e) => /config\/agy\/settings\.base\.json:.*forbidden secret\/machine-specific key 'mcp\.headers\.Authorization'/.test(e)), `missing nested Authorization error: ${errs}`);
  assert.ok(errs.some((e) => /config\/codex\/base\.toml:1:.*forbidden machine-specific\/credential TOML section/.test(e)), `missing TOML section error: ${errs}`);
  assert.ok(errs.some((e) => /config\/codex\/base\.toml:2:.*forbidden credential key/.test(e)), `missing TOML api_key error: ${errs}`);
  assert.ok(errs.some((e) => /config\/claude\/broken\.json:.*invalid JSON/.test(e)), `missing malformed JSON error: ${errs}`);
});
