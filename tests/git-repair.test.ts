import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { connectGit } from '../src/sync/git-engine.js';
import { installGitHooks } from '../src/sync/git-layer.js';
import { code, device, git, gitHome, PROFILE, tempDir, twoDevices, withFullDisk } from './helpers/git-devices.js';

test('A repository with only a README takes the vault, and a clash of names is explained', async (t) => {
  const bare = path.join(tempDir(t), 'r.git');
  git(gitHome, 'init', '-q', '--bare', bare);
  const web = path.join(tempDir(t), 'web');
  git(gitHome, 'clone', '-q', bare, web);
  fs.writeFileSync(path.join(web, 'README.md'), 'hi\n');
  git(web, 'add', '.');
  git(web, 'commit', '-q', '-m', 'Initial commit');
  git(web, 'push', '-q', 'origin', 'HEAD:main');
  const make = (name: string) => device(t, path.join(tempDir(t), name), name);
  const [a, b] = [make('a'), make('b')];
  initVault({ vaultDir: a.vaultDir, project: 'demo', sync: ['git'] });
  await connectGit(a.vaultDir, bare);
  await a.sync();
  assert.equal(a.read('README.md').trim(), 'hi');
  git(gitHome, 'clone', '-q', bare, b.vaultDir);

  a.put('shared/thing', 'file\n');
  b.put('shared/thing/x.md', 'x\n');
  await a.sync();
  await assert.rejects(b.sync(), (err: Error) => code('name-clash')(err) && /"shared\/thing" is a file on one device/.test(err.message));
  fs.renameSync(path.join(b.vaultDir, 'shared/thing'), path.join(b.vaultDir, 'shared/things'));
  await b.sync();
  assert.deepEqual([b.read('shared/thing').trim(), b.read('shared/things/x.md').trim()], ['file', 'x']);
});

test('A device that lost every file gets them back instead of deleting them everywhere', async (t) => {
  const { a, b, log } = await twoDevices(t);
  const before = log().length;
  for (const folder of ['core', 'projects', 'shared', 'skills']) fs.rmSync(path.join(b.vaultDir, folder), { recursive: true, force: true });
  // A restore that stops halfway goes on, and does not take the missing rest for deleted.
  await withFullDisk(b.vaultDir, () => assert.rejects(b.sync(), /disk full/));
  const report = await b.sync();
  assert.ok(report.received.length > 1);
  assert.deepEqual(report.sent, []);
  assert.equal(b.read(PROFILE), a.read(PROFILE));
  assert.equal(log().length, before);
  b.rm(PROFILE);
  await b.sync();
  await a.sync();
  assert.ok(!a.has(PROFILE));
});

test('The hook of korsa lets a sync through, and Git problems are named', async (t) => {
  const { a } = await twoDevices(t);
  const bin = tempDir(t);
  fs.writeFileSync(path.join(bin, 'korsa'), '#!/bin/sh\n[ "$1" = check ] && { echo "DRIFT"; exit 1; }\nexit 0\n', { mode: 0o755 });
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = bin + path.delimiter + before;
  installGitHooks(a.vaultDir);
  a.fact('Written after the last korsa sync.');
  assert.throws(() => { a.git('add', '-A', 'projects'); a.git('commit', '-m', 'docs: by hand'); }, /DRIFT/);
  assert.equal((await a.sync()).sent.length, 1);

  a.git('config', 'commit.gpgsign', 'true');
  a.git('config', 'gpg.program', 'no-such-gpg');
  a.put('core/n.md', 'n\n');
  await assert.rejects(a.sync(), code('signing'));
  a.git('config', 'commit.gpgsign', 'false');
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
  t.after(() => { delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER; });
  await assert.rejects(a.sync(), /dubious ownership[\s\S]*safe\.directory/);
});

test('The executable bit of a script arrives and is not sent back', { skip: process.platform === 'win32' }, async (t) => {
  const { a, b, log } = await twoDevices(t);
  const mode = (d: typeof a) => fs.statSync(path.join(d.vaultDir, 'skills/s/run.sh')).mode & 0o111;
  a.put('skills/s/run.sh', '#!/bin/sh\n');
  fs.chmodSync(path.join(a.vaultDir, 'skills/s/run.sh'), 0o755);
  await a.sync();
  await b.sync();
  assert.notEqual(mode(b), 0);
  const before = log().length;
  await b.sync();
  assert.equal(log().length, before);
  fs.chmodSync(path.join(b.vaultDir, 'skills/s/run.sh'), 0o644);
  await b.sync();
  await a.sync();
  assert.equal(mode(a), 0);
});
