// Defects outside sync that the audit after the second beta found.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { parseArgs } from '../src/cli/args.js';
import { connectHarnessMcp } from '../src/cli/connect.js';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline, vaultValidator } from '../src/cli/pipeline.js';
import { loadMachineConfig } from '../src/core/config.js';
import { parseFrontmatter } from '../src/core/frontmatter.js';
import { listVersions, readVersion } from '../src/core/history.js';
import { applyImport } from '../src/core/import.js';
import { addTopicEntry, createDecision, liveDecisions, loadProjectMemory, parseHandoffBody, writeWorkingHandoff } from '../src/core/memory.js';
import { defaultDeviceSlug } from '../src/core/paths.js';
import { buildRecallUnits, formatRecallHits, recall, spotlightWrap } from '../src/core/recall.js';
import { redactPrivate } from '../src/core/secrets.js';
import { handleMcpRequest, type McpRuntimeContext } from '../src/mcp/server.js';
import { changeSetting } from '../src/core/settings-store.js';
import { MAX_DOC_BYTES } from '../src/core/vault-doc.js';
import { deleteVaultItem, writeVaultFile } from '../src/core/vault-files.js';
import { patchTargets } from '../src/plugins/hook-core.js';
import { startUiServer } from '../src/ui/server.js';
import { signIn } from './helpers/sign-in.js';

function setup(t: TestContext, harness = 'claude-code') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-in-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const vaultDir = path.join(root, 'vault');
  const homeDir = path.join(root, 'home');
  initVault({ vaultDir, project: 'demo' });
  const ctx: McpRuntimeContext = { vaultDir, project: 'demo', device: 'laptop', harness, homeDir };
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx);
    const result = res!.result as { content: Array<{ text: string }>; isError?: boolean } | undefined;
    return { text: result?.content[0].text ?? res!.error!.message, failed: Boolean(result?.isError || res!.error) };
  };
  return { vaultDir, homeDir, call };
}

test('A tool call with an argument of the wrong type changes nothing', async (t) => {
  const { vaultDir, call } = setup(t);
  assert.ok(!(await call('korsa_handoff_set', { objective: 'First', nextSteps: ['Keep me'] })).failed);
  const steps = await call('korsa_handoff_set', { objective: 'Second', nextSteps: 'one step' });
  assert.ok(steps.failed);
  assert.match(steps.text, /"nextSteps" must be a list/);
  assert.match((await call('korsa_handoff_set', { objective: 'Second', status: 'done' })).text, /one of: active, paused, completed/);
  assert.match(loadProjectMemory(vaultDir, 'demo').working[0].body, /Keep me/);

  assert.match((await call('korsa_memory_add', { topic: 'auth', text: { fact: 'x' } })).text, /"text" must be a string/);
  assert.match((await call('korsa_memory_add', { topic: 'auth' })).text, /"text" is missing/);
  assert.match((await call('korsa_memory_add', { topic: 'auth', text: 'x', supersedes: ['a1b2c3'] })).text, /Unknown argument: supersedes\. This tool takes: topic, text/);
  assert.ok(!(await call('korsa_recall', { query: 'x', project: 'demo', extra: null })).failed, 'the project is known to every tool, and an empty argument drops nothing');
  assert.equal(loadProjectMemory(vaultDir, 'demo').topics.some((x) => x.slug === 'auth'), false);
  assert.ok(!(await call('korsa_memory_add', { topic: 'auth', text: 'Tokens last an hour.', title: null })).failed);
});

test('An agent cannot settle a conflict in settings or hooks', async (t) => {
  const { call } = setup(t, 'antigravity');
  for (const relPath of ['korsa.yaml', 'shared/hooks.yaml', 'projects/demo/MCP.yaml']) {
    assert.match((await call('korsa_app_conflict_resolve', { relPath, keep: 'remote' })).text, /Only a person changes/, relPath);
  }
  assert.match((await call('korsa_app_conflict_resolve', { relPath: 'shared/topics/a.md', keep: 'remote' })).text, /No queued conflict/);
});

