import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { atomicWriteFileSync } from '../src/core/fs-atomic.js';
import {
  assertNoSymlinkEscape,
  detectCaseCollisions,
  resolveInside,
  resolvePlaneBPaths,
  validateKebabSlug,
  validatePortableRelPath,
  validatePortableSegment,
} from '../src/core/paths.js';
import { assertNoSecrets, findSecrets, redactPrivate } from '../src/core/secrets.js';

test('Plane B resolves XDG overrides and OS-native fallbacks cleanly', () => {
  const xdg = resolvePlaneBPaths({
    homeDir: '/home/tester',
    platform: 'linux',
    env: { XDG_CONFIG_HOME: '/tmp/cfg', XDG_CACHE_HOME: '/tmp/cache', XDG_STATE_HOME: '/tmp/state' },
  });
  assert.equal(xdg.configDir, path.join(path.resolve('/tmp/cfg'), 'korsa'));
  assert.equal(xdg.cacheDir, path.join(path.resolve('/tmp/cache'), 'korsa'));
  assert.equal(xdg.stateDir, path.join(path.resolve('/tmp/state'), 'korsa'));

  // Another home folder must not reach the real XDG folders of this process.
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.resolve('/tmp/cfg');
  try {
    const other = path.join(os.tmpdir(), 'korsa-other-home');
    assert.ok(resolvePlaneBPaths({ homeDir: other }).configDir.startsWith(other));
    assert.equal(resolvePlaneBPaths().configDir, path.join(path.resolve('/tmp/cfg'), 'korsa'));
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }

  const win = resolvePlaneBPaths({
    homeDir: path.join(os.tmpdir(), 'korsa-win-fake-home'),
    platform: 'win32',
    env: {},
  });
  assert.ok(win.configDir.endsWith(path.join('AppData', 'Roaming', 'korsa')));
  assert.ok(win.cacheDir.endsWith(path.join('AppData', 'Local', 'korsa', 'cache')));
  assert.ok(win.stateDir.endsWith(path.join('AppData', 'Local', 'korsa', 'state')));

  const mac = resolvePlaneBPaths({
    homeDir: '/Users/tester',
    platform: 'darwin',
    env: {},
  });
  assert.ok(mac.configDir.endsWith(path.join('Library', 'Application Support', 'korsa')));
  assert.ok(mac.cacheDir.endsWith(path.join('Library', 'Caches', 'korsa')));
});

test('Portable path & kebab slug validators enforce cross-OS safety', () => {
  assert.equal(validateKebabSlug('my-app-1'), 'my-app-1');
  assert.throws(() => validateKebabSlug('MyApp'), /kebab-case/);
  assert.throws(() => validateKebabSlug('-bad'), /kebab-case/);
  assert.throws(() => validateKebabSlug('a--b'), /kebab-case/);
  assert.throws(() => validateKebabSlug('con'), /reserved/i);

  // Non-NFC decomposed Unicode (e + combining acute) must be rejected.
  const nfd = 'cafe\u0301.md';
  assert.throws(() => validatePortableSegment(nfd), /Non-NFC/);

  // Windows reserved names & forbidden chars.
  assert.throws(() => validatePortableRelPath('projects/demo/CON.md'), /reserved/i);
  assert.throws(() => validatePortableRelPath('projects/demo/aux.txt'), /reserved/i);
  assert.throws(() => validatePortableRelPath('projects/demo/bad:name.md'), /Forbidden character/);
  assert.throws(() => validatePortableRelPath('projects/demo/trail '), /Trailing dot or space/);
  assert.throws(() => validatePortableRelPath('projects/demo/bad.'), /Trailing dot or space/);
  assert.throws(() => validatePortableRelPath('/abs/path.md'), /relative/);

  // Case-collision detector.
  assert.throws(() => detectCaseCollisions(['skills/Test/SKILL.md', 'skills/test/SKILL.md']), /Case-collision/);
  assert.doesNotThrow(() => detectCaseCollisions(['skills/alpha/SKILL.md', 'skills/beta/SKILL.md']));
});

test('resolveInside rejects parent traversal and root collapse', () => {
  const root = path.join(os.tmpdir(), 'korsa-inside-test');
  assert.throws(() => resolveInside(root, '../escape.txt'), /outside/);
  assert.throws(() => resolveInside(root, '.'), /outside/);
  assert.ok(resolveInside(root, 'a/b.txt').endsWith(path.join('a', 'b.txt')));
});

test('atomicWriteFileSync skips unchanged content and refuses symlinks when supported', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-atomic-'));
  try {
    const file = path.join(tmp, 'nested', 'hello.md');
    assert.equal(atomicWriteFileSync(file, 'line1\r\nline2\r\n'), 'written');
    assert.equal(fs.readFileSync(file, 'utf8'), 'line1\nline2\n');
    assert.equal(atomicWriteFileSync(file, 'line1\nline2\n'), 'skipped');

    // Attempt symlink refusal check (skip gracefully if OS denies symlink privilege).
    const target = path.join(tmp, 'real.txt');
    fs.writeFileSync(target, 'real');
    const link = path.join(tmp, 'link.txt');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(target, link, 'file');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      assert.throws(() => atomicWriteFileSync(link, 'overwrite'), /symlink/i);
      assert.throws(() => assertNoSymlinkEscape(tmp, link), /symlink/i);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Secret scanner detects provider keys & Google OAuth tokens; <private> redacts fail-closed', () => {
  const gcs = ['GOCSPX-', 'AbCdEfGhIjKlMnOpQrStUvWxYz'].join('');
  const gTok = ['ya29.', 'a0AfH6SMBxYz1234567890abcdef'].join('');
  const ghPat = ['ghp_', '1234567890abcdefghijklmnopqrstuvwxyz'].join('');
  const openAi = ['sk-proj-', '1234567890abcdefghijklmnop'].join('');

  for (const sample of [gcs, gTok, ghPat, openAi]) {
    assert.ok(findSecrets(`token=${sample}`).length > 0, `expected detection for ${sample.slice(0, 6)}`);
    assert.throws(() => assertNoSecrets(sample, 'fixture'), /Blocked literal secret/);
  }

  assert.equal(findSecrets('normal markdown text without secrets').length, 0);
  assert.equal(redactPrivate('keep <private>secret stuff</private> end'), 'keep [REDACTED] end');
  // Unclosed tag must fail-closed to end of text.
  assert.equal(redactPrivate('keep <private>leaked secret forever'), 'keep [REDACTED]');
});
