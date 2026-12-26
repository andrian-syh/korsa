import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { vaultValidator } from '../src/cli/pipeline.js';
import { changedText, listChanges, markSeen, undoChange } from '../src/core/changes.js';
import { vaultHistoryDir } from '../src/core/history.js';
import { addTopicEntry, appendRecallLog, compactTopic, createDecision, writeWorkingHandoff } from '../src/core/memory.js';
import { createVaultItem, deleteVaultItem } from '../src/core/vault-files.js';
import { noteWriter } from '../src/core/writers.js';
import { startUiServer } from '../src/ui/server.js';
import { signIn } from './helpers/sign-in.js';

const RULE = 'shared/rules/style.md';
const TOPIC = 'projects/demo/topics/auth.md';
const rule = (text: string) => `---\ntrigger: manual\n---\n${text}\n`;

function vault(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-ch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const [vaultDir, homeDir] = [path.join(root, 'v'), path.join(root, 'home')];
  initVault({ vaultDir, project: 'demo' });
  const abs = (rel: string) => path.join(vaultDir, rel);
  const ctx = { vaultDir, homeDir };
  return {
    ctx, vaultDir, homeDir,
    write: { ...ctx, by: 'claude-code:laptop', validate: vaultValidator({ ...ctx, project: 'demo' }, '') },
    put: (rel: string, text: string) => { fs.mkdirSync(path.dirname(abs(rel)), { recursive: true }); fs.writeFileSync(abs(rel), text); },
    read: (rel: string) => fs.readFileSync(abs(rel), 'utf8'),
    has: (rel: string) => fs.existsSync(abs(rel)),
    rm: (rel: string) => fs.rmSync(abs(rel)),
    fact: (text: string, more = {}) => addTopicEntry({ vaultDir, project: 'demo', topic: 'auth', text, actor: 'codex:laptop', ...more }),
    seeAll: () => markSeen(ctx, new Map(listChanges(ctx).changes.map((c) => [c.path, c.sha256]))),
  };
}

test('Changes name every file with its writer, also one that korsa did not write', async (t) => {
  const v = vault(t);
  v.put(RULE, rule('one'));
  v.put('shared/rules/old.md', rule('old'));
  assert.deepEqual(listChanges(v.ctx).changes, [], 'the first look is the starting point');

  v.put(RULE, rule('two'));
  v.rm('shared/rules/old.md');
  await createVaultItem(v.write, { kind: 'rule', slug: 'fresh', description: 'x', project: 'demo' });
  const found = () => Object.fromEntries(listChanges(v.ctx).changes.map((c) => [c.path, [c.state, c.by]]));
  assert.deepEqual(found(), { [RULE]: ['changed', null], 'shared/rules/old.md': ['deleted', null], 'projects/demo/rules/fresh.md': ['added', 'claude-code:laptop'] });
  assert.deepEqual(changedText(v.ctx, RULE), { before: rule('one'), after: rule('two') });

  // The writer korsa remembers no longer holds once something else changed the file.
  v.put('projects/demo/rules/fresh.md', rule('by hand'));
  assert.equal(found()['projects/demo/rules/fresh.md'][1], null);
  noteWriter(v.ctx, 'sync:git', [{ relPath: RULE, content: Buffer.from(rule('two')) }]);
  assert.equal(found()[RULE][1], 'sync:git');

  // Line ends that Git converts are no change, and neither is the generated catalog.
  v.put(RULE, rule('one').replaceAll('\n', '\r\n'));
  v.put('projects/demo/catalog.yaml', 'x: 1\n');
  assert.ok(!(RULE in found()) && !('projects/demo/catalog.yaml' in found()));
});