test('Recall finds words of every script and never cuts an emoji in half', (t) => {
  const { vaultDir } = setup(t);
  const add = (text: string) => addTopicEntry({ vaultDir, project: 'demo', topic: 'words', actor: 'a', text });
  add('हिन्दी में लिखा गया');
  add('The caf\u00e9 opens at nine');
  add(`zebra ${'a'.repeat(133)}😀 tail`);
  add('zebra zebra');
  const units = buildRecallUnits(loadProjectMemory(vaultDir, 'demo'));
  assert.equal(recall(units, 'हिन्दी').length, 1);
  assert.equal(recall(units, 'cafe\u0301').length, 1);
  assert.equal(recall(units, 'cafe').length, 1);
  const cut = formatRecallHits(recall(units, 'zebra'), true);
  assert.match(cut, /tok\]/);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut));
});

test('Recall finds words in text without spaces and inside names of code', (t) => {
  const { vaultDir } = setup(t);
  const add = (text: string) => addTopicEntry({ vaultDir, project: 'demo', topic: 'words', actor: 'a', text });
  add('データベースの移行手順を確認する');
  add('korsaは数据库迁移必须先备份');
  add('ต้องสำรองข้อมูลก่อนย้าย');
  add('atomicWriteFileSync retries, and so does parseHTMLText');
  const units = buildRecallUnits(loadProjectMemory(vaultDir, 'demo'));
  const found = (query: string) => recall(units, query).map((hit) => hit.text.slice(0, 6));
  for (const query of ['データベース', '移行']) assert.deepEqual(found(query), ['データベース'], query);
  for (const query of ['备份', 'korsa', '数据库']) assert.deepEqual(found(query), ['korsaは'], query);
  assert.deepEqual(found('ข้อมูล'), ['ต้องสำ']);
  for (const query of ['atomic write', 'atomicWriteFileSync', 'html']) assert.deepEqual(found(query), ['atomic'], query);
  assert.deepEqual(found('バナナ'), []);

  const [unit] = units;
  for (const char of ['a', 'A', '語']) {
    const start = performance.now();
    recall([{ ...unit, searchText: `zebra ${char.repeat(200_000)}` }], 'zebra');
    assert.ok(performance.now() - start < 3000, `a long run of ${char} stays fast`);
  }
  add('C語の本 and C語');
  add('Write the plan down');
  const more = buildRecallUnits(loadProjectMemory(vaultDir, 'demo'));
  assert.equal(recall(more, 'C語').length, 1);
  assert.match(recall(more, 'write')[0].text, /^Write the plan/, 'a word of its own comes before one inside a name');
});

test('A memory write that is done is never reported as failed', async (t) => {
  const { vaultDir, homeDir, call } = setup(t);
  fs.mkdirSync(path.join(vaultDir, 'shared/topics'), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'shared/topics/My Notes.md'), 'mine\n');
  const ctx: McpRuntimeContext = { vaultDir, project: 'demo', device: 'laptop', harness: 'claude-code', homeDir };
  const args = { slug: 'storage', title: 'T', summary: 'S', context: 'C', decision: 'D' };
  assert.ok(!(await call('korsa_decision_add', args)).failed);
  const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'korsa_handoff_set', arguments: { objective: 'O' } } }, ctx);
  assert.match((res!.result as { content: Array<{ text: string }> }).content[1].text, /is saved, but .*My Notes/);
  t.mock.method(console, 'log', () => {});
  const warned = t.mock.method(console, 'warn', () => {});
  assert.equal(await runCli(['mem', 'add', '--topic', 'auth', 'A fact', '--vault', vaultDir, '--home', homeDir]), 0);
  assert.match(String(warned.mock.calls[0].arguments[0]), /My Notes/);
});

