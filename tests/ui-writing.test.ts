import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { keepVersions, listDeleted, listVersions, MAX_VERSIONS, readVersion } from '../src/core/history.js';
import { addTopicEntry, loadProjectMemory, parseHandoffBody } from '../src/core/memory.js';
import { resolvePlaneBPaths } from '../src/core/paths.js';
import { buildRecallUnits, recall } from '../src/core/recall.js';
import { startUiServer } from '../src/ui/server.js';
import { signIn } from './helpers/sign-in.js';

function setup(t: TestContext) {
  const dir = (name: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `korsa-write-${name}-`));
    t.after(() => fs.rmSync(d, { recursive: true, force: true }));
    return d;
  };
  const [vault, home] = [dir('v'), dir('h')];
  initVault({ vaultDir: vault, project: 'demo' });
  const file = (rel: string) => path.join(vault, rel);
  return {
    vault, home, file, ctx: { vaultDir: vault, homeDir: home },
    read: (rel: string) => fs.readFileSync(file(rel), 'utf8'),
    put: (rel: string, content: string | Buffer) => {
      fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
      fs.writeFileSync(file(rel), content);
    },
  };
}

async function openUi(t: TestContext, vault: string, home: string) {
  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0, device: 'box' });
  t.after(() => ui.close());
  const browser = await signIn(ui);
  const call = async (method: string, url: string, body?: unknown, ifMatch?: string) => {
    const res = await browser(`${ui.url}${url}`, {
      method,
      headers: { 'X-Korsa-Token': ui.csrfToken, ...(ifMatch ? { 'If-Match': `"${ifMatch}"` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: (await res.json()) as Record<string, never> & { [key: string]: unknown } };
  };
  return { ui, call, get: (url: string) => call('GET', url), post: (url: string, body: unknown, ifMatch?: string) => call('POST', url, body, ifMatch) };
}

test('Only a browser that used the one-time link reaches the dashboard', async (t) => {
  const { vault, home } = setup(t);
  const { ui } = await openUi(t, vault, home);

  for (const url of ['/api/session', '/api/library', '/api/events', '/api/nothing']) {
    const res = await fetch(`${ui.url}${url}`);
    assert.equal(res.status, 401, url);
    assert.equal(((await res.json()) as { code: string }).code, 'locked');
  }
  const locked = await fetch(`${ui.url}/`);
  assert.equal(locked.status, 401);
  assert.match(await locked.text(), /has no access yet/);
  assert.equal(locked.headers.get('set-cookie'), null);

  // The link was used by openUi, so a second browser cannot use it.
  const second = await fetch(ui.loginUrl);
  assert.deepEqual([second.status, second.headers.get('set-cookie')], [401, null]);
  for (const bad of ['', '?code=', '?code=x']) assert.equal((await fetch(`${ui.url}/login${bad}`)).status, 401);
  for (const cookie of ['korsa_key=', 'korsa_key=x', 'other=1']) assert.equal((await fetch(`${ui.url}/api/session`, { headers: { cookie } })).status, 401);
  // A changing request is refused before the token is looked at.
  assert.equal((await fetch(`${ui.url}/api/sync`, { method: 'POST', headers: { 'X-Korsa-Token': ui.csrfToken } })).status, 401);

  const key = fs.readFileSync(resolvePlaneBPaths({ homeDir: home }).uiKeyFile, 'utf8').trim();
  const cookie = `a=b; korsa_key=${key}`;
  const page = await fetch(`${ui.url}/`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get('set-cookie') ?? '', /; HttpOnly; SameSite=Strict$/);

  // The bookmark survives a restart, and a damaged key is replaced.
  const again = await startUiServer({ vaultDir: vault, homeDir: home, port: 0 });
  assert.equal((await fetch(`${again.url}/api/session`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(again.loginUrl, { headers: { cookie } })).status, 200);
  await again.close();
  fs.writeFileSync(resolvePlaneBPaths({ homeDir: home }).uiKeyFile, '');
  const fresh = await startUiServer({ vaultDir: vault, homeDir: home, port: 0 });
  assert.equal((await fetch(`${fresh.url}/api/session`, { headers: { cookie: 'korsa_key=' } })).status, 401);
  assert.equal((await fetch(`${fresh.url}/api/session`, { headers: { cookie } })).status, 401);
  await fresh.close();
});

test('Files are created, renamed, deleted, and restored with their history', async (t) => {
  const { vault, home, ctx, read, put, file } = setup(t);
  const { get, post, call } = await openUi(t, vault, home);
  const rule = 'projects/demo/rules/api-style.md';

  const made = await post('/api/files', { kind: 'rule', scope: 'project', slug: 'api-style', description: 'Use when editing: the API' });
  assert.deepEqual([made.status, made.data.path], [200, rule]);
  assert.match(read(rule), /^---\nid: api-style\ndescription: "?Use when editing: the API"?\ntrigger: model_decision\n/);
  assert.equal((await post('/api/files', { kind: 'rule', scope: 'project', slug: 'api-style', description: 'x' })).status, 409);
  // The same rule id in another folder would not compile, so nothing stays behind.
  assert.equal((await post('/api/files', { kind: 'rule', scope: 'shared', slug: 'api-style', description: 'x' })).status, 422);
  assert.ok(!fs.existsSync(file('shared/rules/api-style.md')));
  for (const bad of ['Api', 'a b', '../x', 'con', '']) assert.equal((await post('/api/files', { kind: 'skill', slug: bad, description: 'x' })).status, 400, bad);
  assert.equal((await post('/api/files', { kind: 'skill', slug: 'no-text', description: ' ' })).status, 400);

  put('core/profile.md', 'Follow rule `api-style`.\n');
  const renamed = await post('/api/files/rename', { path: rule, slug: 'http-style' });
  assert.deepEqual(renamed.data, { path: 'projects/demo/rules/http-style.md', linkedFrom: ['core/profile.md'] });
  assert.match(read('projects/demo/rules/http-style.md'), /^---\nid: http-style\n/);
  assert.ok(!fs.existsSync(file(rule)));
  assert.equal(listVersions(ctx, 'projects/demo/rules/http-style.md').length, 1);
  assert.deepEqual(listDeleted(ctx), []);
  assert.equal((await post('/api/files/rename', { path: 'projects/demo/rules/http-style.md', slug: 'code-quality' })).status, 409);
  assert.equal((await post('/api/files/rename', { path: 'core/profile.md', slug: 'other' })).status, 400);

  // A skill is its whole folder, including binary files, and comes back in one step.
  const icon = Buffer.from([0, 1, 2, 255]);
  put('skills/memory-hygiene/icon.png', icon);
  put('skills/memory-hygiene/references/old.md', 'old');
  assert.equal((await post('/api/files/delete', { path: 'skills/memory-hygiene/references/old.md' })).status, 200);
  assert.equal((await post('/api/files/rename', { path: 'skills/memory-hygiene/SKILL.md', slug: 'notes' })).data.path, 'skills/notes/SKILL.md');
  assert.ok(!fs.existsSync(file('skills/memory-hygiene')));
  assert.deepEqual((await post('/api/files/delete', { path: 'skills/notes/SKILL.md' })).data.deleted, ['skills/notes/SKILL.md', 'skills/notes/icon.png']);
  assert.ok(!fs.existsSync(file('skills/notes')));
  const back = await post('/api/files/restore', { path: 'skills/notes/SKILL.md' });
  assert.deepEqual((back.data.restored as unknown as string[]).sort(), ['skills/notes/SKILL.md', 'skills/notes/icon.png']);
  assert.deepEqual(fs.readFileSync(file('skills/notes/icon.png')), icon);

  // Deleting is refused when the file is needed, changed since it was opened, or outside the vault.
  assert.equal((await post('/api/files/delete', { path: 'korsa.yaml' })).status, 400);
  assert.equal((await post('/api/files/delete', { path: 'core/profile.md' }, 'f'.repeat(64))).status, 412);
  assert.equal((await post('/api/files/delete', { path: 'AGENTS.md' })).status, 403);
  put('core/part.md', 'part');
  put('core/invariants.md', '{{include: part.md}}\n');
  const needed = await post('/api/files/delete', { path: 'core/part.md' });
  assert.equal(needed.status, 422);
  assert.equal(read('core/part.md'), 'part');

  // An earlier version comes back, and the version it replaces is kept.
  const doc = await get('/api/doc?path=core/profile.md');
  assert.equal((await call('PUT', '/api/doc', { path: 'core/profile.md', content: 'second\n' }, doc.data.sha256 as unknown as string)).status, 200);
  const { versions } = (await get('/api/history?path=core/profile.md')).data as unknown as { versions: Array<{ id: string }> };
  assert.equal((await get(`/api/history/version?path=core/profile.md&version=${versions[0].id}`)).data.text, 'Follow rule `api-style`.\n');
  assert.equal((await get('/api/history/version?path=core/profile.md&version=../path.txt')).status, 404);
  assert.equal((await post('/api/files/restore', { path: 'core/profile.md', version: versions[0].id }, 'f'.repeat(64))).status, 412);
  assert.equal((await post('/api/files/restore', { path: 'core/profile.md', version: versions[0].id })).status, 200);
  assert.equal(read('core/profile.md'), 'Follow rule `api-style`.\n');
  assert.equal(readVersion(ctx, 'core/profile.md', listVersions(ctx, 'core/profile.md')[0].id)?.toString(), 'second\n');
});

test('Links come from files that can mean the item, and opening a file does not look for them', async (t) => {
  const { vault, home, put } = setup(t);
  const { get } = await openUi(t, vault, home);
  const topic = (project: string) => `projects/${project}/topics/traps.md`;
  for (const project of ['demo', 'other']) {
    addTopicEntry({ vaultDir: vault, project, topic: 'traps', text: `Trap of ${project}`, actor: 'a' });
    put(`projects/${project}/invariants.md`, 'Read topic `traps`.\n');
  }
  put('core/profile.md', 'See `traps#a1b2c3`.\n');
  const links = async (p: string) => (await get(`/api/links?path=${p}`)).data.linkedFrom;
  assert.deepEqual(await links(topic('demo')), ['core/profile.md', 'projects/demo/invariants.md']);
  assert.deepEqual(await links(topic('other')), ['core/profile.md', 'projects/other/invariants.md']);
  assert.deepEqual(await links('core/profile.md'), []);
  assert.ok(!('linkedFrom' in (await get(`/api/doc?path=${topic('demo')}`)).data));
});

test('The memory search finds the start of a word and leaves out no result', async (t) => {
  const { vault, home } = setup(t);
  const { get } = await openUi(t, vault, home);
  for (const n of [1, 2, 3, 4]) addTopicEntry({ vaultDir: vault, project: 'demo', topic: 'items', text: `Inventory ${n} ${`word${n} `.repeat(900)}`, actor: 'a' });
  const hits = async (q: string) => ((await get(`/api/recall?limit=20&q=${q}`)).data.hits as unknown as unknown[]).length;
  assert.deepEqual([await hits('invent'), await hits('inventory'), await hits('ventory')], [4, 4, 0]);
  // Agents and the command line still match whole words.
  const units = buildRecallUnits(loadProjectMemory(vault, 'demo'));
  assert.deepEqual([recall(units, 'invent').length, recall(units, 'inventory').length > 0], [0, true]);
});

test('Two broken files can be repaired one after the other', async (t) => {
  const { vault, home, put, read } = setup(t);
  const { call, post } = await openUi(t, vault, home);
  const [a, b] = ['projects/demo/rules/a.md', 'projects/demo/rules/b.md'];
  const good = '---\ntrigger: manual\n---\nText\n';
  for (const first of [a, b]) {
    put(a, '---\ntrigger: nope\n---\n');
    put(b, '---\ntrigger: nope\n---\n');
    const second = first === a ? b : a;
    assert.equal((await call('PUT', '/api/doc', { path: first, content: good })).status, 200, first);
    assert.equal(read(first), good);
    assert.equal((await call('PUT', '/api/doc', { path: second, content: '---\ntrigger: wrong\n---\n' })).status, 422);
    assert.equal((await post('/api/files/delete', { path: second })).status, 200);
  }
});

test('History keeps the newest versions and no repeats', (t) => {
  const { ctx, vault } = setup(t);
  const keep = (text: string) => keepVersions(ctx, [{ relPath: 'core/x.md', content: Buffer.from(text) }]);
  for (let i = 0; i < MAX_VERSIONS + 5; i++) keep(`v${i}`);
  keep(`v${MAX_VERSIONS + 4}`);
  const versions = listVersions(ctx, 'core/x.md');
  assert.equal(versions.length, MAX_VERSIONS);
  assert.equal(readVersion(ctx, 'core/x.md', versions[0].id)?.toString(), `v${MAX_VERSIONS + 4}`);
  assert.equal(readVersion(ctx, 'core/x.md', versions.at(-1)!.id)?.toString(), 'v5');
  assert.deepEqual(listDeleted(ctx).map((d) => d.path), ['core/x.md']);
  assert.deepEqual(listVersions({ ...ctx, vaultDir: `${vault}-other` }, 'core/x.md'), []);
});

test('The dashboard writes memory exactly as korsa mem does', async (t) => {
  const { vault, home, ctx, read } = setup(t);
  const { get, post, call } = await openUi(t, vault, home);
  const topic = { topic: 'auth', scope: 'project' };
  const first = await post('/api/memory/fact', { ...topic, title: 'Sign-in', text: 'Tokens live for an hour' });
  assert.equal(first.status, 200);
  const fixed = await post('/api/memory/fact', { ...topic, text: 'Tokens live for a day', supersedes: [first.data.id] });
  assert.equal(fixed.status, 200);
  assert.match(read('projects/demo/topics/auth.md'), /\ntitle: Sign-in\n[\s\S]*\[by:dashboard:box\]/);
  type Memory = { topics: Array<{ replaced: number; facts: Array<{ text: string }> }>; handoff: { sha256: string } | null; decisions: unknown[]; logs: unknown[] };
  const memory = async () => (await get('/api/memory')).data as unknown as Memory;
  assert.deepEqual((await memory()).topics.map((x) => [x.replaced, x.facts.map((f) => f.text)]), [[1, ['Tokens live for a day']]]);
  assert.equal((await post('/api/memory/compact', topic)).data.removed, 1);
  assert.equal(listVersions(ctx, 'projects/demo/topics/auth.md').length, 1);

  assert.equal((await post('/api/memory/decision', { slug: 'use-jwt', title: 'Use JWT', context: 'c', decision: 'd', options: ['a, b'], scope: 'project' })).data.id, '0001-use-jwt');
  assert.match(read('projects/demo/decisions/0001-use-jwt.md'), /\n- a, b\n/);
  assert.equal((await post('/api/memory/log', { text: 'Ran it', kind: 'todo' })).status, 200);

  const handoff = { objective: 'Ship\n\nit', branch: 'main', status: 'paused', nextSteps: ['one, two'], activeFiles: [], blockers: ['none yet'] };
  assert.equal((await post('/api/memory/handoff', handoff, 'none')).status, 200);
  // Someone else wrote it after the form was opened.
  assert.equal((await post('/api/memory/handoff', handoff, 'none')).status, 412);
  const now = await memory();
  const { sha256, branch, status, ...parts } = now.handoff as unknown as Record<string, unknown>;
  assert.deepEqual(parts, { objective: 'Ship\n\nit', nextSteps: ['one, two'], activeFiles: [], blockers: ['none yet'] });
  assert.equal((await post('/api/memory/handoff', { ...handoff, status: 'active' }, sha256 as string)).status, 200);
  assert.equal(listVersions(ctx, 'projects/demo/working/box.md').length, 1);
  assert.deepEqual([now.decisions.length, now.logs.length, branch, status], [1, 1, 'main', 'paused']);
  assert.deepEqual(parseHandoffBody(''), { objective: '', nextSteps: [], activeFiles: [], blockers: [] });

  const secret = ['ghp_', 'a1b2c3d4e5f6g7h8'].join('');
  for (const [url, body] of [
    ['fact', { ...topic, text: secret }], ['fact', { ...topic, text: 5 }], ['fact', { topic: 'x', text: 'y', scope: 'all' }],
    ['fact', { ...topic, text: 'z', supersedes: 'abc' }], ['log', { text: 'x', kind: 'idea' }], ['compact', { topic: 'none', scope: 'project' }],
  ] as const) assert.equal((await post(`/api/memory/${url}`, body)).status, 400, JSON.stringify(body));

  // Another project and device follow the settings without a restart.
  assert.equal((await call('PUT', '/api/settings', { key: 'defaultProject', value: 'second' })).status, 200);
  assert.equal((await post('/api/memory/fact', { ...topic, text: 'Other project' })).status, 200);
  assert.equal(loadProjectMemory(vault, 'second').topics.length, 1);
});

test('The dashboard shows and writes the memory of the project it names', async (t) => {
  const { vault, home, file, put } = setup(t);
  const { get, post } = await openUi(t, vault, home);
  addTopicEntry({ vaultDir: vault, project: 'other', topic: 'notes', text: 'Zebra of other', actor: 'a' });
  const other = (await get('/api/memory?project=other')).data as unknown as { project: string; projects: string[]; topics: unknown[] };
  assert.deepEqual([other.project, other.projects, other.topics.length], ['other', ['demo', 'other'], 1]);
  // A bookmark of a project that is gone shows the default.
  for (const query of ['', '?project=gone', '?project=..']) assert.equal((await get(`/api/memory${query}`)).data.project, 'demo', query);
  assert.equal(((await get('/api/recall?q=zebra&project=other')).data.hits as unknown as unknown[]).length, 1);
  assert.equal(((await get('/api/recall?q=zebra')).data.hits as unknown as unknown[]).length, 0);

  const fact = { topic: 'new', text: 'Written here', scope: 'project' };
  assert.equal((await post('/api/memory/fact', { ...fact, project: 'other' })).status, 200);
  assert.ok(fs.existsSync(file('projects/other/topics/new.md')) && !fs.existsSync(file('projects/demo/topics/new.md')));
  // A wrong name must not write anywhere.
  for (const project of ['gone', '../x', '', 5, null]) assert.equal((await post('/api/memory/fact', { ...fact, project })).status, 400, String(project));
  assert.equal((await post('/api/files', { kind: 'rule', scope: 'project', project: 'other', slug: 'mine', description: 'x' })).data.path, 'projects/other/rules/mine.md');
  // The overview and agent files stay with the default project.
  assert.equal((await get('/api/overview?project=other')).data.project, 'demo');

  put('korsa.yaml', 'version: [');
  const library = await get('/api/library');
  assert.deepEqual([library.status, library.data.project, library.data.projects], [200, null, ['demo', 'other']]);
});

test('The file list has the title of each file and follows a change', async (t) => {
  const { vault, home, put } = setup(t);
  const { get } = await openUi(t, vault, home);
  const titleIn = async (p: string) => ((await get('/api/library')).data.files as unknown as Array<{ relPath: string; title: string | null }>).find((f) => f.relPath === p)?.title;
  put('core/a.md', '---\ntitle: From  the top\n---\n\n# Heading\n');
  put('core/b.md', 'Text first.\n\n# Heading *here*\n');
  put('core/c.md', '---\ntitle: [broken\n---\nNo heading\n');
  put('core/d.md', '---\ntitle: 5\n---\n');
  assert.deepEqual(await Promise.all(['core/a.md', 'core/b.md', 'core/c.md', 'core/d.md', 'korsa.yaml'].map(titleIn)), ['From the top', 'Heading *here*', null, null, null]);
  put('core/b.md', '# Another heading\n');
  assert.equal(await titleIn('core/b.md'), 'Another heading');
});

test('A new project from the dashboard is complete and stays closed to agents', async (t) => {
  const { vault, home, file, read } = setup(t);
  const { get, post, call } = await openUi(t, vault, home);
  const made = await post('/api/projects', { name: 'website' });
  assert.deepEqual([made.status, made.data], [200, { project: 'website' }]);
  assert.match(read('projects/website/mcp.yaml'), /- website\n/);
  assert.match(read('projects/website/catalog.yaml'), /website/);
  assert.deepEqual((await get('/api/memory?project=website')).data.projects, ['demo', 'website']);
  assert.equal((await post('/api/memory/fact', { project: 'website', topic: 't', text: 'x', scope: 'project' })).status, 200);
  assert.equal((await post('/api/projects', { name: 'website' })).status, 409);
  for (const name of ['', 'My Site', '../x', 'con', 5]) assert.equal((await post('/api/projects', { name })).status, 400, String(name));
  assert.deepEqual(fs.readdirSync(file('projects')).sort(), ['demo', 'website']);

  type Settings = { settings: Array<{ key: string; value?: string }>; projects: string[] };
  const settings = async () => (await get('/api/settings')).data as unknown as Settings;
  const open = async () => (await settings()).settings.find((s) => s.key === 'agentProjects')?.value;
  assert.deepEqual([(await settings()).projects, await open()], [['demo', 'website'], undefined]);
  // What the checkboxes send: names with commas, and null when none is checked.
  assert.equal((await call('PUT', '/api/settings', { key: 'agentProjects', value: 'demo,website' })).status, 200);
  assert.equal(await open(), 'demo,website');
  assert.equal((await call('PUT', '/api/settings', { key: 'agentProjects', value: null })).status, 200);
  assert.equal(await open(), undefined);
});

test('A plugin installs from the dashboard with its next steps', async (t) => {
  const { vault, home } = setup(t);
  const { get, post } = await openUi(t, vault, home);
  assert.deepEqual((await get('/api/settings')).data.connectable, ['antigravity', 'claude-code', 'codex', 'opencode']);
  const res = await post('/api/connect', { harness: 'claude-code' });
  assert.equal(res.status, 200);
  assert.ok(fs.existsSync(res.data.configPath as unknown as string));
  assert.match(String(res.data.nextSteps), /claude plugin install/);
  assert.equal((await post('/api/connect', { harness: 'cursor' })).status, 400);
});

test('korsa file does the same from the command line', async (t) => {
  const { vault, home, file, ctx } = setup(t);
  const cli = (...args: string[]) => runCli(['file', ...args, '--vault', vault, '--home', home]);
  assert.equal(await cli('new', 'agent', 'reviewer', '--description', 'Reviews changes'), 0);
  assert.equal(await cli('rename', 'projects/demo/agents/reviewer.md', 'critic'), 0);
  assert.equal(await cli('delete', 'projects/demo/agents/critic.md'), 0);
  assert.equal(await cli('history'), 0);
  assert.deepEqual(listDeleted(ctx).map((d) => d.path), ['projects/demo/agents/critic.md']);
  assert.equal(await cli('history', 'projects/demo/agents/critic.md'), 0);
  assert.equal(await cli('restore', 'projects/demo/agents/critic.md'), 0);
  assert.match(fs.readFileSync(file('projects/demo/agents/critic.md'), 'utf8'), /^---\nname: critic\n/);
  await assert.rejects(cli('new', 'topic', 'x'), /cannot create "topic"/);
  await assert.rejects(cli('restore', 'core/none.md'), /No earlier version/);
  await assert.rejects(cli('delete', 'korsa.yaml'), /cannot be deleted/);
  addTopicEntry({ vaultDir: vault, project: 'demo', topic: 'kept', text: 'x', actor: 'a' });
  assert.equal(await cli('rename', 'projects/demo/topics/kept.md', 'moved'), 0);
  assert.equal(loadProjectMemory(vault, 'demo').topics[0].slug, 'moved');
});
