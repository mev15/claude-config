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

test('lintConfigBaseFile blocks secrets, machine-specific keys, and home paths in config files', () => {
  assert.equal(
    lintConfigBaseFile(JSON.stringify({ api_key: 'x', trustedWorkspaces: ['/tmp'] }), 'config/agy/settings.base.json').length,
    2,
  );
  assert.equal(
    lintConfigBaseFile(JSON.stringify({ permissions: { allow: ['command(git -C /home/alice/repo fetch)'] } }), 'config/agy/settings.base.json').length,
    1,
  );
  assert.equal(
    lintConfigBaseFile('[projects."/tmp"]\ntrust_level = "trusted"\n', 'config/codex/base.toml').length,
    1,
  );
  assert.equal(
    lintConfigBaseFile('[hooks.state."x"]\nenabled = true\n', 'config/codex/base.toml').length,
    1,
  );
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

test('lintRepo passes cleanly on live repo (no self-match) and catches untracked leaks', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.deepEqual(lintRepo(repoRoot), []);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-skills-test-'));
  try {
    execFileSync('git', ['init', '-q', tmp]);
    // Untracked file leaking a private workspace path must be caught before git add
    fs.writeFileSync(path.join(tmp, 'REVIEW_SUMMARY.md'), 'Leaked /root/' + 'project/secret\n');
    const errs = lintRepo(tmp);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /REVIEW_SUMMARY\.md:1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
