import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { changeSetting } from '../src/core/settings-store.js';
import { startAutoSync, waitMinutes } from '../src/sync/auto-sync.js';
import { saveStoredDriveAuth, SCOPE_DRIVE_FILE } from '../src/sync/gdrive-oauth.js';
import { checkProvider, describeFiles, enableProvider, isSyncing, resolveConflict, syncProviders } from '../src/sync/provider.js';
import { connectGit } from '../src/sync/git-engine.js';
import { acquireSyncLock, loadSyncStatus } from '../src/sync/sync-store.js';
import { startUiServer } from '../src/ui/server.js';
import { FakeGoogleDriveServer } from './helpers/fake-drive.js';
import { code, device, git, gitHome, PROFILE, tempDir, twoDevices, vaultIdOf } from './helpers/git-devices.js';
import { signIn } from './helpers/sign-in.js';

test('Hybrid sync gives each folder one owner, and a failing provider pauses only its own', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const { a, bare } = await twoDevices(t, ['git', 'gdrive']);
  const names = git(bare, 'ls-tree', '-r', '--name-only', 'main').split('\n');
  assert.ok(names.every((n) => /^(shared|skills)\//.test(n)), names.join());
  const auth = { version: 1 as const, clientId: 'c', scope: SCOPE_DRIVE_FILE, accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3.6e6, tokenType: 'Bearer' };
  const ctx = { ...a.ctx, fetchImpl: drive.fetchImpl };

  a.put('shared/rules/team.md', '---\ntrigger: manual\n---\nx\n');
  const paused = await syncProviders(ctx);
  assert.deepEqual(paused.map((r) => [r.provider, r.error?.code, r.report?.sent]), [['gdrive', 'signed-out', undefined], ['git', undefined, ['shared/rules/team.md']]]);
  const id = vaultIdOf(a.vaultDir);
  assert.equal(loadSyncStatus(id, a.homeDir).gdrive?.lastError?.code, 'signed-out');
  assert.ok(loadSyncStatus(id, a.homeDir).git?.lastSyncedAt);

  saveStoredDriveAuth(auth, a.homeDir);
  const both = await syncProviders(ctx);
  assert.ok(both.every((r) => r.report), JSON.stringify(both));
  assert.equal(loadSyncStatus(id, a.homeDir).gdrive?.lastError, undefined);
  const onDrive = [...drive.files.values()].flatMap((f) => f.appProperties.korsaPath ?? []);
  assert.ok(onDrive.includes('korsa.yaml') && onDrive.every((n) => /^(korsa\.yaml|core\/|projects\/)/.test(n)), onDrive.join());

  // Moving a folder gives the new owner a full copy and removes nothing from the old one.
  changeSetting(a.ctx, 'storage.folders.core', 'git');
  await syncProviders(ctx);
  assert.match(git(bare, 'ls-tree', '-r', '--name-only', 'main'), /core\/profile\.md[\s\S]*korsa\.yaml/);
  assert.ok([...drive.files.values()].some((f) => f.appProperties.korsaPath === PROFILE && !f.trashed));
});

test('A provider turns on only after its connection test, and the vault keeps working without it', async (t) => {
  const vaultDir = path.join(tempDir(t), 'v');
  initVault({ vaultDir, project: 'demo' });
  const d = device(t, vaultDir, 'd');
  await assert.rejects(syncProviders(d.ctx), code('off'));
  await assert.rejects(enableProvider(d.ctx, 'git', true), code('no-repo'));
  await assert.rejects(enableProvider(d.ctx, 'gdrive', true), code('signed-out'));
  assert.doesNotMatch(d.read('korsa.yaml'), /enabled: true/);
  const offline = async () => { throw new TypeError('fetch failed'); };
  saveStoredDriveAuth({ version: 1, clientId: 'c', scope: SCOPE_DRIVE_FILE, accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3.6e6, tokenType: 'Bearer' }, d.homeDir);
  await assert.rejects(checkProvider({ ...d.ctx, fetchImpl: offline }, 'gdrive'), code('offline'));

  const bare = path.join(tempDir(t), 'r.git');
  git(gitHome, 'init', '-q', '--bare', bare);
  assert.equal(await runCli(['git', 'connect', bare, '--vault', vaultDir, '--home', d.homeDir]), 0);
  await enableProvider(d.ctx, 'git', true);
  const printed = t.mock.method(console, 'log', () => {});
  assert.equal(await runCli(['git', 'sync', '--dry-run', '--vault', vaultDir, '--home', d.homeDir]), 0);
  assert.match(String(printed.mock.calls.at(-1)?.arguments[0]), /dry run, nothing was changed.*[1-9]\d* sent/);
  printed.mock.restore();
  assert.equal(git(bare, 'for-each-ref'), '');
  assert.equal(await runCli(['cloud', 'sync', '--vault', vaultDir, '--home', d.homeDir]), 0);
  assert.match(git(bare, 'ls-tree', '-r', '--name-only', 'main'), /korsa\.yaml/);
  fs.rmSync(bare, { recursive: true });
  assert.equal(await runCli(['git', 'sync', '--vault', vaultDir, '--home', d.homeDir]), 1);
});

test('Automatic sync follows its interval, waits longer after failures, and stops at a conflict', async (t) => {
  assert.deepEqual([0, 1, 2, 3, 20].map((n) => waitMinutes(5, n)), [5, 10, 20, 40, 360]);
  assert.equal(waitMinutes(600, 3), 600);
  const { a, b, bare } = await twoDevices(t);
  let clock = 0;
  const runs: string[] = [];
  const auto = startAutoSync(() => b.ctx, (run) => run && runs.push(run.error?.code ?? 'ok'), () => clock, 1e9);
  t.after(auto.stop);
  const minutes = async (n: number) => { clock += n * 60_000; await auto.tick(); };
  await minutes(1);
  assert.deepEqual(runs, []);
  changeSetting(b.ctx, 'autoSyncMinutes', 5);
  await minutes(1);
  await minutes(4);
  assert.deepEqual(runs, ['ok']);
  fs.renameSync(bare, `${bare}.gone`);
  await minutes(1);
  await minutes(5);
  assert.deepEqual(runs, ['ok', 'not-found']);
  fs.renameSync(`${bare}.gone`, bare);
  await minutes(5);
  assert.deepEqual(runs, ['ok', 'not-found', 'ok']);
  a.put(PROFILE, 'from a\n');
  await a.sync();
  b.put(PROFILE, 'from b\n');
  await minutes(5);
  await minutes(60);
  assert.deepEqual(runs, ['ok', 'not-found', 'ok', 'ok']);
  await resolveConflict(b.ctx, PROFILE, 'local');
  await minutes(1);
  assert.equal(runs.length, 5);
});

test('Each provider lists the files that wait, and none after a sync', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const { a } = await twoDevices(t, ['git', 'gdrive']);
  const ctx = { ...a.ctx, fetchImpl: drive.fetchImpl };
  saveStoredDriveAuth({ version: 1, clientId: 'c', scope: SCOPE_DRIVE_FILE, accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3.6e6, tokenType: 'Bearer' }, a.homeDir);
  assert.ok((await describeFiles(ctx)).waiting.gdrive?.some((f) => f.relPath === PROFILE));
  a.put('shared/rules/old.md', '---\ntrigger: manual\n---\nx\n');
  await syncProviders(ctx);
  const clean = await describeFiles(ctx);
  assert.deepEqual(clean, { waiting: { gdrive: [], git: [] }, left: [], owned: { gdrive: ['core', 'projects', 'korsa.yaml'], git: ['shared', 'skills'] }, conflicts: [] });

  a.put(PROFILE, 'edited\n');
  a.put('shared/rules/new.md', '---\ntrigger: manual\n---\nx\n');
  a.rm('shared/rules/old.md');
  assert.deepEqual((await describeFiles(ctx)).waiting, {
    gdrive: [{ relPath: PROFILE, deleted: false }],
    git: [{ relPath: 'shared/rules/new.md', deleted: false }, { relPath: 'shared/rules/old.md', deleted: true }],
  });
  // A commit that was not pushed still waits.
  a.git('add', '-A', 'shared');
  a.git('commit', '-qm', 'chore: by hand');
  assert.equal((await describeFiles(ctx)).waiting.git?.length, 2);
  await syncProviders(ctx);
  assert.deepEqual((await describeFiles(ctx)).waiting, { gdrive: [], git: [] });

  fs.writeFileSync(path.join(a.vaultDir, '.git', 'HEAD'), 'broken');
  assert.deepEqual((await describeFiles(ctx)).waiting, { gdrive: [], git: null });
  // Windows refuses this while a Git process still runs in the folder.
  fs.renameSync(a.vaultDir, `${a.vaultDir}-moved`);
});

