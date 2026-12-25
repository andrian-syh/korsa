import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import zlib from 'node:zlib';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { importValidator } from '../src/cli/pipeline.js';
import { collectExport, EXPORT_SHAPES, MANIFEST_FILE, packExport, type ExportOptions } from '../src/core/export.js';
import { listVersions } from '../src/core/history.js';
import { applyImport, planImport } from '../src/core/import.js';
import { addTopicEntry, appendRecallLog, loadProjectMemory } from '../src/core/memory.js';
import { listPlaneAFiles } from '../src/core/plane-a.js';
import { crc32, readZip, writeZip, type ArchiveFile } from '../src/core/zip.js';
import { startUiServer } from '../src/ui/server.js';
import { signIn } from './helpers/sign-in.js';

const LIMITS = { files: 10, fileBytes: 1000, totalBytes: 2000 };
const up = (p: string, content: string | Buffer): ArchiveFile => ({ path: p, content: Buffer.from(content as string) });

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t: TestContext, project = 'demo') {
  const [vault, home] = [tempDir(t), tempDir(t)];
  initVault({ vaultDir: vault, project });
  const put = (rel: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), content);
  };
  const read = (rel: string) => fs.readFileSync(path.join(vault, rel), 'utf8');
  const apply = async (uploads: ArchiveFile[], replace: string[] = []) => {
    const options = { uploads, project, replace };
    const { rows } = planImport(vault, options);
    return applyImport({ vaultDir: vault, homeDir: home, validate: importValidator({ vaultDir: vault, homeDir: home, project }, rows) }, options);
  };
  const plan = (...uploads: ArchiveFile[]) => planImport(vault, { uploads, project }).rows.map((r) => [r.action, r.target ?? r.source, r.reason]);
  return { vault, home, put, read, apply, plan, pack: (o: Partial<ExportOptions> = {}) => collectExport({ vaultDir: vault, scope: 'vault', project, ...o }) };
}

const snapshot = (vault: string) =>
  Object.fromEntries(listPlaneAFiles(vault).filter((f) => !f.relPath.endsWith('catalog.yaml')).map((f) => [f.relPath, fs.readFileSync(path.join(vault, f.relPath)).toString('hex')]));

