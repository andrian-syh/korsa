// One test for each defect the audit before the first release found.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { applyPlannedWrites } from '../src/core/fs-atomic.js';
import { addTopicEntry, compactTopic, createDecision, writeWorkingHandoff } from '../src/core/memory.js';
import { resolvePlaneBPaths } from '../src/core/paths.js';
import { listPlaneAFiles } from '../src/core/plane-a.js';
import { findSecrets } from '../src/core/secrets.js';
import type { HarnessId } from '../src/core/types.js';
import { restoreVaultItem } from '../src/core/vault-files.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { buildSessionContext } from '../src/plugins/hook-core.js';
import { startAutoSync } from '../src/sync/auto-sync.js';
import { loginWithLoopbackPkce } from '../src/sync/gdrive-oauth.js';
import { acquireSyncLock, SyncError } from '../src/sync/sync-store.js';
import { twoDevices } from './helpers/git-devices.js';

function setup(t: TestContext) {
  const dir = (name: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `korsa-audit-${name}-`));
    t.after(() => fs.rmSync(d, { recursive: true, force: true }));
    return d;
  };
  const [vault, home] = [dir('v'), dir('h')];
  initVault({ vaultDir: vault, project: 'demo' });
  const file = (rel: string) => path.join(vault, rel);
  const put = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), content);
  };
  const sync = async (targets?: HarnessId[]) => {
    const compiled = await runCompilePipeline({ vaultDir: vault, homeDir: home, targets });
    assert.ok(compiled.ok, JSON.stringify(compiled.allDiagnostics.filter((d) => d.severity === 'error')));
    await applyPlannedWrites(vault, compiled.writes, { homeDir: home, activeHarnesses: compiled.activeHarnesses });
  };
  return { vault, home, dir, file, put, sync, read: (rel: string) => fs.readFileSync(file(rel), 'utf8'), has: (rel: string) => fs.existsSync(file(rel)) };
}

test('Hooks the user wrote for Codex and Cursor survive a sync, and vault hooks leave again', async (t) => {
  const v = setup(t);
  v.put('.codex/config.toml', '[[hooks.Stop]]\nmatcher = "mine"\n\n[[hooks.PreToolUse]]\nmatcher = "mine"\n');
  v.put('.cursor/hooks.json', JSON.stringify({ version: 1, hooks: { beforeShellExecution: [{ command: 'guard' }] } }));
  v.put('shared/hooks.yaml', 'codex:\n  PreToolUse:\n    - matcher: vault\ncursor:\n  hooks:\n    stop:\n      - command: vault\n');
  await v.sync();
  assert.equal(v.read('.codex/config.toml').match(/matcher = "mine"/g)?.length, 2);
  assert.match(v.read('.codex/config.toml'), /matcher = "vault"/);
  assert.deepEqual(JSON.parse(v.read('.cursor/hooks.json')).hooks, { beforeShellExecution: [{ command: 'guard' }], stop: [{ command: 'vault' }] });
  await v.sync();
  assert.equal(v.read('.codex/config.toml').match(/matcher = "vault"/g)?.length, 1);

  fs.rmSync(v.file('shared/hooks.yaml'));
  await v.sync();
  assert.equal(v.read('.codex/config.toml').match(/matcher = "mine"/g)?.length, 2);
  assert.doesNotMatch(v.read('.codex/config.toml') + v.read('.cursor/hooks.json'), /vault/);
});

test('A sync for one agent keeps the files that the others share', async (t) => {
  const v = setup(t);
  v.put('projects/demo/rules/api.md', '---\ndescription: api\ntrigger: always_on\nsubdir: api\n---\nAPI rule.\n');
  await v.sync();
  assert.ok(v.has('api/AGENTS.md'));
  v.put('skills/for-codex/SKILL.md', '---\nname: for-codex\ndescription: Use when testing.\nharnesses: [codex]\n---\nText.\n');
  await v.sync();
  await v.sync(['claude-code']);
  assert.ok(v.has('api/AGENTS.md'));
  assert.ok(v.has('.agents/skills/for-codex/SKILL.md'));
});

test('A skill for Claude Code only stays out of the folder other agents read', async (t) => {
  const v = setup(t);
  v.put('skills/only-claude/SKILL.md', '---\nname: only-claude\ndescription: Use when testing.\nharnesses: [claude-code]\n---\nText.\n');
  await v.sync();
  assert.ok(v.has('.claude/skills/only-claude/SKILL.md'));
  assert.ok(!v.has('.agents/skills/only-claude/SKILL.md'));
});

test('Prose about Bearer authentication is not a secret, and a token is', () => {
  for (const text of ['Use Bearer authentication for the API.', 'Send Bearer credentials.']) assert.deepEqual(findSecrets(text), [], text);
  for (const token of ['abc123def456', 'AbCdEfGhIjKlMnOpQrStUvWxYz']) assert.equal(findSecrets(`Authorization: Bearer ${token}`).length, 1, token);
});