test('A file with a conflict is not also listed as waiting', async (t) => {
  const { a, b } = await twoDevices(t);
  a.put(PROFILE, 'from a\n');
  await a.sync();
  b.put(PROFILE, 'from b\n');
  await syncProviders(b.ctx);
  const { waiting, conflicts } = await describeFiles(b.ctx);
  assert.deepEqual([conflicts, waiting.git?.some((f) => f.relPath === PROFILE)], [[PROFILE], false]);
});

test('A file that only arrives with the next sync is not one that was deleted here', async (t) => {
  const { a, b } = await twoDevices(t);
  a.put(PROFILE, 'from a\n');
  a.put('shared/rules/new.md', '---\ntrigger: manual\n---\nx\n');
  await a.sync();
  b.put(PROFILE, 'from b\n');
  b.put('shared/rules/mine.md', '---\ntrigger: manual\n---\nx\n');
  await syncProviders(b.ctx);
  assert.equal(b.has('shared/rules/new.md'), false);
  assert.deepEqual((await describeFiles(b.ctx)).waiting.git, [{ relPath: 'shared/rules/mine.md', deleted: false }]);
});

test('A new repository address makes every file wait again', async (t) => {
  const { a } = await twoDevices(t);
  assert.deepEqual((await describeFiles(a.ctx)).waiting.git, []);
  const bare = path.join(tempDir(t), 'new.git');
  git(gitHome, 'init', '-q', '--bare', bare);
  await connectGit(a.vaultDir, bare);
  assert.ok((await describeFiles(a.ctx)).waiting.git?.some((f) => f.relPath === PROFILE));
  await syncProviders(a.ctx);
  assert.deepEqual((await describeFiles(a.ctx)).waiting.git, []);
});