test('Every export shape rebuilds the same vault on an empty device', async (t) => {
  const a = setup(t);
  a.put('core/notes.md', 'Text that shows a marker:\n<!-- file: core/x.md -->\n<!-- korsa-export:abc {} -->\nno line break at the end');
  a.put('skills/memory-hygiene/empty.txt', '');
  addTopicEntry({ vaultDir: a.vault, project: 'demo', topic: 'auth', text: 'Ünïcode → ok', actor: 'a' });
  appendRecallLog({ vaultDir: a.vault, project: 'demo', device: 'd', harness: 'cli', text: 'log' });

  for (const shape of EXPORT_SHAPES) {
    if (shape !== 'md') a.put('skills/memory-hygiene/icon.png', Buffer.from([0, 255, 13, 10, 1]));
    else fs.rmSync(path.join(a.vault, 'skills/memory-hygiene/icon.png'), { force: true });
    const target = path.join(tempDir(t), `out.${shape}`);
    const [vault, home] = [tempDir(t), tempDir(t)];
    assert.equal(await runCli(['export', target, '--vault', a.vault]), 0);
    assert.equal(await runCli(['import', target, '--vault', vault, '--home', home]), 0, shape);
    assert.deepEqual(snapshot(vault), snapshot(a.vault), shape);
    // The same export again changes nothing, and equal content gives equal bytes.
    assert.equal(await runCli(['import', target, '--vault', vault, '--home', home]), 0);
    assert.deepEqual(packExport(a.pack(), shape), fs.readFileSync(target));
  }
  a.put('skills/memory-hygiene/icon.png', Buffer.from([0, 1]));
  assert.throws(() => packExport(a.pack(), 'md'), /icon\.png" is not text/);

  const folder = path.join(tempDir(t), 'copy');
  assert.equal(await runCli(['export', folder, '--vault', a.vault]), 0);
  const [vault, home] = [tempDir(t), tempDir(t)];
  assert.equal(await runCli(['import', folder, '--vault', vault, '--home', home]), 0);
  assert.deepEqual(snapshot(vault), snapshot(a.vault));
  await assert.rejects(runCli(['export', folder, '--vault', a.vault]), /not an empty folder/);
  await assert.rejects(runCli(['export', path.join(folder, 'x.rar'), '--vault', a.vault]), /Cannot export to "\.rar"/);
});

test('An export holds only its scope, never the catalog, and refuses secrets', (t) => {
  const { pack, put, vault } = setup(t);
  addTopicEntry({ vaultDir: vault, project: 'demo', topic: 'auth', text: 'x', actor: 'a' });
  addTopicEntry({ vaultDir: vault, project: 'demo', topic: 'team', text: 'x', actor: 'a', scope: 'shared' });
  addTopicEntry({ vaultDir: vault, project: 'other', topic: 'hidden', text: 'x', actor: 'a' });
  const paths = (o: Partial<ExportOptions>) => pack(o).files.map((f) => f.path);
  assert.deepEqual(paths({ scope: 'memory' }), ['projects/demo/topics/auth.md', 'shared/topics/team.md']);
  assert.ok(paths({ scope: 'project' }).every((p) => p.startsWith('projects/demo/') && !p.endsWith('catalog.yaml')));
  assert.ok(paths({}).includes('projects/other/topics/hidden.md'));
  put('skills/memory-hygiene/a.txt', 'a');
  assert.deepEqual(paths({ scope: 'files', paths: ['skills/memory-hygiene/SKILL.md'] }), ['skills/memory-hygiene/SKILL.md', 'skills/memory-hygiene/a.txt']);
  assert.throws(() => pack({ scope: 'files', paths: ['core/none.md'] }), /not found/);
  assert.throws(() => pack({ scope: 'files', paths: ['../x'] }));
  assert.throws(() => pack({ scope: 'files' }), /nothing to export/);
  put('core/key.txt', ['ghp_', 'a1b2c3d4e5f6'].join(''));
  assert.throws(() => pack(), /Blocked literal secret/);
});

test('An import merges memory, keeps different files until told otherwise, and never touches settings', async (t) => {
  const [a, b] = [setup(t), setup(t)];
  for (const [side, text] of [[a, 'from a'], [b, 'from b']] as const) {
    addTopicEntry({ vaultDir: side.vault, project: 'demo', topic: 'auth', text, actor: 'x' });
    appendRecallLog({ vaultDir: side.vault, project: 'demo', device: 'd', harness: 'cli', text, timestamp: '2026-01-01T00:00:00Z' });
  }
  a.put('core/profile.md', 'Mine.\n');
  const before = b.read('korsa.yaml');
  const zip = up('a.zip', packExport(a.pack(), 'zip'));
  const kept = await b.apply([zip]);
  assert.deepEqual(kept.rows.filter((r) => r.action !== 'skip').map((r) => [r.action, r.target]), [
    ['conflict', 'core/profile.md'], ['merge', 'projects/demo/recall/2026-01-01-d.jsonl'], ['merge', 'projects/demo/topics/auth.md'],
  ]);
  assert.deepEqual(loadProjectMemory(b.vault, 'demo').topics[0].entries.map((e) => e.text).sort(), ['from a', 'from b']);
  assert.equal(b.read('korsa.yaml'), before);
  assert.notEqual(b.read('core/profile.md'), 'Mine.\n');
  assert.deepEqual((await b.apply([zip], ['core/profile.md'])).written, ['core/profile.md']);
  assert.equal(b.read('core/profile.md'), 'Mine.\n');
  assert.equal(listVersions({ vaultDir: b.vault, homeDir: b.home }, 'core/profile.md').length, 1);
});

test('Files of other agents become rules, skills, and agents with the same reach', async (t) => {
  const { apply, read, plan, vault } = setup(t);
  const repo = [
    up('repo/CLAUDE.md', 'Run the tests.\n'),
    up('repo/.cursor/rules/ui/Buttons.mdc', '---\ndescription: Button rules\nglobs: "src/**/*.tsx, ui/**"\nalwaysApply: false\n---\nUse the shared button.\n'),
    up('repo/.cursor/rules/always.mdc', '---\nalwaysApply: true\n---\nBe kind.\n'),
    up('repo/.cursor/rules/asked.mdc', '---\nalwaysApply: false\n---\nOnly when asked.\n'),
    up('repo/.claude/rules/api.md', '---\npaths:\n  - "api/**"\n---\nValidate input.\n'),
    up('repo/.github/instructions/tests.instructions.md', '---\napplyTo: "tests/**"\n---\nUse node:test.\n'),
    up('repo/.claude/agents/critic.md', '---\nname: critic\ndescription: Reviews\n---\nReview.\n'),
    up('repo/.agents/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: Use when deploying\n---\nSteps.\n'),
    up('repo/.agents/skills/deploy/run.sh', 'echo hi\n'),
    up('repo/README.md', '# Repo\n'), up('repo/src/index.ts', 'x'), up('repo/node_modules/a/CLAUDE.md', 'x'),
  ];
  const result = await apply(repo);
  assert.deepEqual(result.ignored, ['README.md', 'src/index.ts']);
  assert.deepEqual(result.rows.map((r) => r.action), Array(9).fill('create'));
  const rule = (name: string) => read(`projects/demo/rules/${name}.md`);
  assert.match(rule('claude-md'), /trigger: always_on\n[\s\S]*Run the tests\./);
  assert.match(rule('buttons'), /description: Button rules\ntrigger: glob\nglobs:\n {2}- src\/\*\*\/\*\.tsx\n {2}- ui\/\*\*\n/);
  assert.match(rule('always'), /trigger: always_on/);
  assert.match(rule('asked'), /trigger: manual/);
  assert.match(rule('api'), /- api\/\*\*/);
  assert.match(rule('tests'), /- tests\/\*\*/);
  assert.ok(fs.existsSync(path.join(vault, 'skills/deploy/run.sh')) && fs.existsSync(path.join(vault, 'projects/demo/agents/critic.md')));

  assert.deepEqual(plan(up('Team Notes.md', '# How we ship\n\nOn Mondays.\n')), [['create', 'projects/demo/rules/team-notes.md', 'new']]);
  assert.equal(plan(up('résumé-tips.md', '# Tips\n\nShort.\n'))[0][1], 'projects/demo/rules/resume-tips.md');
  const [first, second] = ['規則.md', '命名.md'].map((name) => plan(up(name, '# Rule\n\nText.\n'))[0][1]);
  assert.match(String(first), /rules\/imported-\w{6}\.md$/);
  assert.notEqual(first, second, 'names without Latin letters stay apart');
  assert.deepEqual(plan(up('x.md', '---\nid: auth\ntype: topic\n---\n')), [['create', 'projects/demo/topics/auth.md', 'new']]);
  assert.deepEqual(plan(up('my-skill/SKILL.md', 'x'), up('my-skill/a/b.md', 'y')).map((r) => r[1]), ['skills/my-skill/SKILL.md', 'skills/my-skill/a/b.md']);
  assert.deepEqual(plan(up('SKILL.md', '---\nname: solo\n---\n')).map((r) => r[1]), ['skills/solo/SKILL.md']);
  assert.deepEqual(plan(up('photo.png', 'x')), []);
  // Files that korsa generated have their source in a vault, so they do not come back as rules.
  assert.deepEqual(plan(up('r/AGENTS.md', 'x'), up('r/korsa.lock.json', '{"entries":{"AGENTS.md":{}}}')), [['skip', 'AGENTS.md', 'generated']]);
});

test('Unsafe, damaged, and invalid imports are named and change nothing', async (t) => {
  const { vault, apply, plan, pack } = setup(t);
  const before = snapshot(vault);
  const secret = ['ghp_', 'a1b2c3d4e5f6'].join('');
  for (const [file, action, reason] of [
    [up('core/../../evil.md', 'x'), 'reject', 'unsafe'], [up('core/a:b.md', 'x'), 'reject', 'unsafe'], [up('core/con.md', 'x'), 'reject', 'unsafe'],
    [up('core/key.md', secret), 'reject', 'unsafe'], [up('core/empty.md', ''), 'reject', 'empty'], [up('core/PROFILE.md', 'x'), 'reject', 'case'],
    [up('projects/demo/catalog.yaml', 'x'), 'skip', 'generated'],
  ] as const) assert.deepEqual(plan(file).map(([a, , r]) => [a, r]), [[action, reason]], file.path);

  // One file that does not compile, even in another project, undoes the whole import.
  const broken = [up('core/new.md', 'fine'), up('projects/other/rules/bad.md', '---\ntrigger: nope\n---\n')];
  await assert.rejects(apply(broken), /rolled back/);
  assert.deepEqual(snapshot(vault), before);

  assert.equal(planImport(vault, { uploads: [up('shared/hooks.yaml', 'claudeCode: {}\n')], project: 'demo' }).rows[0].runsCommands, true);
  const exported = pack({ scope: 'files', paths: ['core/profile.md', 'core/invariants.md'] });
  const manifest = up(MANIFEST_FILE, JSON.stringify(exported.manifest));
  const rows = planImport(vault, { uploads: [up('x.zip', writeZip([manifest, up('core/profile.md', 'edited')]))], project: 'demo' }).rows;
  assert.deepEqual(rows.map((r) => [r.source, r.reason, r.edited]), [['core/profile.md', 'different', true], ['core/invariants.md', 'missing', undefined]]);
  assert.throws(() => plan(up('x.json', JSON.stringify({ korsaExport: { format: 99, files: [] } }))), /format 99/);
});

test('The ZIP reader refuses bombs, links, passwords, and damage', () => {
  const zip = writeZip([up('a.txt', 'hello hello hello hello hello'), up('b.txt', 'b')]);
  assert.deepEqual(readZip(zip, LIMITS).map((f) => [f.path, f.content.toString()]), [['a.txt', 'hello hello hello hello hello'], ['b.txt', 'b']]);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.deepEqual(readZip(writeZip([]), LIMITS), []);

  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  const change = (edit: (copy: Buffer) => void) => { const copy = Buffer.from(zip); edit(copy); return copy; };
  const refuse = (data: Buffer, message: RegExp) => assert.throws(() => readZip(data, LIMITS), message);
  refuse(change((z) => z.writeUInt16LE(z.readUInt16LE(central + 8) | 1, central + 8)), /encrypted/);
  refuse(change((z) => z.writeUInt32LE((0o120777 << 16) >>> 0, central + 38)), /symbolic link/);
  refuse(change((z) => z.writeUInt16LE(12, central + 10)), /compression method/);
  refuse(change((z) => z.writeUInt32LE(0xffffffff, central + 24)), /ZIP64/);
  refuse(change((z) => z.writeUInt32LE(5, central + 24)), /damaged/);
  refuse(change((z) => z.writeUInt32LE(0x7fffffff, central + 42)), /damaged/);
  refuse(change((z) => { z[36] ^= 0xff; }), /damaged/);
  refuse(zip.subarray(0, zip.length - 5), /not a complete ZIP/);
  refuse(Buffer.from('nope'), /not a complete ZIP/);
  refuse(writeZip([up('a', '1'), up('a', '2')]), /twice/);
  refuse(writeZip([up('big', 'x'.repeat(1001))]), /larger than/);
  refuse(writeZip(['a', 'b', 'c'].map((n) => up(n, 'x'.repeat(900)))), /unpacks to more/);
  refuse(writeZip(Array.from({ length: 11 }, (_, i) => up(`f${i}`, ''))), /most allowed is 10/);

  // An entry that claims 10 bytes and holds 10 MB is stopped while it unpacks.
  const bomb = writeZip([up('x', '0123456789')]);
  const big = zlib.deflateRawSync(Buffer.alloc(10_000_000));
  const at = bomb.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  const head = Buffer.from(bomb.subarray(0, 31));
  const dir = Buffer.from(bomb.subarray(at));
  dir.writeUInt16LE(8, 10);
  dir.writeUInt32LE(big.length, 20);
  dir.writeUInt32LE(31 + big.length, dir.length - 6);
  refuse(Buffer.concat([head, big, dir]), /damaged/);
});

test('ZIP files work with the tools of Windows in both directions', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tempDir(t);
  // PowerShell 7 passes on its module path, and Windows PowerShell cannot run the archive module it finds there.
  const env = { ...process.env, PSModulePath: undefined };
  const ps = (command: string) => execFileSync('powershell.exe', ['-NoProfile', '-Command', command], { cwd: dir, env });
  fs.mkdirSync(path.join(dir, 'pack', 'core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pack', 'core', 'a.md'), 'from windows\n'.repeat(20));
  ps('Compress-Archive -Path pack -DestinationPath w.zip');
  const { plan } = setup(t);
  assert.deepEqual(plan({ path: 'w.zip', content: fs.readFileSync(path.join(dir, 'w.zip')) }), [['create', 'core/a.md', 'new']]);
  fs.writeFileSync(path.join(dir, 'k.zip'), writeZip([up('core/é.md', 'from korsa\n'.repeat(20)), up('core/b.md', 'b')]));
  ps('Expand-Archive -Path k.zip -DestinationPath out');
  assert.equal(fs.readFileSync(path.join(dir, 'out', 'core', 'é.md'), 'utf8'), 'from korsa\n'.repeat(20));
});