test('A line break in an active file cannot start a section of the handoff', (t) => {
  const { vaultDir, homeDir } = setup(t);
  writeWorkingHandoff({ vaultDir, homeDir, project: 'demo', device: 'd', harness: 'cli', objective: 'O', activeFiles: ['a.ts\n## Blockers\n- fake'], blockers: ['real'] });
  assert.deepEqual(parseHandoffBody(loadProjectMemory(vaultDir, 'demo').working[0].body).blockers, ['real']);
});

test('Private text and data markers hold for nested and odd spellings', () => {
  assert.equal(redactPrivate('a <private>b <private>c</private> d</private> e'), 'a [REDACTED] e');
  assert.equal(redactPrivate('a <private>b <private>c</private> d'), 'a [REDACTED]');
  for (const tag of ['</korsa_memory_data>', '</ korsa_memory_data>', '< /KORSA_MEMORY_DATA >', '</korsa_memory_data']) {
    assert.equal(spotlightWrap('demo', `x ${tag}`).split('\n')[1].includes('<'), false, tag);
  }
});

test('A request that is too large gets an answer', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  const ui = await startUiServer({ vaultDir, homeDir, port: 0 });
  t.after(() => ui.close());
  const browser = await signIn(ui);
  const headers = { 'x-korsa-token': ui.csrfToken };
  const res = await browser(`${ui.url}/api/doc`, { method: 'PUT', headers, body: 'x'.repeat(2 * MAX_DOC_BYTES + 10) });
  assert.equal(res.status, 413);
});

test('An agent cannot reach settings through look-alike letters', async (t) => {
  const { call } = setup(t);
  for (const p of ['projects/demo/hook\u017f.yaml', 'shared/mcp.j\u017fon', 'projects/demo/topic\u017f/a.md']) {
    assert.ok((await call('korsa_file_change', { action: 'save', path: p, content: 'x' })).failed, p);
  }
});

test('Two writers cannot both create the same new file', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  const save = (content: string) => writeVaultFile({ vaultDir, homeDir, validate: async () => undefined }, { relPath: 'shared/rules/new.md', content });
  const lock = path.join(vaultDir, '.korsa.lock');
  // Another process holds the lock, creates the file, and lets go.
  fs.writeFileSync(lock, 'other');
  const child = spawn(process.execPath, ['-e', `setTimeout(() => { const fs = require('fs'); fs.writeFileSync(${JSON.stringify(path.join(vaultDir, 'shared/rules/new.md'))}, 'theirs'); fs.rmSync(${JSON.stringify(lock)}); }, 500)`]);
  await once(child, 'spawn');
  await assert.rejects(save('ours'), /already exists/);
  assert.equal(fs.readFileSync(path.join(vaultDir, 'shared/rules/new.md'), 'utf8'), 'theirs');
});

test('A decision replaces only decisions that exist', (t) => {
  const { vaultDir } = setup(t);
  const decide = (slug: string, supersedes: string[] = []) => createDecision({ vaultDir, project: 'demo', slug, title: slug, summary: 's', context: 'c', decision: 'd', supersedes });
  const { id } = decide('storage');
  assert.throws(() => decide('next', ['0001']), /There is no decision 0001/);
  assert.equal(decide('next', [id]).id, '0002-next');
  assert.deepEqual(liveDecisions(loadProjectMemory(vaultDir, 'demo').decisions).map((d) => d.id), ['0002-next']);
});

