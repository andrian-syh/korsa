// One test for each defect the audit after the first beta found. Races in memory are in data-safety.test.ts.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { connectHarnessMcp } from '../src/cli/connect.js';
import { initVault } from '../src/cli/init.js';
import { addTopicEntry, loadProjectMemory } from '../src/core/memory.js';
import { resolvePlaneBPaths } from '../src/core/paths.js';
import { findSecrets } from '../src/core/secrets.js';
import { changeSetting } from '../src/core/settings-store.js';
import type { SyncProviderId } from '../src/core/types.js';
import { readVaultDoc } from '../src/core/vault-doc.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { vaultWriteReason } from '../src/plugins/hook-core.js';
import { GoogleDriveClient } from '../src/sync/gdrive-api.js';
import { syncVaultWithGoogleDrive } from '../src/sync/gdrive-engine.js';
import type { OAuthFetchLike } from '../src/sync/gdrive-oauth.js';
import { acquireSyncLock, loadConflicts } from '../src/sync/sync-store.js';
import { FakeGoogleDriveServer } from './helpers/fake-drive.js';

const NOTES = 'shared/rules/notes.md';
const TOPIC = 'projects/demo/topics/t.md';
const rule = (text: string) => `---\ntrigger: manual\n---\n${text}\n`;

function setup(t: TestContext) {
  const dir = (name: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `korsa-beta-${name}-`));
    t.after(() => fs.rmSync(d, { recursive: true, force: true }));
    return d;
  };
  const [vault, workspace, home] = [dir('v'), dir('w'), dir('h')];
  initVault({ vaultDir: vault, project: 'demo' });
  const put = (root: string, rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  };
  const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
  const cli = (cmd: string, ...extra: string[]) => runCli([cmd, '--vault', vault, '--workspace', workspace, '--home', home, ...extra]);
  return { dir, vault, workspace, home, put, read, cli };
}

/** Two devices with the same vault on one simulated Drive. */
function onDrive(t: TestContext) {
  const { dir, put, read } = setup(t);
  const drive = new FakeGoogleDriveServer();
  const device = (vault: string, name: string) => {
    const home = dir(`${name}h`);
    return {
      vault, home,
      put: (rel: string, content: string) => put(vault, rel, content),
      read: (rel: string) => read(vault, rel),
      fact: (text: string) => addTopicEntry({ vaultDir: vault, project: 'demo', topic: 't', actor: name, text }),
      sync: (fetchImpl: OAuthFetchLike = drive.fetchImpl) => syncVaultWithGoogleDrive({
        vaultDir: vault, homeDir: home, device: name,
        client: new GoogleDriveClient({ getAccessToken: async () => 'fake', fetchImpl, sleepMs: async () => {} }),
      }),
    };
  };
  const pair = async (sync: SyncProviderId[] = ['gdrive']) => {
    const first = dir('a');
    initVault({ vaultDir: first, project: 'demo', sync: ['gdrive'] });
    const a = device(first, 'a');
    await a.sync();
    const second = dir('b');
    fs.cpSync(first, second, { recursive: true });
    const b = device(second, 'b');
    if (sync.includes('git')) changeSetting({ vaultDir: second }, 'storage.providers.git.enabled', true);
    await b.sync();
    return { a, b };
  };
  const live = (rel: string) => [...drive.files.values()].filter((f) => !f.trashed && f.appProperties.korsaPath === rel);
  /** Runs \`action\` right after this device has read the list of changes. */
  const afterListing = (action: () => Promise<unknown>): OAuthFetchLike => {
    let done = false;
    return async (url, init) => {
      const res = await drive.fetchImpl(url, init);
      if (!done && url.includes('/changes?')) {
        done = true;
        await action();
      }
      return res;
    };
  };
  return { drive, pair, live, afterListing };
}

test('An entry the user already had under the same name stays theirs, also after the vault drops it', async (t) => {
  const { vault, workspace, put, read, cli } = setup(t);
  const mine = { command: 'mine', env: { A: '1' } };
  put(workspace, '.mcp.json', JSON.stringify({ mcpServers: { github: mine } }));
  put(vault, 'projects/demo/mcp.yaml', 'servers:\n  github:\n    transport: stdio\n    command: vault\n');
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(JSON.parse(read(workspace, '.mcp.json')).mcpServers.github, mine);
  assert.equal(await cli('check'), 0);
  fs.rmSync(path.join(vault, 'projects/demo/mcp.yaml'));
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(JSON.parse(read(workspace, '.mcp.json')).mcpServers.github, mine);
});

