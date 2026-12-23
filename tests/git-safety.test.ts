import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { connectGit } from '../src/sync/git-engine.js';
import { SyncError } from '../src/sync/sync-store.js';
import { code, device, git, gitHome, PROFILE, tempDir, twoDevices } from './helpers/git-devices.js';

test('Sync leaves the other work of the user in the repository alone', async (t) => {
  const { a, b } = await twoDevices(t);
  b.put('notes.txt', 'mine\n');
  b.git('add', 'notes.txt');
  b.put('AGENTS.md', 'generated\n');
  b.put(PROFILE, 'from b\n');
  a.put('core/new.md', 'n\n');
  await a.sync();
  await b.sync();
  assert.equal(b.git('diff', '--cached', '--name-only'), 'notes.txt');
  assert.doesNotMatch(b.git('ls-tree', '-r', '--name-only', 'HEAD'), /notes|AGENTS/);

  // A file outside the vault folders arrives, unless it would overwrite uncommitted work.
  a.put('README.md', 'hello\n');
  a.git('add', 'README.md');
  a.git('commit', '-q', '-m', 'docs: add readme');
  await a.sync();
  b.put('README.md', 'my own\n');
  await assert.rejects(b.sync(), code('changed'));
  assert.equal(b.read('README.md'), 'my own\n');
  b.rm('README.md');
  assert.deepEqual((await b.sync()).received, ['README.md']);
});

test('Two pushes at the same time end in one history without a forced push', async (t) => {
  const { a, b, bare } = await twoDevices(t);
  a.put('core/a.md', 'a\n');
  b.put('core/b.md', 'b\n');
  // Pushes the commit of A after B has fetched, which is the moment a race would hit.
  const hook = path.join(b.vaultDir, '.git', 'hooks', 'pre-push');
  const marker = path.join(gitHome, 'raced');
  fs.rmSync(marker, { force: true });
  const posix = (p: string) => p.replaceAll('\\', '/');
  a.git('add', 'core/a.md');
  a.git('commit', '-q', '-m', 'docs: from a');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${posix(marker)}" ]; then\n  touch "${posix(marker)}"\n  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\n  git -C "${posix(a.vaultDir)}" push -q origin main\nfi\nexit 0\n`, { mode: 0o755 });
  await b.sync();
  assert.ok(fs.existsSync(marker));
  await a.sync();
  const files = git(bare, 'ls-tree', '-r', '--name-only', 'main');
  assert.match(files, /core\/a\.md[\s\S]*core\/b\.md/);
  assert.equal(git(bare, 'rev-parse', 'main'), a.git('rev-parse', 'HEAD'));
});

test('Secrets, links, and broken states stop a sync with a code', async (t) => {
  const { a, b, bare, log } = await twoDevices(t);
  const secret = ['ghp_', 'a1b2c3d4e5f6'].join('');
  const before = log().length;
  a.put('core/key.md', secret);
  await assert.rejects(a.sync(), /Blocked literal secret/);
  // The user committed it by hand, then removed it: the push would still publish it.
  a.git('add', 'core/key.md');
  a.git('commit', '-q', '-m', 'docs: oops');
  a.git('rm', '-q', 'core/key.md');
  a.git('commit', '-q', '-m', 'docs: remove');
  await assert.rejects(a.sync(), code('secret'));
  assert.equal(log().length, before);

  // A link that another tool committed never lands in the vault.
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: b.vaultDir, input: '/etc/passwd', encoding: 'utf8' }).trim();
  b.git('update-index', '--add', '--cacheinfo', `120000,${blob},core/link.md`);
  b.git('commit', '-q', '-m', 'docs: link');
  b.git('push', '-q', 'origin', 'HEAD:main');
  a.git('reset', '-q', '--hard', 'HEAD~2');
  await assert.rejects(a.sync(), /as a link/);
  assert.ok(!a.has('core/link.md'));

  a.git('checkout', '-q', '-b', 'other');
  await assert.rejects(a.sync(), code('wrong-branch'));
  a.git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(a.vaultDir, '.git', 'MERGE_HEAD'), a.git('rev-parse', 'HEAD'));
  await assert.rejects(a.sync(), code('unfinished'));
  fs.rmSync(path.join(a.vaultDir, '.git', 'MERGE_HEAD'));
  a.git('remote', 'set-url', 'origin', 'https://me:hunter22@example.com/x.git');
  await assert.rejects(a.sync(), code('password-url'));
  a.git('remote', 'remove', 'origin');
  await assert.rejects(a.sync(), code('no-remote'));
  for (const url of ['https://me:pw@example.com/x', '--upload-pack=x', 'ext::sh -c id', '']) await assert.rejects(connectGit(a.vaultDir, url), SyncError, url);

  const other = path.join(tempDir(t), 'c');
  initVault({ vaultDir: other, project: 'demo', sync: ['git'] });
  const c = device(t, other, 'c');
  await assert.rejects(c.sync(), code('no-repo'));
  await connectGit(other, bare);
  await assert.rejects(c.sync(), code('unrelated'));
});
