import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initVault } from '../src/cli/init.js';
import { listVersions } from '../src/core/history.js';
import { lintVault } from '../src/core/lint.js';
import { loadCanonicalIR } from '../src/core/loader.js';
import { addTopicEntry, compactTopic, createDecision, liveEntries, loadProjectMemory, mergeMemoryFile, refreshProjectCatalog } from '../src/core/memory.js';
import { buildRecallUnits, recall, stem, unitsByRef } from '../src/core/recall.js';
import { handleMcpRequest, MCP_TOOLS, type McpRuntimeContext } from '../src/mcp/server.js';
import { evaluateClaudeHook } from '../src/plugins/claude-code.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const RULE = 'projects/demo/rules/code-quality.md';

function setup(t: TestContext, client: Partial<McpRuntimeContext> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-aw-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const vaultDir = path.join(root, 'vault');
  const homeDir = path.join(root, 'home');
  initVault({ vaultDir, project: 'demo' });
  const ctx: McpRuntimeContext = { vaultDir, project: 'demo', device: 'laptop', harness: 'claude-code', homeDir, ...client };
  const call = async (name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...extra } }, ctx);
    const result = res!.result as { content: Array<{ text: string }>; isError?: boolean } | undefined;
    return { text: result?.content[0].text ?? res!.error!.message, failed: Boolean(result?.isError || res!.error) };
  };
  const read = async (p: string) => {
    const { text } = await call('korsa_file_read', { path: p });
    return { text, sha: /^sha256: (\w{64})$/m.exec(text)?.[1] };
  };
  const file = (rel: string) => path.join(vaultDir, rel);
  const topic = { vaultDir, project: 'demo', topic: 'auth', actor: 'test' };
  return { root, vaultDir, homeDir, ctx, call, read, file, topic };
}