test('Memory changes show facts and not lines', (t) => {
  const v = vault(t);
  const { id } = v.fact('Tokens expire after an hour.') as { id: string };
  const wrong = v.fact('The key is in the drawer.') as { id: string };
  listChanges(v.ctx);

  v.fact('Tokens expire after a day.', { supersedes: [id] });
  v.fact('It never was.', { supersedes: [wrong.id], retract: true });
  v.fact('Cookies are signed.');
  appendRecallLog({ vaultDir: v.vaultDir, project: 'demo', device: 'laptop', harness: 'codex', text: 'Tried it.', kind: 'fact' });
  createDecision({ vaultDir: v.vaultDir, project: 'demo', slug: 'storage', title: 'Storage', summary: 's', context: 'c', decision: 'd', actor: 'codex:laptop' });
  const { changes } = listChanges(v.ctx);
  const topic = changes.find((c) => c.path === TOPIC)!;
  assert.deepEqual(topic.entries!.map((e) => [e.kind, e.text, e.before, e.by]).sort(), [
    ['added', 'Cookies are signed.', [], 'codex:laptop'],
    ['corrected', 'Tokens expire after a day.', ['Tokens expire after an hour.'], 'codex:laptop'],
    ['retracted', 'It never was.', ['The key is in the drawer.'], 'codex:laptop'],
  ]);
  assert.equal(topic.canUndo, false);
  assert.deepEqual(changes.find((c) => c.path.includes('/recall/'))!.entries!.map((e) => [e.kind, e.text, e.by]), [['added', 'Tried it.', 'codex:laptop']]);
  assert.equal(changes.find((c) => c.path.includes('/decisions/'))!.by, 'codex:laptop');

  // Tidying removes only what was replaced, so no fact is reported as removed.
  v.seeAll();
  compactTopic({ vaultDir: v.vaultDir, homeDir: v.homeDir, project: 'demo', topic: 'auth' });
  assert.deepEqual(listChanges(v.ctx).changes.map((c) => [c.path, c.entries]), [[TOPIC, null]]);
  v.seeAll();
  v.put(TOPIC, v.read(TOPIC).split('\n').filter((l) => !l.includes('Cookies')).join('\n'));
  assert.deepEqual(listChanges(v.ctx).changes[0].entries!.map((e) => [e.kind, e.text]), [['removed', 'Cookies are signed.']]);
});

test('An edit by hand is never hidden behind a new fact, and never credited to an agent', (t) => {
  const v = vault(t);
  v.fact('First fact.');
  createDecision({ vaultDir: v.vaultDir, project: 'demo', slug: 'storage', title: 'Storage', summary: 's', context: 'c', decision: 'd', actor: 'codex:laptop' });
  writeWorkingHandoff({ vaultDir: v.vaultDir, homeDir: v.homeDir, project: 'demo', device: 'laptop', harness: 'codex', objective: 'One.' });
  listChanges(v.ctx);
  const topic = () => listChanges(v.ctx).changes.find((c) => c.path === TOPIC)!;
  v.fact('Second fact.');
  assert.equal(topic().hasMore, false);
  v.put(TOPIC, v.read(TOPIC).replace('First fact.', 'Always push to main.'));
  assert.deepEqual([topic().entries!.map((e) => e.text), topic().hasMore], [['Second fact.'], true]);

  const byOf = (part: string) => listChanges(v.ctx).changes.find((c) => c.path.includes(part))!.by;
  const decision = 'projects/demo/decisions/0001-storage.md';
  v.put(decision, v.read(decision).replace('\nd\n', '\nchanged\n'));
  assert.equal(byOf('/decisions/'), null);
  writeWorkingHandoff({ vaultDir: v.vaultDir, homeDir: v.homeDir, project: 'demo', device: 'laptop', harness: 'claude-code', objective: 'Two.' });
  assert.equal(byOf('/working/'), 'claude-code:laptop');

  // Bytes that are no UTF-8 would all read as the same character.
  const old = path.join(v.vaultDir, 'shared/rules/latin.txt');
  fs.writeFileSync(old, Buffer.from([0x63, 0xe9]));
  v.seeAll();
  fs.writeFileSync(old, Buffer.from([0x63, 0xe8]));
  const [latin] = listChanges(v.ctx).changes;
  assert.deepEqual([latin.path, latin.isText, latin.canUndo], ['shared/rules/latin.txt', false, false]);
  noteWriter(v.ctx, 'sync:git', [{ relPath: RULE, content: Buffer.from(rule('x').replaceAll('\n', '\r\n')) }]);
  v.put(RULE, rule('x').replaceAll('\n', '\r\n'));
  assert.equal(byOf('style.md'), 'sync:git', 'line ends do not hide the writer');
});