test('Files that no sync sends are named with the reason, and looking changes nothing in Git', async (t) => {
  const drive = new FakeGoogleDriveServer();
  const { a } = await twoDevices(t, ['git', 'gdrive']);
  const ctx = { ...a.ctx, fetchImpl: drive.fetchImpl };
  saveStoredDriveAuth({ version: 1, clientId: 'c', scope: SCOPE_DRIVE_FILE, accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3.6e6, tokenType: 'Bearer' }, a.homeDir);
  a.put('.git/info/exclude', 'private.md\n');
  // Over the limit on disk, and below it with the line ends that are sent.
  a.put('projects/demo/research/lines.md', 'x\r\n'.repeat(2 * 1024 * 1024));
  a.put('shared/rules/private.md', '---\ntrigger: manual\n---\nx\n');
  a.put('projects/demo/research/big.txt', 'x'.repeat(5 * 1024 * 1024 + 1));
  const before = await describeFiles(ctx);
  assert.ok(before.waiting.gdrive?.some((f) => f.relPath === 'projects/demo/research/lines.md'));
  assert.equal(before.left.some((f) => f.relPath === 'projects/demo/research/lines.md'), false);
  await syncProviders(ctx);
  const index = a.read('.git/index');
  const later = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(a.vaultDir, 'skills/memory-hygiene/SKILL.md'), later, later);
  const { waiting, left } = await describeFiles(ctx);
  assert.deepEqual(waiting, { gdrive: [], git: [] });
  assert.deepEqual(left, [{ relPath: 'projects/demo/research/big.txt', reason: 'too-large' }, { relPath: 'shared/rules/private.md', reason: 'ignored' }]);
  assert.equal(a.read('.git/index'), index);
});

test('Settings that Git ignores are named too', async (t) => {
  const { a } = await twoDevices(t);
  a.put('.git/info/exclude', 'korsa.yaml\n');
  a.git('rm', '-q', '--cached', 'korsa.yaml');
  a.git('commit', '-qm', 'chore: stop tracking the settings');
  await syncProviders(a.ctx);
  assert.deepEqual((await describeFiles(a.ctx)).left, [{ relPath: 'korsa.yaml', reason: 'ignored' }]);
});

