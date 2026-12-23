import assert from 'node:assert/strict';
import test from 'node:test';
import { listVersions } from '../src/core/history.js';
import { resolveConflict } from '../src/sync/provider.js';
import { loadConflicts } from '../src/sync/sync-store.js';
import { PROFILE, twoDevices, vaultIdOf } from './helpers/git-devices.js';

test('A real conflict pauses the merge until a person chooses, in both directions', async (t) => {
  for (const keep of ['local', 'remote'] as const) {
    const { a, b, remote } = await twoDevices(t);
    const id = vaultIdOf(b.vaultDir);
    a.put(PROFILE, 'from a\n');
    a.put('core/extra.md', 'also from a\n');
    await a.sync();
    b.put(PROFILE, 'from b\n');
    const first = await b.sync();
    assert.deepEqual(first.conflicts.map((c) => c.relPath), [PROFILE]);
    // Nothing of the merge reaches the vault or the remote while a decision is open.
    assert.equal(b.read(PROFILE), 'from b\n');
    assert.ok(!b.has('core/extra.md'));
    assert.equal(remote(PROFILE), 'from a');
    assert.equal((await b.sync()).conflicts.length, 1);
    assert.equal(loadConflicts(id, b.homeDir).length, 1);

    await resolveConflict(b.ctx, PROFILE, keep);
    assert.equal(loadConflicts(id, b.homeDir).length, 0);
    assert.deepEqual((await b.sync()).conflicts, []);
    const winner = keep === 'local' ? 'from b' : 'from a';
    assert.equal(b.read(PROFILE).trim(), winner);
    assert.equal(remote(PROFILE), winner);
    assert.ok(b.has('core/extra.md'));
    if (keep === 'remote') assert.ok(listVersions(b.ctx, PROFILE).length > 0);
    await a.sync();
    assert.equal(a.read(PROFILE).trim(), winner);
  }
});

test('Deleted on one side and changed on the other is a conflict, and a rejected version can come back', async (t) => {
  const { a, b, remote } = await twoDevices(t);
  a.rm(PROFILE);
  await a.sync();
  b.put(PROFILE, 'still needed\n');
  assert.equal((await b.sync()).conflicts[0].remoteId, 'deleted');
  await resolveConflict(b.ctx, PROFILE, 'local');
  // The other device changes the file once more, so the earlier choice does not cover it.
  a.put(PROFILE, 'back again\n');
  await a.sync();
  assert.equal((await b.sync()).conflicts.length, 1);
  await resolveConflict(b.ctx, PROFILE, 'local');
  await b.sync();
  assert.equal(remote(PROFILE), 'still needed');

  a.put('core/invariants.md', 'changed\n');
  await a.sync();
  b.rm('core/invariants.md');
  assert.equal((await b.sync()).conflicts.length, 1);
  await resolveConflict(b.ctx, 'core/invariants.md', 'local');
  await b.sync();
  assert.throws(() => remote('core/invariants.md'));
});