test('An agent changes a rule only from the version it read, and the earlier one stays', async (t) => {
  const { call, read, file, vaultDir, homeDir } = setup(t);
  const { text, sha } = await read(RULE);
  assert.match(text, /<korsa_memory_data [^>]*>[^]*# Source Code Rules/);
  const next = `${fs.readFileSync(file(RULE), 'utf8')}- Keep functions short.\n`;

  assert.match((await call('korsa_file_change', { action: 'save', path: RULE, content: next })).text, /already exists\. Read it first/);
  fs.appendFileSync(file(RULE), '- A person was faster.\n');
  const stale = await call('korsa_file_change', { action: 'save', path: RULE, content: next, baseSha256: sha });
  assert.ok(stale.failed);
  assert.match(stale.text, /changed on disk/);
  assert.match(fs.readFileSync(file(RULE), 'utf8'), /A person was faster/);

  const fresh = await read(RULE);
  assert.ok(!(await call('korsa_file_change', { action: 'save', path: RULE, content: next, baseSha256: fresh.sha })).failed);
  assert.equal(fs.readFileSync(file(RULE), 'utf8'), next);
  assert.equal(listVersions({ vaultDir, homeDir }, RULE).length, 1);

  assert.match((await call('korsa_file_change', { action: 'delete', path: RULE })).text, /Read it first/);
  assert.ok(!(await call('korsa_file_change', { action: 'delete', path: RULE, baseSha256: (await read(RULE)).sha })).failed);
  assert.ok(!fs.existsSync(file(RULE)));
  assert.equal(listVersions({ vaultDir, homeDir }, RULE).length, 2);
});

test('An agent creates a file, and a broken, empty, or secret one is refused', async (t) => {
  const { call, file } = setup(t);
  const save = (p: string, content: string) => call('korsa_file_change', { action: 'save', path: p, content });
  assert.ok(!(await save('shared/rules/style.md', '---\nid: style\ndescription: Style\ntrigger: model_decision\n---\nBe plain.\n')).failed);
  assert.ok((await save('shared/rules/bad.md', '---\nid: [\n---\n')).failed);
  assert.match((await save('shared/rules/none.md', ' \n')).text, /would be empty/);
  assert.match((await save('shared/rules/key.md', ['sk-proj-', '1234567890abcdefghijklmnop'].join(''))).text, /Blocked literal secret/);
  assert.ok((await save('../outside.md', 'x')).failed);
  for (const name of ['bad', 'none', 'key']) assert.ok(!fs.existsSync(file(`shared/rules/${name}.md`)), name);
});

test('An agent cannot rewrite memory, settings, or files that start programs, in any spelling', async (t) => {
  const { call, vaultDir, topic, read } = setup(t);
  addTopicEntry({ ...topic, text: 'Tokens expire.' });
  refreshProjectCatalog(vaultDir, 'demo');
  const paths = [
    'korsa.yaml', 'shared/mcp.yaml', 'shared/hooks.yaml', 'projects/demo/hooks.yaml', 'projects/demo/topics/auth.md', 'projects/demo/topics/new.md',
    'projects/demo/working/laptop.md', 'projects/demo/catalog.yaml', 'shared/HOOKS.yaml', './korsa.yaml', 'core/../shared/hooks.yaml',
  ];
  for (const p of paths) {
    for (const action of ['save', 'delete']) {
      const baseSha256 = (await read(p)).sha;
      assert.ok((await call('korsa_file_change', { action, path: p, content: 'x: 1\n', baseSha256 })).failed, `${action} ${p}`);
    }
  }
  assert.ok(!fs.existsSync(path.join(vaultDir, 'shared/hooks.yaml')));
});

test('Reading lists folders, and never shows a secret', async (t) => {
  const { call, file } = setup(t);
  const all = (await call('korsa_file_read', {})).text;
  assert.match(all, /^korsa\.yaml \(\d+ B\)$/m);
  assert.equal((await call('korsa_file_read', { path: 'skills/' })).text.split('\n').length, 1);
  assert.ok((await call('korsa_file_read', { path: 'shared/rules/none.md' })).failed);
  fs.writeFileSync(file('core/profile.md'), ['ghp_', 'a'.repeat(36)].join(''));
  const leaked = await call('korsa_file_read', { path: 'core/profile.md' });
  assert.ok(leaked.failed);
  assert.doesNotMatch(leaked.text, /aaaa/);
});

test('A fact taken back disappears for good, also after compaction and a merge', (t) => {
  const { vaultDir, homeDir, topic, file } = setup(t);
  const rel = 'projects/demo/topics/auth.md';
  const a = addTopicEntry({ ...topic, text: 'Tokens expire after an hour.' });
  const b = addTopicEntry({ ...topic, text: 'Sessions live in Redis.' });
  const other = fs.readFileSync(file(rel));
  const take = (ids: string[], text = 'It was never true.') => addTopicEntry({ ...topic, text, supersedes: ids, retract: true });
  assert.throws(() => take([]), /Name the id/);
  assert.throws(() => take(['ffffff']), /has no fact ffffff/);
  take([a.id]);
  assert.throws(() => take([a.id], 'Again.'), /already replaced or took back/);
  assert.notEqual(take([b.id]).action, 'unchanged');

  const live = () => liveEntries(loadProjectMemory(vaultDir, 'demo').topics[0].entries).map((e) => e.text);
  const units = () => buildRecallUnits(loadProjectMemory(vaultDir, 'demo')).filter((u) => u.kind === 'topic');
  assert.deepEqual(live(), []);
  assert.deepEqual(units(), []);
  assert.deepEqual(compactTopic({ vaultDir, homeDir, project: 'demo', topic: 'auth' }), { relPath: rel, removed: 2, kept: 0 });
  assert.match(fs.readFileSync(file(rel), 'utf8'), new RegExp(`\\[retracts:${a.id}\\] It was never true\\.`));
  for (const [x, y] of [[fs.readFileSync(file(rel)), other], [other, fs.readFileSync(file(rel))]]) {
    fs.writeFileSync(file(rel), mergeMemoryFile(rel, x, y)!);
    assert.deepEqual(live(), []);
  }
});

test('A correction needs a fact that exists', (t) => {
  const { topic } = setup(t);
  assert.throws(() => addTopicEntry({ ...topic, text: 'New.', supersedes: ['abcdef'] }), /does not exist/);
  const a = addTopicEntry({ ...topic, text: 'Old.' });
  assert.throws(() => addTopicEntry({ ...topic, text: 'New.', supersedes: ['abcdef'] }), /has no fact abcdef/);
  assert.equal(addTopicEntry({ ...topic, text: 'New.', supersedes: [a.id] }).action, 'appended');
});

test('A replaced decision is no longer recalled', (t) => {
  const { vaultDir } = setup(t);
  const base = { vaultDir, project: 'demo', summary: 's', context: 'c', decision: 'd' };
  const old = createDecision({ ...base, slug: 'one', title: 'One' });
  createDecision({ ...base, slug: 'two', title: 'Two', supersedes: [old.id] });
  const refs = buildRecallUnits(loadProjectMemory(vaultDir, 'demo')).map((u) => u.ref);
  assert.deepEqual(refs, ['decision:0002-two']);
});

test('Project and shared decisions never share a number, and replacing one keeps the other', (t) => {
  const { vaultDir } = setup(t);
  const decide = (slug: string, more: { project?: string; scope?: 'shared'; supersedes?: string[] } = {}) =>
    createDecision({ vaultDir, project: 'demo', slug, title: slug, summary: 's', context: 'c', decision: 'd', ...more }).id;
  const live = () => buildRecallUnits(loadProjectMemory(vaultDir, 'demo')).map((u) => u.path);
  assert.equal(decide('storage'), '0001-storage');
  decide('other', { project: 'second' });
  assert.equal(decide('more', { project: 'second' }), '0002-more');
  assert.equal(decide('storage', { scope: 'shared' }), '0003-storage');
  assert.equal(decide('next'), '0004-next');

  // Two devices that were offline can still give one id twice.
  const shared = path.join(vaultDir, 'shared/decisions');
  fs.renameSync(path.join(shared, '0003-storage.md'), path.join(shared, '0001-storage.md'));
  fs.writeFileSync(path.join(shared, '0001-storage.md'), fs.readFileSync(path.join(shared, '0001-storage.md'), 'utf8').replace('id: 0003-storage', 'id: 0001-storage'));
  assert.equal(unitsByRef(buildRecallUnits(loadProjectMemory(vaultDir, 'demo')), ['decision:0001-storage']).length, 2);
  decide('replacement', { supersedes: ['0001-storage'] });
  assert.ok(live().includes('shared/decisions/0001-storage.md'));
  assert.ok(!live().includes('projects/demo/decisions/0001-storage.md'));
});

test('A search finds the singular, the plural, numbers, and words of the topic summary', (t) => {
  const { vaultDir } = setup(t);
  const base = { vaultDir, project: 'demo', actor: 'a' };
  const add = (topic: string, text: string, summary?: string) => addTopicEntry({ ...base, topic, text, summary });
  add('db', 'Database migrations run before each deploy.');
  add('db', 'Upgrade to version 2 is done.');
  add('db', 'The jump to version 3 is blocked.');
  add('auth', 'Tokens end after an hour.', 'Login session security');
  add('batch', 'The process fixes three entries.');
  const units = buildRecallUnits(loadProjectMemory(vaultDir, 'demo'));
  const first = (query: string, options = {}) => recall(units, query, options)[0]?.text.split(' ').slice(0, 2).join(' ');
  for (const [query, expected] of [
    ['migration', 'Database migrations'], ['deploys', 'Database migrations'], ['databases', 'Database migrations'], ['token', 'Tokens end'],
    ['version 2', 'Upgrade to'], ['version 3', 'The jump'], ['login session', 'Tokens end'], ['processes fix entry', 'The process'],
  ]) assert.equal(first(query), expected, query);
  add('exact', 'Ship the release notes with it, and check each of them twice.');
  add('exact', 'Releases note.');
  const again = buildRecallUnits(loadProjectMemory(vaultDir, 'demo'));
  assert.match(recall(again, 'release notes')[0].text, /^Ship/, 'the exact words come before other forms');
  // The summary that korsa fills in by itself matches nothing.
  assert.equal(first('reference'), undefined);
  // A word that is still being typed.
  for (const typed of ['entr', 'entri', 'entrie', 'entries']) assert.equal(first(typed, { prefix: true }), 'The process', typed);

  const same = [['cache', 'caches'], ['box', 'boxes'], ['key', 'keys'], ['policy', 'policies'], ['alias', 'aliases'], ['status', 'statuses'], ['class', 'classes'], ['schema', 'schemas']];
  for (const [one, many] of same) assert.equal(stem(one), stem(many), one);
  for (const [a, b] of [['plane', 'plan'], ['care', 'car'], ['note', 'not'], ['js', 'j'], ['css', 'cs']]) assert.notEqual(stem(a), stem(b), a);
});

test('A reference that finds nothing says what became of it', async (t) => {
  const { vaultDir, homeDir, call } = setup(t);
  const base = { vaultDir, project: 'demo', actor: 'a', topic: 'auth' };
  const one = addTopicEntry({ ...base, text: 'An hour' }).id;
  const two = addTopicEntry({ ...base, text: 'A day', supersedes: [one] }).id;
  const three = addTopicEntry({ ...base, text: 'A week', supersedes: [two] }).id;
  const wrong = addTopicEntry({ ...base, text: 'Never' }).id;
  addTopicEntry({ ...base, text: 'Not true', supersedes: [wrong], retract: true });
  const decide = (slug: string, supersedes: string[] = []) => createDecision({ vaultDir, project: 'demo', slug, title: slug, summary: 's', context: 'c', decision: 'd', supersedes }).id;
  decide('next', [decide('first')]);

  const refs = [`auth#${three}`, `auth#${one}`, `auth#${wrong}`, 'auth#ffffff', 'none#ffffff', 'decision:0001-first', 'working:none'];
  const { text } = await call('korsa_get', { refs });
  assert.match(text, /A week/);
  for (const line of [
    `auth#${one}: replaced by auth#${three}`, `auth#${wrong}: taken back, so it no longer holds`, 'auth#ffffff: not found, or no longer active',
    'none#ffffff: not found, or no longer active', 'decision:0001-first: replaced by decision:0002-next', 'working:none: not found, or no longer active',
  ]) assert.ok(text.includes(line), `${line}\n${text}`);
  assert.doesNotMatch(text, /An hour|A day|Never/);
  // A compacted topic still knows what replaced a fact.
  compactTopic({ vaultDir, homeDir, project: 'demo', topic: 'auth' });
  assert.ok((await call('korsa_get', { refs: [`auth#${one}`] })).text.includes(`replaced by auth#${three}`));
});

test('A fact typed by hand is reported, because no agent sees it', (t) => {
  const { vaultDir, topic, file } = setup(t);
  addTopicEntry({ ...topic, text: 'Known.' });
  const codes = () => lintVault(loadCanonicalIR({ vaultDir, project: 'demo' })).map((d) => d.code);
  assert.ok(!codes().includes('TOPIC_LINE_UNREAD'));
  fs.appendFileSync(file('projects/demo/topics/auth.md'), '- Typed by hand.\n');
  assert.ok(codes().includes('TOPIC_LINE_UNREAD'));
});

test('Memory names the agent that wrote it', async (t) => {
  const direct = setup(t);
  await direct.call('korsa_memory_add', { topic: 'auth', text: 'A.' });
  assert.equal(loadProjectMemory(direct.vaultDir, 'demo').topics[0].entries[0].by, 'claude-code:laptop');

  const shared = setup(t, { harness: 'mcp' });
  await shared.call('korsa_memory_add', { topic: 'a', text: 'A.' });
  await shared.call('korsa_memory_add', { topic: 'b', text: 'B.' }, { _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'Cursor IDE' } } });
  await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex_cli' } } }, shared.ctx);
  await shared.call('korsa_decision_add', { slug: 'x', title: 'X', summary: 's', context: 'c', decision: 'd' });
  await shared.call('korsa_handoff_set', { objective: 'Go' });
  const memory = loadProjectMemory(shared.vaultDir, 'demo');
  assert.deepEqual(memory.topics.map((x) => x.entries[0].by), ['mcp:laptop', 'cursor-ide:laptop']);
  assert.match(fs.readFileSync(memory.decisions[0].sourcePath, 'utf8'), /^by: codex-cli:laptop$/m);
  assert.equal(memory.working[0].harness, 'codex-cli');
});

