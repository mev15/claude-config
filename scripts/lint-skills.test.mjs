import test from 'node:test';
import assert from 'node:assert/strict';
import {
  lintSkillFrontmatter,
  lintPrivacyContent,
  lintReadmePresentState,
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
  assert.equal(lintPrivacyContent('path = /root/project/private', 'README.md').length, 1);
  assert.deepEqual(lintPrivacyContent('public example https://example.com', 'README.md'), []);
  assert.deepEqual(lintPrivacyContent('whitelist = 100.64.0.0/10', 'provision.sh'), []);
});

test('lintReadmePresentState flags retired/migration phrasing', () => {
  assert.equal(lintReadmePresentState('旧脚本已退役，请看新方案', 'README.md').length, 1);
  assert.deepEqual(lintReadmePresentState('当前提供统一 CLI 入口。', 'README.md'), []);
});
