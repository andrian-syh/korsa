import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { addTopicEntry, loadProjectMemory } from '../src/core/memory.js';
import { resolvePlaneBPaths } from '../src/core/paths.js';
import { changeSetting } from '../src/core/settings-store.js';
import { getVisibleMcpTools, handleMcpRequest, type McpRuntimeContext } from '../src/mcp/server.js';

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-pc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const [vaultDir, homeDir] = [path.join(root, 'vault'), path.join(root, 'home')];
  for (const project of ['home', 'work', 'money']) {
    initVault({ vaultDir, project });
    addTopicEntry({ vaultDir, project, topic: 'notes', actor: 'a', text: `The ${project} zebra.` });
  }
  const ctx: McpRuntimeContext = { vaultDir, homeDir, project: 'home', device: 'd', harness: 'antigravity' };
  const request = (method: string, params: Record<string, unknown>) => handleMcpRequest({ jsonrpc: '2.0', id: 1, method, params }, ctx);
  const call = async (name: string, args: Record<string, unknown>, extra = {}) => {
    const res = await request('tools/call', { name, arguments: args, ...extra });
    const result = res!.result as { content: Array<{ text: string }>; isError?: boolean } | undefined;
    return { text: result?.content[0].text ?? res!.error!.message, failed: Boolean(result?.isError || res!.error) };
  };
  const open = (projects: string) => changeSetting({ vaultDir, homeDir }, 'agentProjects', projects);
  const choices = (tool: string) => getVisibleMcpTools(ctx).find((x) => x.name === tool)!.inputSchema.properties.project?.enum;
  const facts = (project: string) => loadProjectMemory(vaultDir, project).topics.flatMap((x) => x.entries.map((e) => e.text));
  return { vaultDir, homeDir, request, call, open, choices, facts };
}

test('An agent chooses among the projects a person opened, and the default stays', async (t) => {
  const { call, open, choices, facts } = setup(t);
  assert.equal(choices('korsa_recall'), undefined);
  open('work, gone');
  assert.deepEqual(choices('korsa_recall'), ['home', 'work']);
  assert.equal(choices('korsa_file_read'), undefined);
  // The list stands once. The other tools take the same names, and the server checks them.
  assert.equal(choices('korsa_memory_add'), undefined);

  assert.match((await call('korsa_recall', { query: 'zebra' })).text, /home zebra/);
  const work = (await call('korsa_recall', { query: 'zebra', project: 'work' })).text;
  assert.match(work, /project="work"[^]*work zebra/);
  assert.doesNotMatch(work, /home zebra/);
  assert.ok(!(await call('korsa_memory_add', { topic: 'notes', text: 'New for work.', project: 'work' })).failed);
  assert.ok(facts('work').includes('New for work.'));
  assert.ok(!facts('home').includes('New for work.'));
});

test('Every way to a closed project is refused', async (t) => {
  const { vaultDir, homeDir, request, call, open, facts } = setup(t);
  const refused = async (what: Promise<{ text: string; failed: boolean }>) => {
    const { text, failed } = await what;
    assert.ok(failed, text);
    assert.match(text, /not open to agents|must be one of/);
    assert.doesNotMatch(text, /money zebra/);
  };
  const file = 'projects/money/topics/notes.md';
  const closed = async () => {
    await refused(call('korsa_recall', { query: 'zebra', project: 'money' }));
    await refused(call('korsa_memory_add', { topic: 'notes', text: 'x', project: 'money' }));
    await refused(call('korsa_recall', { query: 'zebra' }, { _meta: { project: 'money' } }));
    await refused(call('korsa_inspector', { project: 'money' }));
    for (const p of [file, 'projects/Money/topics/notes.md', 'projects/money']) await refused(call('korsa_file_read', { path: p }));
    await refused(call('korsa_file_change', { action: 'save', path: 'projects/money/rules/x.md', content: 'x' }));
    await refused(call('korsa_app_doc_read', { path: file }));
    await refused(call('korsa_app_doc_save', { path: 'projects/money/rules/x.md', content: 'x' }));
    await refused(call('korsa_app_conflict_resolve', { relPath: file, keep: 'remote' }));
    assert.match((await request('resources/read', { uri: 'korsa://projects/money/catalog' }))!.error!.message, /not open/);
    assert.doesNotMatch((await call('korsa_file_read', {})).text, /projects\/money/);
  };
  await closed();
  open('work');
  await closed();
  // Settings that cannot be read, or that name a folder outside, open nothing.
  for (const broken of ['agentProjects: "../money,."\n', 'agentProjects: [money\n']) {
    fs.writeFileSync(resolvePlaneBPaths({ homeDir }).configFile, broken);
    await closed();
  }
  assert.deepEqual(facts('money'), ['The money zebra.']);
  assert.ok(!fs.existsSync(path.join(vaultDir, 'projects/money/rules/x.md')));
});

test('korsa connect saves the list, and connecting again keeps it', async (t) => {
  const { vaultDir, homeDir, choices } = setup(t);
  const connect = (...args: string[]) => runCli(['connect', 'claude-code', '--vault', vaultDir, '--home', homeDir, '--project', 'home', ...args]);
  await assert.rejects(connect('--projects', 'work,typo'), /no project typo/);
  assert.equal(await connect('--projects', 'work'), 0);
  assert.equal(await connect(), 0);
  assert.deepEqual(choices('korsa_recall'), ['home', 'work']);
});

test('Each project of a new vault starts its own memory server', async (t) => {
  const { vaultDir, homeDir } = setup(t);
  assert.ok(!fs.existsSync(path.join(vaultDir, 'shared/mcp.yaml')));
  for (const project of ['home', 'work']) {
    const { ir } = await runCompilePipeline({ vaultDir, homeDir, project });
    assert.deepEqual(ir.mcpServers.korsa.args, ['mcp', '--project', project]);
  }
});

test('Aliases reach a new topic and one that exists, once, and keep its facts', async (t) => {
  const { vaultDir, call } = setup(t);
  const topic = () => loadProjectMemory(vaultDir, 'home').topics.find((x) => x.slug === 'notes')!;
  const before = topic().entries.length;
  const add = (text: string, aliases: string[]) => call('korsa_memory_add', { topic: 'notes', text, aliases });
  assert.ok(!(await add('A second fact.', ['jadwal', ' Jadwal ', '<private>x</private>'])).failed);
  assert.ok(!(await add('A second fact.', ['rutinitas', 'JADWAL'])).failed);
  assert.deepEqual(topic().aliases, ['jadwal', '[REDACTED]', 'rutinitas']);
  assert.equal(topic().entries.length, before + 1);
  assert.match((await call('korsa_recall', { query: 'rutinitas' })).text, /home zebra/);
  await call('korsa_memory_add', { topic: 'new', text: 'Fresh.', aliases: ['baru'] });
  assert.match((await call('korsa_recall', { query: 'baru' })).text, /Fresh/);
});