test('A name that changes only its case keeps the files that agents read', async (t) => {
  const { vault, workspace, put, cli } = setup(t);
  put(vault, 'skills/memory-hygiene/notes.txt', 'n\n');
  assert.equal(await cli('sync'), 0);
  fs.renameSync(path.join(vault, 'skills/memory-hygiene/notes.txt'), path.join(vault, 'skills/memory-hygiene/Notes.txt'));
  assert.equal(await cli('sync'), 0);
  assert.ok(fs.readdirSync(path.join(workspace, '.agents/skills/memory-hygiene')).includes('Notes.txt'));
  assert.equal(await cli('check'), 0);
});

test('Files kept with --no-prune are still removed by a later sync', async (t) => {
  const { vault, workspace, put, cli } = setup(t);
  put(vault, 'projects/demo/rules/old.md', '---\ndescription: old\ntrigger: model_decision\n---\nOld.\n');
  await cli('sync');
  const file = path.join(workspace, '.claude/rules/old.md');
  const written = fs.existsSync(file) ? file : path.join(workspace, '.agents/rules/old.md');
  assert.ok(fs.existsSync(written));
  fs.rmSync(path.join(vault, 'projects/demo/rules/old.md'));
  await cli('sync', '--no-prune');
  assert.ok(fs.existsSync(written));
  await cli('sync');
  assert.ok(!fs.existsSync(written));
});

