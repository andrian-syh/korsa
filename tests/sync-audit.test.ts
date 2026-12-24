// Sync defects that the audit after the second beta found.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { initVault } from '../src/cli/init.js';
import { loadCanonicalIR } from '../src/core/loader.js';
import { addTopicEntry, mergeMemoryFile } from '../src/core/memory.js';
import { GoogleDriveClient, MAX_MULTIPART_UPLOAD_BYTES } from '../src/sync/gdrive-api.js';
import { resolveDriveConflict, syncVaultWithGoogleDrive } from '../src/sync/gdrive-engine.js';
import { FakeGoogleDriveServer } from './helpers/fake-drive.js';
import { code, git, gitHome, tempDir, twoDevices } from './helpers/git-devices.js';

const TOPIC = 'projects/demo/topics/t.md';

function driveDevice(t: TestContext, vaultDir: string, name: string) {
  const homeDir = tempDir(t);
  return {
    vaultDir, homeDir,
    fact: (text: string) => addTopicEntry({ vaultDir, project: 'demo', topic: 't', actor: name, text }),
    has: (rel: string) => fs.existsSync(path.join(vaultDir, rel)),
    sync: (drive: FakeGoogleDriveServer, fetchImpl: typeof drive.fetchImpl = drive.fetchImpl) => syncVaultWithGoogleDrive({
      vaultDir, homeDir, device: name,
      client: new GoogleDriveClient({ getAccessToken: async () => 'fake', fetchImpl, sleepMs: async () => {} }),
    }),
  };
}

function driveVault(t: TestContext): string {
  const vaultDir = path.join(tempDir(t), 'vault');
  initVault({ vaultDir, project: 'demo', sync: ['gdrive'] });
  return vaultDir;
}

/** A second folder that holds the same vault. */
function copyOf(t: TestContext, vaultDir: string): string {
  const copy = path.join(tempDir(t), 'copy');
  fs.cpSync(vaultDir, copy, { recursive: true });
  return copy;
}

const live = (drive: FakeGoogleDriveServer, rel: string) => [...drive.files.values()].filter((f) => !f.trashed && f.appProperties.korsaPath === rel);

test('A rename that changes only the case arrives as a rename', async (t) => {
  for (const next of ['same text\n', 'other text\n']) {
    const { a, b, remote } = await twoDevices(t);
    a.put('core/Notes.md', 'same text\n');
    await a.sync();
    await b.sync();
    a.git('mv', 'core/Notes.md', 'core/notes.md');
    a.put('core/notes.md', next);
    a.git('commit', '-q', '-a', '-m', 'docs: rename');
    await a.sync();
    await b.sync();
    assert.equal(b.read('core/notes.md'), next);
    assert.deepEqual(fs.readdirSync(path.join(b.vaultDir, 'core')).filter((f) => /notes/i.test(f)), ['notes.md']);
    assert.deepEqual((await b.sync()).sent, []);
    assert.equal(remote('core/notes.md'), next.trim());
  }
});

test('Git variables of another repository never redirect a sync', async (t) => {
  const { a, remote } = await twoDevices(t);
  const other = path.join(tempDir(t), 'other');
  git(gitHome, 'init', '-q', '-b', 'main', other);
  a.put('core/private.md', 'mine\n');
  process.env.GIT_DIR = path.join(other, '.git');
  try {
    await a.sync();
  } finally {
    delete process.env.GIT_DIR;
  }
  assert.equal(remote('core/private.md'), 'mine');
  assert.throws(() => git(other, 'rev-parse', '--verify', 'HEAD'));
});

test('A secret at the start of a line in an older commit stops the push', async (t) => {
  const { a } = await twoDevices(t);
  a.put('core/key.md', `${['1/', '/0g'].join('')}${'a1B2'.repeat(8)}\n`);
  a.git('add', 'core/key.md');
  a.git('commit', '-q', '-m', 'docs: add key');
  a.rm('core/key.md');
  a.git('commit', '-q', '-a', '-m', 'docs: remove key');
  await assert.rejects(a.sync(), code('secret'));
});

test('Another Google account gets the whole vault, and nothing here is removed', async (t) => {
  const a = driveDevice(t, driveVault(t), 'a');
  a.fact('Kept fact.');
  await a.sync(new FakeGoogleDriveServer());
  const next = new FakeGoogleDriveServer();
  const report = await a.sync(next);
  assert.ok(report.uploaded.includes(TOPIC));
  assert.deepEqual(report.trashedLocal, []);
  assert.equal(live(next, TOPIC).length, 1);
  assert.deepEqual((await a.sync(next)).uploaded, []);
});