test('Claude Code asks a person before a context file changes, also when the tool is allowed', (t) => {
  const { vaultDir, homeDir } = setup(t);
  for (const tool_name of ['mcp__korsa__korsa_file_change', 'mcp__plugin_korsa_korsa__korsa_file_change']) {
    const reply = evaluateClaudeHook('PreToolUse', { tool_name, tool_input: { action: 'delete', path: RULE } }, { vaultDir, project: 'demo', homeDir }) as any;
    assert.equal(reply.hookSpecificOutput.permissionDecision, 'ask');
    assert.match(reply.hookSpecificOutput.permissionDecisionReason, /delete "projects\/demo/);
  }
});

test('korsa file read and write work in a script, with the same checks', (t) => {
  const { vaultDir, homeDir, file, root } = setup(t);
  const run = (args: string[], input = '') => spawnSync(process.execPath, [CLI, 'file', ...args, '--vault', vaultDir, '--home', homeDir], { input, encoding: 'utf8' });
  const text = fs.readFileSync(file(RULE), 'utf8');
  assert.equal(run(['read', RULE]).stdout, text);
  const { sha256 } = JSON.parse(run(['read', RULE, '--json']).stdout) as { sha256: string };
  const next = `${text}- One more.\n`;
  assert.match(run(['write', RULE], next).stderr, /Read it first/);
  assert.equal(run(['write', RULE, '--base', sha256], next.replaceAll('\n', '\r\n')).status, 0);
  assert.equal(fs.readFileSync(file(RULE), 'utf8'), next);
  const source = path.join(root, 'new.md');
  fs.writeFileSync(source, '---\nid: extra\ndescription: Extra\ntrigger: manual\n---\nText.\n');
  assert.notEqual(run(['write', RULE, '--base', sha256, '--from', source]).status, 0);
  assert.equal(run(['write', 'shared/rules/extra.md', '--from', source]).status, 0);
  assert.notEqual(run(['delete', RULE, '--base', sha256]).status, 0);
  assert.ok(fs.existsSync(file(RULE)));
});

test('The server instructions fit what Codex keeps', async (t) => {
  const { ctx } = setup(t);
  const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, ctx);
  assert.ok((res!.result as { instructions: string }).instructions.length <= 512);
  const change = MCP_TOOLS.find((x) => x.name === 'korsa_file_change')!;
  assert.equal((change as { annotations: { destructiveHint: boolean } }).annotations.destructiveHint, true);
});