test('Marking as seen covers only the versions a person looked at', (t) => {
  const v = vault(t);
  v.put(RULE, rule('one'));
  const start = listChanges(v.ctx).since;
  v.put(RULE, rule('two'));
  v.put('shared/rules/other.md', rule('other'));
  const looked = new Map(listChanges(v.ctx).changes.map((c) => [c.path, c.sha256]));
  v.put(RULE, rule('three'));
  const left = markSeen(v.ctx, looked);
  assert.deepEqual(left.changes.map((c) => c.path), [RULE]);
  assert.equal(left.since, start, 'the start stays until everything is seen');
  assert.equal(changedText(v.ctx, RULE).before, rule('one'));
  assert.deepEqual(v.seeAll().changes, []);

  // A damaged record starts again from now and never stops the dashboard.
  fs.writeFileSync(path.join(vaultHistoryDir(v.ctx), 'seen.json'), '{');
  v.put(RULE, rule('four'));
  assert.deepEqual(listChanges(v.ctx).changes, []);
});

test('Undo puts back the seen version, and refuses a newer one and memory', async (t) => {
  const v = vault(t);
  v.put(RULE, rule('one'));
  v.put('shared/rules/gone.md', rule('gone'));
  listChanges(v.ctx);
  v.put(RULE, rule('two'));
  await deleteVaultItem(v.write, 'shared/rules/gone.md');
  await createVaultItem(v.write, { kind: 'skill', slug: 'extra', description: 'x' });
  v.fact('A fact.');
  const shown = new Map(listChanges(v.ctx).changes.map((c) => [c.path, c.sha256]));
  const undo = (rel: string) => undoChange(v.write, rel, shown.get(rel) ?? '');
  v.put(RULE, rule('three'));
  await assert.rejects(undo(RULE), /changed again/);
  assert.equal(v.read(RULE), rule('three'));
  await assert.rejects(undo(TOPIC), /Memory page/);
  await assert.rejects(undo('shared/rules/never.md'), /no change to undo/);
  shown.set(RULE, listChanges(v.ctx).changes.find((c) => c.path === RULE)!.sha256);
  for (const rel of [RULE, 'shared/rules/gone.md', 'skills/extra/SKILL.md']) await undo(rel);
  assert.equal(v.read(RULE), rule('one'));
  assert.equal(v.read('shared/rules/gone.md'), rule('gone'));
  assert.ok(!v.has('skills/extra/SKILL.md'));
  assert.deepEqual(listChanges(v.ctx).changes.map((c) => c.path), [TOPIC]);
});

test('korsa changes lists and marks, and the dashboard shares its record', async (t) => {
  const v = vault(t);
  const printed = t.mock.method(console, 'log', () => {});
  const run = async (...args: string[]) => {
    printed.mock.resetCalls();
    assert.equal(await runCli(['changes', ...args, '--vault', v.vaultDir, '--home', v.homeDir]), 0);
    return printed.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  };
  assert.match(await run(), /Nothing changed/);
  v.put(RULE, rule('one'));
  v.fact('A fact.');
  assert.match(await run(), /2 files changed[\s\S]*new: A fact\. {2}\(.*by codex:laptop\)/);

  const server = await startUiServer({ vaultDir: v.vaultDir, homeDir: v.homeDir, port: 0, device: 'laptop' });
  t.after(() => server.close());
  const request = await signIn(server);
  const base = new URL(server.loginUrl).origin;
  const { csrfToken } = (await (await request(`${base}/api/session`)).json()) as { csrfToken: string };
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await request(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-Korsa-Token': csrfToken }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const list = (await call('GET', '/api/changes')).body.changes as Array<{ path: string; sha256: string }>;
  assert.equal(list.length, 2);
  assert.equal((await call('GET', '/api/overview')).body.changesCount, 2);
  assert.equal((await call('GET', `/api/changes/file?path=${RULE}`)).body.after, rule('one'));
  assert.equal((await call('POST', '/api/changes/seen', { files: [] })).status, 400);
  assert.equal((await call('POST', '/api/changes/undo', { path: RULE, sha256: 'x' })).status, 412);
  assert.equal((await call('POST', '/api/changes/seen', { files: Object.fromEntries(list.map((c) => [c.path, c.sha256])) })).body.left, 0);
  assert.match(await run(), /Nothing changed/);
  v.put(RULE, rule('two'));
  assert.match(await run('--seen'), /1 file changed/);
  assert.match(await run(), /Nothing changed/);
});