test('The dashboard previews an import before it writes, and serves exports as downloads', async (t) => {
  const { vault, home, read } = setup(t);
  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0 });
  t.after(() => ui.close());
  const browser = await signIn(ui);
  const send = async (body: unknown) => {
    const res = await browser(`${ui.url}/api/import`, { method: 'POST', headers: { 'X-Korsa-Token': ui.csrfToken }, body: JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as { rows: Array<{ action: string }>; written: string[] | null } };
  };
  const files = [{ path: 'core/new.md', base64: Buffer.from('New.\n').toString('base64') }];
  const preview = await send({ files });
  assert.deepEqual([preview.data.rows[0].action, preview.data.written], ['create', null]);
  assert.ok(!fs.existsSync(path.join(vault, 'core/new.md')));
  assert.deepEqual((await send({ files, apply: true })).data.written, ['core/new.md']);
  assert.equal(read('core/new.md'), 'New.\n');
  assert.equal((await send({ files: [] })).status, 400);
  // Larger than one document may be, and within the limit of this route.
  assert.equal((await send({ files: [{ path: 'photo.png', base64: 'A'.repeat(5 * 1024 * 1024) }] })).status, 200);

  const zip = await browser(`${ui.url}/api/export?scope=files&shape=zip&path=core/new.md`);
  assert.equal(zip.headers.get('content-disposition'), 'attachment; filename="korsa-files.zip"');
  assert.deepEqual(readZip(Buffer.from(await zip.arrayBuffer()), { files: 9, fileBytes: 9999, totalBytes: 9999 }).map((f) => f.path), [MANIFEST_FILE, 'core/new.md']);
  assert.equal((await browser(`${ui.url}/api/export?scope=vault&shape=exe`)).status, 400);
  assert.equal((await fetch(`${ui.url}/api/export?scope=vault&shape=zip`)).status, 401);
});

test('An export moves a vault to a folder that does not exist yet', async (t) => {
  const { vault, home, put, pack } = setup(t);
  put('core/notes.md', 'mine\n');
  const [backup, moved] = [path.join(home, 'backup.zip'), path.join(tempDir(t), 'new', 'vault')];
  fs.writeFileSync(backup, packExport(pack(), 'zip'));
  const cli = (...args: string[]) => runCli(['import', backup, '--vault', moved, '--home', home, ...args]);
  assert.equal(await cli('--dry-run'), 0);
  assert.ok(!fs.existsSync(moved));
  assert.equal(await cli(), 0);
  assert.deepEqual(snapshot(moved), snapshot(vault));
});