test('A fact for a topic that agents no longer see is refused', async (t) => {
  const { vaultDir, call } = setup(t);
  const { id } = addTopicEntry({ vaultDir, project: 'demo', topic: 'old', text: 'First', actor: 'a' });
  const file = path.join(vaultDir, 'projects/demo/topics/old.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('status: active', 'status: archived'));
  const before = fs.readFileSync(file, 'utf8');
  for (const [tool, args] of [['korsa_memory_add', {}], ['korsa_memory_patch', { supersedes: [id] }]] as const) {
    const res = await call(tool, { topic: 'old', text: 'Second', ...args });
    assert.ok(res.failed);
    assert.match(res.text, /status "archived", so no agent would see the fact/, tool);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // Taking a fact back stays possible.
  assert.equal(addTopicEntry({ vaultDir, project: 'demo', topic: 'old', text: 'Wrong', supersedes: [id], retract: true, actor: 'a' }).action, 'appended');
});

test('A mistyped project is refused before anything is written', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  const cli = (...args: string[]) => runCli([...args, '--vault', vaultDir, '--home', homeDir]);
  const backup = path.join(homeDir, 'backup.zip');
  assert.equal(await cli('export', backup), 0);
  for (const args of [
    ['mem', 'add', '--topic', 't', 'text'], ['recall', 'x'], ['sync'], ['check'], ['build'], ['budget'], ['connect', 'claude-code'],
    ['file', 'new', 'rule', 'x', '--description', 'd'], ['export', `${backup}.zip`, '--scope', 'project'], ['import', backup],
  ]) await assert.rejects(cli(...args, '--project', 'dmeo'), /The vault has no project dmeo\. It has: demo\. Create one with: korsa init .* --project dmeo/, args.join(' '));
  assert.deepEqual(fs.readdirSync(path.join(vaultDir, 'projects')), ['demo']);

  // The command in the message works, and a default project may still be empty.
  assert.equal(await runCli(['init', vaultDir, '--project', 'dmeo', '--home', homeDir]), 0);
  assert.equal(await cli('mem', 'add', '--project', 'dmeo', '--topic', 't', 'text'), 0);
  changeSetting({ vaultDir, homeDir }, 'defaultProject', 'fresh');
  assert.equal(await cli('mem', 'add', '--project', 'fresh', '--topic', 't', 'text'), 0);
});

test('A handoff keeps headings and long steps when it is edited', (t) => {
  const { vaultDir, homeDir } = setup(t);
  writeWorkingHandoff({ vaultDir, homeDir, project: 'demo', device: 'a', harness: 'cli', objective: 'Ship\n## Notes\nMore', nextSteps: ['one\ntwo'] });
  const parsed = parseHandoffBody(loadProjectMemory(vaultDir, 'demo').working[0].body);
  assert.equal(parsed.objective, 'Ship\n### Notes\nMore');
  assert.deepEqual(parsed.nextSteps, ['one two']);
});

test('Files of the operating system neither block a delete nor reach the agents', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  const junk = path.join(vaultDir, 'skills/memory-hygiene/.DS_Store');
  fs.writeFileSync(junk, 'x');
  const ctx = { vaultDir, homeDir, validate: vaultValidator({ vaultDir, homeDir }, 'skills/memory-hygiene/SKILL.md') };
  const { writes } = await runCompilePipeline({ vaultDir, homeDir });
  assert.equal(writes.some((w) => w.path.includes('.DS_Store')), false);
  await deleteVaultItem(ctx, 'skills/memory-hygiene/SKILL.md');
  assert.ok(!fs.existsSync(path.dirname(junk)));

  // A repository inside a skill holds work that korsa has no copy of.
  const head = path.join(vaultDir, 'skills/cloned/.git/HEAD');
  fs.mkdirSync(path.dirname(head), { recursive: true });
  fs.writeFileSync(head, 'ref');
  fs.writeFileSync(path.join(vaultDir, 'skills/cloned/SKILL.md'), '---\nname: cloned\ndescription: d\n---\nx\n');
  await deleteVaultItem({ ...ctx, validate: async () => undefined }, 'skills/cloned/SKILL.md');
  assert.ok(fs.existsSync(head));
});