test('An old copy of the vault on the same device never replaces newer files on Drive', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const a = driveDevice(t, driveVault(t), 'a');
  const put = (dir: string, rel: string, text: string) => fs.writeFileSync(path.join(dir, rel), text);
  const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
  put(a.vaultDir, 'core/profile.md', 'first\n');
  await a.sync(drive);
  const copy = { ...a, vaultDir: copyOf(t, a.vaultDir) };
  const syncCopy = () => syncVaultWithGoogleDrive({
    vaultDir: copy.vaultDir, homeDir: a.homeDir, device: 'a', client: new GoogleDriveClient({ getAccessToken: async () => 'fake', fetchImpl: drive.fetchImpl, sleepMs: async () => {} }),
  });
  put(a.vaultDir, 'core/profile.md', 'second\n');
  put(a.vaultDir, 'core/new-note.md', 'new\n');
  await a.sync(drive);

  const report = await syncCopy();
  assert.deepEqual([report.uploaded, report.trashedRemote], [[], []]);
  assert.deepEqual(report.conflicts.map((c) => c.relPath), ['core/profile.md']);
  assert.equal(read(copy.vaultDir, 'core/new-note.md'), 'new\n');

  // The original still has its files, and a conflict is settled where it was found.
  const resolve = (vaultDir: string) => resolveDriveConflict({ vaultDir, relPath: 'core/profile.md', keep: 'remote', homeDir: a.homeDir });
  await assert.rejects(resolve(a.vaultDir), /belongs to the copy of the vault/);
  await resolve(copy.vaultDir);
  assert.deepEqual([read(copy.vaultDir, 'core/profile.md'), read(a.vaultDir, 'core/profile.md')], ['second\n', 'second\n']);
  assert.deepEqual((await syncCopy()).conflicts, []);
  const back = await a.sync(drive);
  assert.deepEqual([back.uploaded, back.trashedRemote, back.trashedLocal, back.conflicts], [[], [], [], []]);
});

test('A skill deleted on one device leaves no folder that breaks the other', async (t) => {
  const compiles = (vaultDir: string) => loadCanonicalIR({ vaultDir, project: 'demo' }).skills.map((s) => s.name);
  const files = ['skills/demo/SKILL.md', 'skills/demo/references/more.md'];
  const text = '---\nname: demo\ndescription: Demo\n---\nText\n';

  const drive = new FakeGoogleDriveServer();
  const a = driveDevice(t, driveVault(t), 'a');
  const b = driveDevice(t, copyOf(t, a.vaultDir), 'b');
  const git2 = await twoDevices(t);
  for (const [one, two, sync] of [[a, b, (d: typeof a) => d.sync(drive)], [git2.a, git2.b, (d: typeof git2.a) => d.sync()]] as unknown as Array<[typeof a, typeof a, (d: typeof a) => Promise<unknown>]>) {
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(one.vaultDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(one.vaultDir, rel), text);
    }
    await sync(one);
    await sync(two);
    assert.ok(compiles(two.vaultDir).includes('demo'));
    // The Finder leaves this file, and no sync carries it.
    fs.writeFileSync(path.join(two.vaultDir, 'skills/demo/.DS_Store'), 'x');
    fs.rmSync(path.join(one.vaultDir, 'skills/demo'), { recursive: true });
    await sync(one);
    await sync(two);
    assert.ok(!two.has('skills/demo'));
    assert.ok(!compiles(two.vaultDir).includes('demo'));
    // A folder that an earlier korsa left behind does not count as a skill either.
    fs.mkdirSync(path.join(two.vaultDir, 'skills/demo/references'), { recursive: true });
    assert.ok(!compiles(two.vaultDir).includes('demo'));
    fs.writeFileSync(path.join(two.vaultDir, 'skills/demo/references/more.md'), text);
    assert.throws(() => compiles(two.vaultDir), /missing SKILL\.md/);
  }
});

test('A path longer than one Drive property syncs both ways', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const a = driveDevice(t, driveVault(t), 'a');
  const b = driveDevice(t, copyOf(t, a.vaultDir), 'b');
  const paths = [115, 116, 230].map((bytes) => {
    const start = 'skills/demo/references/';
    return `${start}${'é'.repeat(20)}${'n'.repeat(bytes - start.length - 40 - 3)}.md`;
  });
  fs.mkdirSync(path.join(a.vaultDir, 'skills/demo/references'), { recursive: true });
  fs.writeFileSync(path.join(a.vaultDir, 'skills/demo/SKILL.md'), '---\nname: demo\ndescription: Demo\n---\nText\n');
  for (const rel of paths) fs.writeFileSync(path.join(a.vaultDir, rel), rel);
  await a.sync(drive);
  await b.sync(drive);
  for (const rel of paths) assert.equal(fs.readFileSync(path.join(b.vaultDir, rel), 'utf8'), rel);
  // An earlier korsa must not see a cut path, or it would save the file under a wrong name.
  assert.deepEqual([...drive.files.values()].map((f) => f.appProperties.korsaPath).filter((p) => p?.includes('n'.repeat(20))), [paths[0]]);

  fs.writeFileSync(path.join(b.vaultDir, paths[2]), 'changed');
  fs.rmSync(path.join(b.vaultDir, paths[1]));
  await b.sync(drive);
  const report = await a.sync(drive);
  assert.deepEqual([report.downloaded, report.trashedLocal], [[paths[2]], [paths[1]]]);
  // Without its state, the device reads the same paths from the full list.
  const fresh = driveDevice(t, copyOf(t, a.vaultDir), 'c');
  assert.deepEqual(await fresh.sync(drive).then((r) => [r.uploaded, r.downloaded, r.conflicts]), [[], [], []]);
});

