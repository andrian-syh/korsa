import assert from 'node:assert/strict';
import test from 'node:test';
import { listVersions } from '../src/core/history.js';
import { loadProjectMemory } from '../src/core/memory.js';
import { code, git, PROFILE, twoDevices } from './helpers/git-devices.js';

test('Two devices share a vault through Git, and memory merges by itself', async (t) => {
  const { a, b, remote, bare } = await twoDevices(t);
  a.put(PROFILE, 'from a\n');
  a.put('shared/rules/new.md', '---\ntrigger: manual\n---\nx\n');
  a.fact('fact from a');
  assert.deepEqual((await a.sync()).sent.sort(), ['core/profile.md', 'projects/demo/topics/auth.md', 'shared/rules/new.md']);
  assert.deepEqual((await b.sync()).received.sort(), ['core/profile.md', 'projects/demo/topics/auth.md', 'shared/rules/new.md']);
  assert.equal(b.read(PROFILE), 'from a\n');
  assert.equal(listVersions(b.ctx, PROFILE).length, 1);

  // Both sides add a fact at the same place, which Git alone cannot merge.
  a.fact('second from a');
  b.fact('second from b');
  a.rm('shared/rules/new.md');
  await a.sync();
  const merged = await b.sync();
  assert.deepEqual([merged.merged, merged.received, merged.conflicts], [['projects/demo/topics/auth.md'], ['shared/rules/new.md'], []]);
  assert.ok(!b.has('shared/rules/new.md'));
  await a.sync();
  for (const d of [a, b]) {
    assert.deepEqual(loadProjectMemory(d.vaultDir, 'demo').topics[0].entries.map((e) => e.text).sort(), ['fact from a', 'second from a', 'second from b']);
    assert.equal(d.git('status', '--porcelain', '--', 'core', 'projects', 'shared', 'skills').replace(/^\?\? .*catalog\.yaml$/m, ''), '');
  }
  assert.equal(git(bare, 'rev-parse', 'main'), a.git('rev-parse', 'HEAD'));
  assert.doesNotMatch(git(bare, 'ls-tree', '-r', '--name-only', 'main'), /catalog\.yaml/);
  assert.match(remote('projects/demo/topics/auth.md'), /second from a[\s\S]*second from b|second from b[\s\S]*second from a/);
  const idle = await a.sync();
  assert.deepEqual([idle.sent, idle.received, idle.merged], [[], [], []]);
});

test('A large vault arrives with a few Git processes, not one for each file', async (t) => {
  const { a, b } = await twoDevices(t);
  for (let i = 0; i < 400; i++) a.put(`skills/memory-hygiene/references/n${i}.md`, `note ${i}\n`);
  await a.sync();
  const start = Date.now();
  assert.equal((await b.sync()).received.length, 400);
  assert.ok(Date.now() - start < 30_000, `took ${Date.now() - start} ms`);
  assert.equal(b.read('skills/memory-hygiene/references/n399.md'), 'note 399\n');
});

test('Facts added while a sync runs are never lost', async (t) => {
  const { a, b } = await twoDevices(t);
  a.fact('remote');
  b.fact('local');
  await a.sync();
  const added: string[] = ['local', 'remote'];
  const timer = setInterval(() => {
    added.push(`during ${added.length}`);
    b.fact(added.at(-1)!);
  }, 25);
  try {
    // A sync that notices the change may stop, but not drop it.
    await b.sync().catch((err: unknown) => code('changed')(err));
  } finally {
    clearInterval(timer);
  }
  await b.sync();
  assert.ok(added.length > 2);
  assert.deepEqual(loadProjectMemory(b.vaultDir, 'demo').topics[0].entries.map((e) => e.text).sort(), added.sort());
});