test('A second sync of the same vault does not start, and does not delay the schedule', async (t) => {
  const { a } = await twoDevices(t);
  assert.equal(isSyncing(a.ctx), false);
  const first = syncProviders(a.ctx);
  assert.equal(isSyncing(a.ctx), true);
  assert.equal((await syncProviders(a.ctx))[0].error?.code, 'busy');
  assert.equal(isSyncing(a.ctx), true);
  assert.equal((await first)[0].error, undefined);
  assert.equal(isSyncing(a.ctx), false);

  changeSetting(a.ctx, 'autoSyncMinutes', 5);
  let clock = 0;
  const seen: string[] = [];
  const auto = startAutoSync(() => a.ctx, (run) => seen.push(run ? run.error?.code ?? 'ok' : 'start'), () => clock, 1e9);
  t.after(auto.stop);
  // As if a terminal were syncing.
  const unlock = acquireSyncLock(vaultIdOf(a.vaultDir), a.homeDir);
  assert.equal(isSyncing(a.ctx), true);
  await auto.tick();
  unlock();
  clock += 5 * 60_000;
  await auto.tick();
  assert.deepEqual(seen, ['start', 'busy', 'start', 'ok']);
  assert.equal(loadSyncStatus(vaultIdOf(a.vaultDir), a.homeDir).git?.lastError, undefined);
});

test('The dashboard connects providers and never sends a secret back', async (t) => {
  const vaultDir = path.join(tempDir(t), 'v');
  initVault({ vaultDir, project: 'demo' });
  const homeDir = tempDir(t);
  const drive = new FakeGoogleDriveServer();
  const fetchImpl = async (input: string, init?: RequestInit) =>
    input.startsWith('https://oauth2.googleapis.com/token')
      ? new Response(JSON.stringify({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600, scope: SCOPE_DRIVE_FILE }))
      : input.startsWith('https://oauth2') ? new Response('{}') : drive.fetchImpl(input, init);
  const ui = await startUiServer({ vaultDir, homeDir, port: 0, device: 'box', fetchImpl });
  t.after(() => ui.close());
  const browser = await signIn(ui);
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await browser(`${ui.url}${url}`, { method, headers: { 'X-Korsa-Token': ui.csrfToken }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const raw = await res.text();
    return { status: res.status, raw, data: JSON.parse(raw) };
  };
  const post = (url: string, body: unknown) => call('POST', url, body);
  const google = async () => (await call('GET', '/api/sync')).data.providers.gdrive;

  assert.equal((await post('/api/sync/google', {})).status, 400);
  const early = await post('/api/sync/provider', { provider: 'gdrive', enabled: true });
  assert.deepEqual([early.status, early.data.code], [409, 'signed-out']);
  const { data } = await post('/api/sync/google', { clientId: 'id.apps', clientSecret: 'very-secret' });
  assert.equal((await google()).login.state, 'waiting');
  const target = new URL(data.url);
  assert.equal(target.host, 'accounts.google.com');
  await fetch(`${target.searchParams.get('redirect_uri')}?code=c&state=${target.searchParams.get('state')}`);
  for (let i = 0; i < 50 && !(await google()).signedIn; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await post('/api/sync/provider', { provider: 'gdrive', enabled: true })).status, 200);
  const unlock = acquireSyncLock(vaultIdOf(vaultDir), homeDir);
  assert.equal((await post('/api/sync/run', {})).data.runs[0].error.code, 'busy');
  assert.equal((await call('GET', '/api/sync')).data.running, true);
  unlock();
  assert.equal((await post('/api/sync/run', {})).data.runs[0].error, undefined);
  assert.deepEqual((await call('GET', '/api/sync/files')).data.waiting, { gdrive: [] });
  assert.equal((await call('GET', '/api/sync')).data.running, false);
  const state = await call('GET', '/api/sync');
  assert.deepEqual([state.data.providers.gdrive.signedIn, state.data.providers.gdrive.hasClient], [true, true]);
  for (const url of ['/api/sync', '/api/settings', '/api/overview']) assert.doesNotMatch((await call('GET', url)).raw, /very-secret|"RT"|"AT"/, url);

  const bare = path.join(tempDir(t), 'r.git');
  git(gitHome, 'init', '-q', '--bare', bare);
  assert.equal((await post('/api/sync/git', { url: 'https://a:b@example.com/x' })).data.code, 'password-url');
  assert.equal((await post('/api/sync/git', { url: bare })).status, 200);
  assert.equal((await post('/api/sync/provider', { provider: 'git', enabled: true })).status, 200);
  assert.equal((await call('GET', '/api/sync')).data.plan.mode, 'hybrid');
  assert.equal((await post('/api/sync/google/logout', {})).status, 200);
  assert.equal((await call('GET', '/api/overview')).data.syncProblems, 1);
});