test('Deleting a file removes the second copy that two devices made', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const vaultDir = driveVault(t);
  const a = driveDevice(t, vaultDir, 'a');
  await a.sync(drive);
  const b = driveDevice(t, copyOf(t, vaultDir), 'b');
  await b.sync(drive);
  a.fact('From a.');
  b.fact('From b.');
  // B creates the topic while A is about to do the same.
  let raced = false;
  await a.sync(drive, async (input, init) => {
    if (!raced && String(input).includes('/upload/')) {
      raced = true;
      await b.sync(drive);
    }
    return drive.fetchImpl(input, init);
  });
  assert.equal(live(drive, TOPIC).length, 2);
  await b.sync(drive);
  await a.sync(drive);
  fs.rmSync(path.join(vaultDir, TOPIC));
  await a.sync(drive);
  assert.equal(live(drive, TOPIC).length, 0);
  await b.sync(drive);
  assert.ok(!b.has(TOPIC));
});

test('A delete does not throw away what another device uploaded in the meantime', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const vaultDir = driveVault(t);
  const a = driveDevice(t, vaultDir, 'a');
  a.fact('Old fact.');
  await a.sync(drive);
  const b = driveDevice(t, copyOf(t, vaultDir), 'b');
  await b.sync(drive);
  b.fact('New fact.');
  fs.rmSync(path.join(vaultDir, TOPIC));
  let raced = false;
  await assert.rejects(a.sync(drive, async (input, init) => {
    const res = await drive.fetchImpl(input, init);
    if (!raced && new URL(input).pathname.endsWith('/changes')) {
      raced = true;
      await b.sync(drive);
    }
    return res;
  }), code('changed'));
  await a.sync(drive);
  assert.match(fs.readFileSync(path.join(vaultDir, TOPIC), 'utf8'), /New fact/);
});

test('Files that Drive erased for good stay deleted', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const vaultDir = driveVault(t);
  const gone = ['core/a1.md', 'core/a2.md', 'core/a3.md', 'core/a4.md'];
  for (const rel of gone) fs.writeFileSync(path.join(vaultDir, rel), rel);
  const a = driveDevice(t, vaultDir, 'a');
  await a.sync(drive);
  for (const rel of gone) {
    const [file] = live(drive, rel);
    drive.files.delete(file.id);
    drive.changes.push({ seq: drive.seq++, fileId: file.id, removed: true });
  }
  const report = await a.sync(drive);
  assert.deepEqual([report.uploaded, report.trashedLocal], [[], gone]);
});

test('A file edited in Drive with Windows line ends can be changed and deleted here', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const vaultDir = driveVault(t);
  const note = path.join(vaultDir, 'core/n.md');
  fs.writeFileSync(note, 'one\n');
  const a = driveDevice(t, vaultDir, 'a');
  await a.sync(drive);
  const editInDrive = async () => {
    const [file] = live(drive, 'core/n.md');
    file.content = Buffer.from('one\r\ntwo\r\n');
    drive.changes.push({ seq: drive.seq++, fileId: file.id, removed: false });
    await a.sync(drive);
    assert.equal(fs.readFileSync(note, 'utf8'), 'one\ntwo\n');
  };
  await editInDrive();
  fs.writeFileSync(note, 'three\n');
  assert.deepEqual((await a.sync(drive)).uploaded, ['core/n.md']);
  await editInDrive();
  fs.rmSync(note);
  assert.deepEqual((await a.sync(drive)).trashedRemote, ['core/n.md']);
});

test('One file that is too large does not stop the others, and leftovers are not sent', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const vaultDir = driveVault(t);
  const a = driveDevice(t, vaultDir, 'a');
  fs.writeFileSync(path.join(vaultDir, 'skills/memory-hygiene/big.bin'), Buffer.alloc(MAX_MULTIPART_UPLOAD_BYTES + 1));
  fs.writeFileSync(path.join(vaultDir, 'core/desktop.ini'), 'x');
  fs.writeFileSync(path.join(vaultDir, 'core/.profile.md.12.3.tmp'), 'x');
  await assert.rejects(a.sync(drive), /Everything else is synced.*big\.bin/);
  assert.equal(live(drive, 'core/profile.md').length, 1);
  assert.equal(live(drive, 'core/desktop.ini').length + live(drive, 'core/.profile.md.12.3.tmp').length, 0);
});

test('A fact edited by hand is a conflict, not two facts with one id', () => {
  const topic = (text: string) => Buffer.from(`---\nid: t\ntitle: t\n---\n- [id:abc123][ts:2026-01-01T00:00:00Z][by:a] ${text}\n`);
  assert.equal(mergeMemoryFile(TOPIC, topic('Port 80.'), topic('Port 443.')), null);
  assert.notEqual(mergeMemoryFile(TOPIC, topic('Port 80.'), topic('Port 80.')), null);
});