test('Connecting again keeps the backup that has the comments of the user', (t) => {
  const { vault, home, put, read } = setup(t);
  put(home, '.codex/config.toml', '# precious\nmodel = "x"\n');
  for (const project of ['demo', 'other']) connectHarnessMcp({ harness: 'codex', vaultDir: vault, project, homeDir: home, env: {} });
  assert.match(read(home, '.codex/config.toml'), /other/);
  assert.match(read(home, '.codex/config.toml.bak'), /# precious/);
});

test('A folder that comes back to Drive is compared with what is there, not uploaded over it', async (t) => {
  const { pair, live } = onDrive(t);
  const { a, b } = await pair(['gdrive', 'git']);
  a.put(NOTES, rule('from a'));
  await a.sync();
  await b.sync();
  b.put(NOTES, rule('from b'));
  changeSetting({ vaultDir: b.vault }, 'storage.providers.git.enabled', false);
  const back = await b.sync();
  assert.deepEqual(back.conflicts.map((c) => c.relPath), [NOTES]);
  assert.deepEqual(live(NOTES).map((f) => f.content.toString()), [rule('from a')]);
});

test('An update another device made during the sync is not overwritten', async (t) => {
  const { pair, live, afterListing } = onDrive(t);
  const { a, b } = await pair();
  a.put(NOTES, rule('base'));
  a.fact('base');
  await a.sync();
  await b.sync();
  a.put(NOTES, rule('from a'));
  b.put(NOTES, rule('from b'));
  a.fact('from a');
  b.fact('from b');
  await assert.rejects(b.sync(afterListing(() => a.sync())), /changed on Drive during the sync/);
  assert.equal(live(NOTES)[0].content.toString(), rule('from a'));
  assert.deepEqual((await b.sync()).conflicts.map((c) => c.relPath), [NOTES]);
  await a.sync();
  for (const d of [a, b]) assert.match(d.read(TOPIC), /from a[\s\S]*from b|from b[\s\S]*from a/);
});

test('Two devices that create the same topic at the same time keep the facts of both', async (t) => {
  const { pair, afterListing } = onDrive(t);
  const { a, b } = await pair();
  a.fact('from a');
  b.fact('from b');
  await b.sync(afterListing(() => a.sync()));
  for (const d of [a, b, a, b]) await d.sync();
  for (const d of [a, b]) assert.deepEqual(loadProjectMemory(d.vault, 'demo').topics[0].entries.map((e) => e.text).sort(), ['from a', 'from b']);
});

test('An edit made in Drive itself reaches the vault', async (t) => {
  const { drive, pair, live } = onDrive(t);
  const { a } = await pair();
  a.put(NOTES, rule('base'));
  await a.sync();
  const [file] = live(NOTES);
  file.content = Buffer.from(rule('typed in drive'));
  file.headRevisionId = 'by-hand';
  drive.changes.push({ seq: drive.seq++, fileId: file.id, removed: false });
  assert.deepEqual((await a.sync()).downloaded, [NOTES]);
  assert.equal(a.read(NOTES), rule('typed in drive'));
});

test('A crash while a conflict is saved does not let the next sync overwrite the other version', async (t) => {
  const { pair, live } = onDrive(t);
  const { a, b } = await pair();
  a.put(NOTES, rule('base'));
  await a.sync();
  await b.sync();
  a.put(NOTES, rule('from a'));
  await a.sync();
  b.put(NOTES, rule('from b'));
  const vaultId = /id: (\S+)/.exec(b.read('korsa.yaml'))![1];
  const index = path.join(resolvePlaneBPaths({ homeDir: b.home }).conflictsDir, vaultId, 'index.json');
  fs.rmSync(index, { force: true });
  fs.mkdirSync(index, { recursive: true });
  await assert.rejects(b.sync());
  fs.rmSync(index, { recursive: true });
  await b.sync();
  assert.equal(live(NOTES)[0].content.toString(), rule('from a'));
  assert.equal(loadConflicts(vaultId, b.home).length, 1);
});

test('A sync lock that has no owner yet counts as taken', (t) => {
  const { home } = setup(t);
  const lock = path.join(resolvePlaneBPaths({ homeDir: home }).stateDir, 'sync-vlt_x.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  assert.throws(() => acquireSyncLock('vlt_x', home), /already running/);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  acquireSyncLock('vlt_x', home)();
});

test('The tools of the inspector give an agent no more rights than its own', async (t) => {
  const { vault, home } = setup(t);
  const save = async (harness: string, file: string) => {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'korsa_app_doc_save', arguments: { path: file, content: 'claudeCode: {}\n' } } },
      { vaultDir: vault, homeDir: home, project: 'demo', harness, device: 'd' },
    );
    return JSON.stringify(res);
  };
  for (const file of ['shared/hooks.yaml', 'shared/mcp.yaml', 'korsa.yaml', TOPIC]) assert.match(await save('antigravity', file), /Only a person changes|is memory/);
  assert.match(await save('claude-code', 'core/profile.md'), /Unknown MCP tool/);
  assert.ok(!fs.existsSync(path.join(vault, 'shared/hooks.yaml')));
});

test('Other Windows names of a vault file do not get around its rules', { skip: process.platform !== 'win32' }, (t) => {
  const { vault, put } = setup(t);
  put(vault, 'shared/hooks.yaml', 'claudeCode: {}\n');
  const file = path.join(vault, 'korsa.yaml');
  const names = [`${file}::$DATA`, `\\\\?\\${file}`, `${file}.`, path.join(vault, 'KORSA.YAML')];
  // Short names can be off on a volume.
  if (fs.existsSync(path.join(vault, 'shared/HOOKS~1.YAM'))) {
    assert.throws(() => readVaultDoc(vault, 'shared/HOOKS~1.YAM'), /another name/);
    names.push(path.join(vault, 'shared', 'HOOKS~1.YAM'), path.join(vault, 'KORSA~1.YAM'));
  }
  for (const name of names) assert.ok(vaultWriteReason([name], vault), name);
  assert.equal(vaultWriteReason([path.join(vault, 'README.md'), path.join(vault, 'src', 'a.ts')], vault), undefined);
});

test('A crafted text does not stall the secret scan', () => {
  const start = Date.now();
  for (const unit of ['a.', 'eyJ-', 'eyJaaaaaaaaaa.b', 'a://b:', 'Bearer a']) assert.deepEqual(findSecrets(unit.repeat(1_000_000 / unit.length)), []);
  assert.ok(Date.now() - start < 10_000, `took ${Date.now() - start} ms`);
  assert.equal(findSecrets(['postgres:', '//user:', 'pass@host'].join('')).length, 1);
  assert.equal(findSecrets(`eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(3000)}.${'c'.repeat(43)}`).length, 1);
});