test('Memory operations refuse a folder that is a link', (t) => {
  const v = setup(t);
  const outside = v.dir('outside');
  const base = { vaultDir: v.vault, project: 'demo' };
  addTopicEntry({ ...base, topic: 'pay', text: 'One fact.', actor: 'cli:box' });
  for (const name of ['topics', 'decisions']) {
    fs.cpSync(v.file(`projects/demo/${name}`), path.join(outside, name), { recursive: true });
    fs.rmSync(v.file(`projects/demo/${name}`), { recursive: true });
    fs.symlinkSync(path.join(outside, name), v.file(`projects/demo/${name}`), 'junction');
  }
  assert.throws(() => compactTopic({ ...base, homeDir: v.home, topic: 'pay' }), /[Ss]ymlink/);
  assert.throws(() => createDecision({ ...base, slug: 'x', title: 'x', summary: 'x', context: 'x', decision: 'x' }), /[Ss]ymlink/);
  assert.equal(fs.readdirSync(path.join(outside, 'decisions')).length, 0);
});

test('An MCP server without settings is named, and system files are not vault files', async (t) => {
  const v = setup(t);
  v.put('core/.DS_Store', '\0');
  v.put('skills/Thumbs.db', '\0');
  assert.ok(!listPlaneAFiles(v.vault).some((f) => /DS_Store|Thumbs/.test(f.relPath)));
  v.put('shared/mcp.yaml', 'servers:\n  empty:\n');
  await assert.rejects(runCompilePipeline({ vaultDir: v.vault, homeDir: v.home }), /MCP server "empty" has no settings/);
});

test('An earlier version comes back byte for byte', async (t) => {
  const v = setup(t);
  const { keepVersions } = await import('../src/core/history.js');
  const ctx = { vaultDir: v.vault, homeDir: v.home, validate: async () => undefined };
  const first = Buffer.from([0, 255, 200, 13, 10]);
  fs.writeFileSync(v.file('skills/memory-hygiene/logo.png'), Buffer.from([0, 1]));
  keepVersions(ctx, [{ relPath: 'skills/memory-hygiene/logo.png', content: first }]);
  await restoreVaultItem(ctx, 'skills/memory-hygiene/logo.png');
  assert.deepEqual(fs.readFileSync(v.file('skills/memory-hygiene/logo.png')), first);
});

test('A session gets the handoff unless its own AGENTS.md has it', (t) => {
  const v = setup(t);
  const ctx = { vaultDir: v.vault, project: 'demo', homeDir: v.home } as Parameters<typeof buildSessionContext>[0];
  writeWorkingHandoff({ vaultDir: v.vault, homeDir: v.home, project: 'demo', device: 'box', branch: 'main', harness: 'cli', status: 'active', objective: 'Ship the parser', nextSteps: [], activeFiles: [], blockers: [] });
  v.put('AGENTS.md', 'Ship the parser');
  assert.doesNotMatch(buildSessionContext(ctx, false), /Ship the parser/);
  assert.match(buildSessionContext(ctx, false, v.dir('repo')), /Ship the parser/);
});

test('A foreign request neither ends a Google sign-in nor the program', async () => {
  const signIn = loginWithLoopbackPkce({
    clientId: 'c', scope: 's', timeoutMs: 10_000,
    fetchImpl: async () => new Response('{}', { status: 400 }),
    onAuthorizeUrl: async (link) => {
      const url = new URL(link);
      const callback = url.searchParams.get('redirect_uri')!;
      const { port } = new URL(callback);
      const { request } = await import('node:http');
      const status = await new Promise((resolve) => request({ host: '127.0.0.1', port, path: '//[' }, (res) => resolve(res.statusCode)).end());
      assert.equal(status, 404);
      for (const query of ['?error=x', '?code=evil&state=x', `?state=${url.searchParams.get('state')}`]) assert.equal((await fetch(callback + query)).status, 400);
      assert.equal((await fetch(`${callback}?error=access_denied&state=${url.searchParams.get('state')}`)).status, 400);
    },
  });
  await assert.rejects(signIn, /access_denied/);
});

test('A file outside the vault that is already on the remote does not block a merge', async (t) => {
  const { a, b } = await twoDevices(t);
  a.put('fixture.txt', `token ghp_${'a1'.repeat(18)}\n`);
  a.git('add', 'fixture.txt');
  a.git('commit', '-qm', 'fixture');
  a.git('push', '-q', 'origin', 'HEAD:main');
  b.put('core/profile.md', 'from b\n');
  assert.deepEqual((await b.sync()).sent, ['core/profile.md']);
});