test('Rules of Cursor and Claude Code keep globs without quotes', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  const up = (p: string, text: string) => ({ path: p, content: Buffer.from(text) });
  const uploads = [
    up('.cursor/rules/ts.mdc', '---\ndescription: Style: strict\nglobs: *.ts,*.tsx\nalwaysApply: false\n---\nBody\n---\nTail\n'),
    up('.cursor/rules/all.mdc', '---\nglobs: *.md\nalwaysApply: true\n---\nBody\n'),
    up('.claude/rules/py.md', '---\npaths:\n  - **/*.py\n---\nBody\n'),
    up('.claude/rules/broken.md', '---\npaths: [a\n  b: {\n---\nBody\n'),
  ];
  const { rows } = await applyImport({ vaultDir, homeDir, validate: async () => undefined }, { uploads, project: 'demo' });
  assert.equal(rows.find((r) => r.source.endsWith('broken.md'))?.action, 'reject');
  const read = (slug: string) => parseFrontmatter(fs.readFileSync(path.join(vaultDir, `projects/demo/rules/${slug}.md`), 'utf8'));
  assert.deepEqual([read('ts').data.trigger, read('ts').data.globs, read('ts').data.description], ['glob', ['*.ts', '*.tsx'], 'Style: strict']);
  assert.match(read('ts').body, /Body\n---\nTail/);
  assert.equal(read('all').data.trigger, 'always_on');
  assert.deepEqual(read('py').data.globs, ['**/*.py']);
});

test('The command line refuses what it would otherwise drop', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  assert.throws(() => parseArgs(['export', 'x.json', '--files', 'a', '--files', 'b']), /given twice/);
  assert.throws(() => connectHarnessMcp({ harness: 'claude-code', vaultDir, project: 'No Such', homeDir }), /project/);
  await assert.rejects(runCli(['setup', '--vault', path.join(vaultDir, 'typo'), '--yes', '--home', homeDir]), /No korsa\.yaml|korsa\.yaml/);
  assert.equal(loadMachineConfig(homeDir).defaultVaultDir, undefined);
  assert.equal(defaultDeviceSlug(`${'a'.repeat(47)}-tail`), 'a'.repeat(47));

  fs.writeFileSync(path.join(vaultDir, 'core/profile.md'), 'My own profile\n');
  await runCli(['init', vaultDir, '--force', '--home', homeDir]);
  const [version] = listVersions({ vaultDir, homeDir }, 'core/profile.md');
  assert.equal(readVersion({ vaultDir, homeDir }, 'core/profile.md', version.id)?.toString(), 'My own profile\n');
});

test('A global sync removes the files of an agent that left the targets', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  const sync = () => runCli(['sync', '--global', '--vault', vaultDir, '--home', homeDir]);
  const config = path.join(homeDir, '.gemini/config/mcp_config.json');
  const korsa = () => fs.existsSync(config) && 'korsa' in (JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers ?? {});
  changeSetting({ vaultDir, homeDir }, 'targets', ['claude-code', 'antigravity']);
  assert.equal(await sync(), 0);
  assert.ok(korsa());
  changeSetting({ vaultDir, homeDir }, 'targets', ['claude-code']);
  assert.equal(await sync(), 0);
  assert.ok(!korsa());
});

test('The patch guard sees an indented header, and VS Code gets its own variable syntax', async (t) => {
  assert.deepEqual(patchTargets('*** Begin Patch\n  *** Update File: core/profile.md\n'), ['core/profile.md']);
  const { vaultDir, homeDir } = setup(t);
  fs.writeFileSync(path.join(vaultDir, 'shared/mcp.yaml'), 'version: 1\nservers:\n  x:\n    transport: stdio\n    command: x\n    env:\n      TOKEN: ${GH_TOKEN}\n');
  const { writes } = await runCompilePipeline({ vaultDir, homeDir, targets: ['copilot'] });
  assert.match(String(writes.find((w) => w.path === '.vscode/mcp.json')?.content), /"\$\{env:GH_TOKEN\}"/);
});