test('Git sync scans merge commits, and finishes a deletion that is already staged', async (t) => {
  const { a } = await twoDevices(t);
  a.put('shared/rules/old.md', '---\ntrigger: manual\n---\nx\n');
  await a.sync();
  a.git('rm', '-q', 'shared/rules/old.md');
  assert.deepEqual((await a.sync()).sent, ['shared/rules/old.md']);

  a.git('checkout', '-q', '-b', 'side');
  a.put('notes.txt', 'side\n');
  a.git('add', 'notes.txt');
  a.git('commit', '-qm', 'side');
  a.git('checkout', '-q', 'main');
  a.git('merge', '-q', '--no-ff', '--no-commit', 'side');
  a.put('notes.txt', `token ghp_${'a1'.repeat(18)}\n`);
  a.git('add', 'notes.txt');
  a.git('commit', '-qm', 'merge side');
  await assert.rejects(a.sync(), (err) => err instanceof SyncError && err.code === 'secret');
});

test('A lock left by a crash expires, and a taken lock is not released by its old owner', (t) => {
  const { home } = setup(t);
  const release = acquireSyncLock('vlt_x', home);
  const lock = path.join(resolvePlaneBPaths({ homeDir: home }).stateDir, 'sync-vlt_x.lock');
  assert.throws(() => acquireSyncLock('vlt_x', home), /already running/);
  const hourAgo = new Date(Date.now() - 3_600_000);
  fs.utimesSync(lock, hourAgo, hourAgo);
  const second = acquireSyncLock('vlt_x', home);
  release();
  assert.ok(fs.existsSync(lock));
  second();
  assert.ok(!fs.existsSync(lock));
});

test('Automatic sync ignores a broken interval and a clock that was set back', async (t) => {
  const v = setup(t);
  v.put('korsa.yaml', v.read('korsa.yaml').replace(/gdrive:\n(\s+)enabled: false/, 'gdrive:\n$1enabled: true'));
  const config = resolvePlaneBPaths({ homeDir: v.home }).configFile;
  fs.mkdirSync(path.dirname(config), { recursive: true });
  let now = 10 * 3_600_000;
  let runs = 0;
  const auto = startAutoSync(() => ({ vaultDir: v.vault, homeDir: v.home, device: 'box' }), (run) => run && runs++, () => now, 1_000_000);
  t.after(auto.stop);
  fs.writeFileSync(config, 'autoSyncMinutes: 5m\n');
  await auto.tick();
  assert.equal(runs, 0);
  fs.writeFileSync(config, 'autoSyncMinutes: 5\n');
  await auto.tick();
  await auto.tick();
  assert.equal(runs, 1);
  now -= 5 * 3_600_000;
  await auto.tick();
  assert.equal(runs, 2);
});

test('init keeps the identity of a vault, and refuses an unknown agent before it writes', async (t) => {
  const v = setup(t);
  const before = v.read('korsa.yaml');
  t.mock.method(console, 'log', () => undefined);
  v.put('core/profile.md', 'mine\n');
  assert.equal(await runCli(['init', v.vault, '--force']), 0);
  assert.equal(v.read('korsa.yaml'), before);
  assert.match(v.read('core/profile.md'), /Operator Profile/);
  assert.ok(!v.has('projects/default'));
  const empty = path.join(v.dir('new'), 'vault');
  await assert.rejects(runCli(['init', empty, '--targets', 'bogus']), /targets/);
  assert.ok(!fs.existsSync(empty));
});

test('The command line refuses a dry run it cannot do, and prints JSON and help everywhere', async (t) => {
  const v = setup(t);
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const at = ['--vault', v.vault, '--home', v.home];
  await assert.rejects(runCli(['build', '--dry-run', ...at]), /--dry-run works with/);
  await assert.rejects(runCli(['file', 'delete', 'core/profile.md', '--dry-run', ...at]), /--dry-run works with/);
  assert.equal(await runCli(['sync', '--dry-run', ...at]), 0);
  assert.equal(await runCli(['mem', '--vault', v.dir('none'), '--home', v.home]), 0);
  lines.length = 0;
  assert.equal(await runCli(['config', 'set', 'ui.theme', 'dark', '--json', ...at]), 0);
  assert.equal(JSON.parse(lines.join('\n')).value, 'dark');
  assert.equal(await runCli(['doctor', '--vault', v.dir('none2'), '--home', v.home]), 1);
  assert.match(lines.join('\n'), /plane-b-paths/);
});

test('The memory catalog over MCP is marked as reference data', async (t) => {
  const v = setup(t);
  const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'korsa://projects/demo/catalog' } }, { vaultDir: v.vault, homeDir: v.home, project: 'demo', device: 'box', harness: 'mcp' } as never);
  assert.match(JSON.stringify(res), /korsa_memory_data trust/);
});
