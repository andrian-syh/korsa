import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { importValidator } from '../src/cli/pipeline.js';
import { applyImport, planImport } from '../src/core/import.js';
import { addTopicEntry, loadProjectMemory, normalizeTopic, writeWorkingHandoff } from '../src/core/memory.js';
import { listVersions } from '../src/core/history.js';
import { checkWorkspaceCodeRefs } from '../src/core/lint.js';
import { buildRecallUnits, recall, stem } from '../src/core/recall.js';
import { readRecallStats, recallStatsPath, recordRecallStat } from '../src/core/recall-stats.js';
import { startUiServer } from '../src/ui/server.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import type { ArchiveFile } from '../src/core/zip.js';
import { signIn } from './helpers/sign-in.js';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-s3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function captureConsole() {
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '));
  console.warn = (...a: unknown[]) => warns.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => errors.push(a.map(String).join(' '));
  return {
    logs,
    warns,
    errors,
    restore() {
      console.log = orig.log;
      console.warn = orig.warn;
      console.error = orig.error;
    },
  };
}

test('F1: korsa sync --gitignore updates marker block, skips merged files, and rejects --global', async (t) => {
  const root = tempDir(t);
  const homeDir = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  const workspaceDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  initVault({ vaultDir, project: 'app', targets: ['claude-code', 'copilot'], homeDir });

  // --dry-run with --gitignore writes nothing and keeps .gitignore untouched.
  const dryWorkspace = path.join(root, 'repo-dry');
  fs.mkdirSync(dryWorkspace, { recursive: true });
  const dryOut = captureConsole();
  try {
    assert.equal(
      await runCli(['sync', '--vault', vaultDir, '--workspace', dryWorkspace, '--home', homeDir, '--gitignore', '--dry-run']),
      0,
    );
  } finally {
    dryOut.restore();
  }
  assert.equal(fs.existsSync(path.join(dryWorkspace, '.gitignore')), false);

  // Pre-seed merged VS Code MCP config and user .gitignore rules.
  fs.mkdirSync(path.join(workspaceDir, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.vscode', 'mcp.json'), JSON.stringify({ servers: { custom: { command: 'node' } } }));
  fs.writeFileSync(path.join(workspaceDir, '.gitignore'), 'node_modules/\ndist/\n');

  const out = captureConsole();
  try {
    const code = await runCli(['sync', '--vault', vaultDir, '--workspace', workspaceDir, '--home', homeDir, '--gitignore', '--json']);
    assert.equal(code, 0);
  } finally {
    out.restore();
  }

  const gitignore = fs.readFileSync(path.join(workspaceDir, '.gitignore'), 'utf8');
  assert.match(gitignore, /^node_modules\/\ndist\/\n/);
  assert.match(gitignore, /# korsa:start/);
  assert.match(gitignore, /^\/AGENTS\.md$/m);
  assert.match(gitignore, /^\/korsa\.lock\.json$/m);
  assert.match(gitignore, /# korsa:end/);
  assert.doesNotMatch(gitignore, /\.vscode\/mcp\.json/);

  // Re-running keeps existing entries intact without duplicating blocks.
  const out2 = captureConsole();
  try {
    const code2 = await runCli(['sync', '--vault', vaultDir, '--workspace', workspaceDir, '--home', homeDir, '--gitignore']);
    assert.equal(code2, 0);
  } finally {
    out2.restore();
  }
  const gitignore2 = fs.readFileSync(path.join(workspaceDir, '.gitignore'), 'utf8');
  assert.equal((gitignore2.match(/# korsa:start/g) ?? []).length, 1);

  await assert.rejects(
    runCli(['sync', '--vault', vaultDir, '--home', homeDir, '--global', '--gitignore']),
    /--gitignore works only in project scope/,
  );

  // Malformed marker block fails cleanly without losing user content.
  fs.writeFileSync(path.join(workspaceDir, '.gitignore'), 'node_modules/\n# korsa:start\n/AGENTS.md\n');
  await assert.rejects(
    runCli(['sync', '--vault', vaultDir, '--workspace', workspaceDir, '--home', homeDir, '--gitignore']),
    /malformed # korsa:start \/ # korsa:end markers/,
  );

  // Symlinked .gitignore is rejected by zero-symlink policy when symlinks are supported.
  const symWs = path.join(root, 'repo-sym');
  const outsideFile = path.join(root, 'outside.txt');
  fs.mkdirSync(symWs, { recursive: true });
  fs.writeFileSync(outsideFile, 'keep\n');
  let gitignoreLinked = false;
  try {
    fs.symlinkSync(outsideFile, path.join(symWs, '.gitignore'));
    gitignoreLinked = true;
  } catch {
    // Symlink creation may require privilege on Windows.
  }
  if (gitignoreLinked) {
    await assert.rejects(
      runCli(['sync', '--vault', vaultDir, '--workspace', symWs, '--home', homeDir, '--gitignore']),
      /symlink/i,
    );
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'keep\n');
  }
});

test('F2: korsa check --workspace warns on missing backticked code references only when --workspace differs', async (t) => {
  const root = tempDir(t);
  const homeDir = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  const workspaceDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'src', 'present.ts'), 'export const ok = 1;\n');

  initVault({ vaultDir, project: 'app', targets: ['codex'], homeDir });
  addTopicEntry({
    vaultDir,
    project: 'app',
    topic: 'auth',
    actor: 'cli:test',
    text: 'Check `src/present.ts` and `src/missing.ts` plus `../outside/escape.ts`.',
  });

  // Sync vault itself and check without --workspace: must NOT emit CODE_REF_MISSING.
  const syncVaultOut = captureConsole();
  try {
    assert.equal(await runCli(['sync', '--vault', vaultDir, '--home', homeDir]), 0);
  } finally {
    syncVaultOut.restore();
  }
  const noWsOut = captureConsole();
  try {
    assert.equal(await runCli(['check', '--vault', vaultDir, '--home', homeDir, '--json']), 0);
    const parsedNoWs = JSON.parse(noWsOut.logs.join('\n')) as { diagnostics: Array<{ code: string }> };
    assert.ok(!parsedNoWs.diagnostics.some((d) => d.code === 'CODE_REF_MISSING'));
  } finally {
    noWsOut.restore();
  }

  // Sync workspace first so drift does not cause failure.
  const syncOut = captureConsole();
  try {
    assert.equal(await runCli(['sync', '--vault', vaultDir, '--workspace', workspaceDir, '--home', homeDir]), 0);
  } finally {
    syncOut.restore();
  }

  // Standalone helper catches both missing workspace file and traversal attempt cleanly.
  const mem = loadProjectMemory(vaultDir, 'app');
  const direct = checkWorkspaceCodeRefs(vaultDir, mem, workspaceDir);
  assert.equal(direct.filter((d) => d.code === 'CODE_REF_MISSING').length, 2);
  assert.ok(direct.some((d) => d.message.includes('`src/missing.ts`')));
  assert.ok(!direct.some((d) => d.message.includes('`src/present.ts`')));

  // Non-strict check passes with warning emitted; --strict promotes it to exit 1.
  const checkOut = captureConsole();
  try {
    const code = await runCli(['check', '--vault', vaultDir, '--workspace', workspaceDir, '--home', homeDir, '--json']);
    assert.equal(code, 0);
    const parsed = JSON.parse(checkOut.logs.join('\n')) as { ok: boolean; diagnostics: Array<{ code: string }> };
    assert.equal(parsed.ok, true);
    assert.ok(parsed.diagnostics.some((d) => d.code === 'CODE_REF_MISSING'));
  } finally {
    checkOut.restore();
  }

  const strictOut = captureConsole();
  try {
    const code = await runCli(['check', '--vault', vaultDir, '--workspace', workspaceDir, '--home', homeDir, '--strict']);
    assert.equal(code, 1);
    assert.ok(strictOut.warns.some((w) => w.includes('CODE_REF_MISSING')));
  } finally {
    strictOut.restore();
  }
});

test('F3: normalizeTopic, korsa mem normalize, and dashboard endpoint convert hand-typed bullets cleanly', async (t) => {
  const root = tempDir(t);
  const homeDir = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  fs.mkdirSync(homeDir, { recursive: true });
  initVault({ vaultDir, project: 'app', targets: ['codex'], homeDir });

  addTopicEntry({
    vaultDir,
    project: 'app',
    topic: 'notes',
    actor: 'cli:test',
    text: 'Existing tracked fact.',
    timestamp: '2026-01-01T00:00:00Z',
  });

  const topicAbs = path.join(vaultDir, 'projects', 'app', 'topics', 'notes.md');
  const original = fs.readFileSync(topicAbs, 'utf8');
  fs.writeFileSync(
    topicAbs,
    `${original}\n## Section Note\n\n- Existing tracked fact.\n- Hand typed bullet <private>secret</private>.\n* Asterisk bullet.\n\n---\n`,
    'utf8',
  );

  // Dashboard API surfaces unindexed count and normalizes via HTTP.
  const srv = await startUiServer({ vaultDir, homeDir, device: 'test-pc', port: 0 });
  t.after(() => srv.close());
  const request = await signIn(srv);
  const base = new URL(srv.loginUrl).origin;
  const { csrfToken } = (await (await request(`${base}/api/session`)).json()) as { csrfToken: string };
  const memBefore = (await (await request(`${base}/api/memory?project=app`)).json()) as {
    topics: Array<{ slug: string; unindexed: number; facts: Array<{ text: string }> }>;
  };
  const notesTopic = memBefore.topics.find((x) => x.slug === 'notes');
  assert.equal(notesTopic?.unindexed, 3);

  const normRes = await request(`${base}/api/memory/normalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Korsa-Token': csrfToken },
    body: JSON.stringify({ project: 'app', topic: 'notes', scope: 'project' }),
  });
  assert.equal(normRes.status, 200);
  const normJson = (await normRes.json()) as { normalized: number; duplicatesRemoved: number };
  assert.equal(normJson.normalized, 2);
  assert.equal(normJson.duplicatesRemoved, 1);

  const afterText = fs.readFileSync(topicAbs, 'utf8');
  assert.match(afterText, /## Section Note/);
  assert.match(afterText, /^---$/m);
  assert.match(afterText, /Hand typed bullet \[REDACTED\]\./);
  assert.match(afterText, /Asterisk bullet\./);
  assert.ok(listVersions({ vaultDir, homeDir }, 'projects/app/topics/notes.md').length >= 1);

  // Re-running CLI normalize is a clean no-op with 0 normalized.
  const cliOut = captureConsole();
  try {
    const code = await runCli(['mem', 'normalize', '--vault', vaultDir, '--home', homeDir, '--project', 'app', '--json']);
    assert.equal(code, 0);
    const parsed = JSON.parse(cliOut.logs.join('\n')) as { normalized: number; duplicatesRemoved: number };
    assert.equal(parsed.normalized, 0);
    assert.equal(parsed.duplicatesRemoved, 0);
  } finally {
    cliOut.restore();
  }

  // Superseded IDs are never resurrected and literal secrets on plain bullets are rejected.
  const secretBulletAbs = path.join(vaultDir, 'projects', 'app', 'topics', 'secrets.md');
  fs.writeFileSync(secretBulletAbs, '---\nid: secrets\ntype: topic\ntitle: secrets\nstatus: active\n---\n\n- Leak sk-1234567890abcdef.\n');
  assert.throws(
    () => normalizeTopic({ vaultDir, homeDir, project: 'app', topic: 'secrets', actor: 'cli:test' }),
    /Blocked literal secret/,
  );
  fs.unlinkSync(secretBulletAbs);

  // Duplicate-only normalize on a topic leaves normalized=0, duplicatesRemoved=1 (no crash).
  fs.writeFileSync(topicAbs, `${fs.readFileSync(topicAbs, 'utf8')}\n- Asterisk bullet.\n`, 'utf8');
  const dupOnlyRes = await request(`${base}/api/memory/normalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Korsa-Token': csrfToken },
    body: JSON.stringify({ project: 'app', topic: 'notes', scope: 'project' }),
  });
  assert.equal(dupOnlyRes.status, 200);
  const dupOnlyJson = (await dupOnlyRes.json()) as { normalized: number; duplicatesRemoved: number };
  assert.equal(dupOnlyJson.normalized, 0);
  assert.equal(dupOnlyJson.duplicatesRemoved, 1);

  // Non-active topic throws when explicitly normalized.
  const pausedAbs = path.join(vaultDir, 'projects', 'app', 'topics', 'paused.md');
  fs.writeFileSync(pausedAbs, '---\nid: paused\ntype: topic\ntitle: paused\nstatus: archived\n---\n\n- Archived bullet.\n');
  assert.throws(
    () => normalizeTopic({ vaultDir, homeDir, project: 'app', topic: 'paused', actor: 'cli:test' }),
    /status "archived"/,
  );
});

test('F4: recall morphology matches expiry/validation/configuration without over-stemming, and records Plane B recall stats', async (t) => {
  for (const group of [
    ['expiry', 'expiries', 'expire', 'expires', 'expired', 'expiring', 'expiration'],
    ['validate', 'validates', 'validated', 'validating', 'validation', 'validations'],
    ['configure', 'configures', 'configured', 'configuring', 'configuration'],
    ['deliver', 'delivered', 'delivering', 'delivery', 'deliveries'],
  ]) {
    const roots = new Set(group.map(stem));
    assert.equal(roots.size, 1, `Expected shared stem for [${group.join(', ')}], got [${[...roots].join(', ')}]`);
  }
  assert.notEqual(stem('format'), stem('form'));
  assert.notEqual(stem('plane'), stem('plan'));
  assert.notEqual(stem('care'), stem('car'));
  assert.equal(stem('認証トークン'), '認証トークン');

  const root = tempDir(t);
  const homeDir = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  fs.mkdirSync(homeDir, { recursive: true });
  initVault({ vaultDir, project: 'app', targets: ['codex'], homeDir });

  addTopicEntry({ vaultDir, project: 'app', topic: 'auth', actor: 'cli:test', text: 'Refresh tokens expire after 14 days.' });
  const units = buildRecallUnits(loadProjectMemory(vaultDir, 'app'));
  const hits = recall(units, 'expiry');
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /Refresh tokens expire/);

  // Exact match must still rank above stemmed match.
  addTopicEntry({ vaultDir, project: 'app', topic: 'auth', actor: 'cli:test', text: 'Expiry window uses UTC timestamps.' });
  const ranked = recall(buildRecallUnits(loadProjectMemory(vaultDir, 'app')), 'expiry');
  assert.match(ranked[0].text, /^Expiry window/);

  // MCP korsa_recall logs Plane B recall stats with private redaction and shows in budget --json.
  const mcpRes = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'korsa_recall', arguments: { query: 'nohitquery <private>sk-secret</private>' } } },
    { vaultDir, homeDir, project: 'app', device: 'test-pc', harness: 'codex' },
  );
  const mcpText = ((mcpRes?.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [])
    .map((c) => c.text ?? '')
    .join('\n');
  assert.match(mcpText, /No matching memory entries/);

  // Secret outside <private> is replaced with [redacted] and excluded from blindSpots.
  recordRecallStat({ vaultDir, homeDir, project: 'app', harness: 'cli', query: 'sk-1234567890abcdef', hits: 0, tokens: 0 });
  const stats = readRecallStats({ vaultDir, homeDir, project: 'app' });
  assert.equal(stats.searches, 2);
  assert.equal(stats.zeroHits, 2);
  assert.deepEqual(stats.blindSpots, [{ query: 'nohitquery [REDACTED]', count: 1 }]);
  const statsFile = recallStatsPath(vaultDir, homeDir);
  assert.ok(fs.existsSync(statsFile));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(statsFile).mode & 0o777, 0o600);
  }

  const budgetOut = captureConsole();
  try {
    const code = await runCli(['budget', '--vault', vaultDir, '--home', homeDir, '--json']);
    assert.equal(code, 0);
    const parsed = JSON.parse(budgetOut.logs.join('\n')) as { recallStats?: { searches: number; blindSpots: Array<{ query: string }> } };
    assert.equal(parsed.recallStats?.searches, 2);
    assert.equal(parsed.recallStats?.blindSpots[0]?.query, 'nohitquery [REDACTED]');
  } finally {
    budgetOut.restore();
  }

  // 256 KiB cap trims older entries on overflow.
  for (let i = 0; i < 2000; i += 1) {
    recordRecallStat({ vaultDir, homeDir, project: 'app', harness: 'cli', query: `overflow query ${i} ${'x'.repeat(55)}`, hits: 1, tokens: 10 });
  }
  assert.ok(fs.statSync(statsFile).size <= 256 * 1024);
});

test('F5: import converts chat/MCP memory JSON/JSONL to mergeable topics and supports Windsurf/Cline/agent folders', async (t) => {
  const root = tempDir(t);
  const homeDir = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  fs.mkdirSync(homeDir, { recursive: true });
  initVault({ vaultDir, project: 'app', targets: ['codex'], homeDir });
  writeWorkingHandoff({ vaultDir, homeDir, project: 'app', device: 'dev', harness: 'cli', objective: 'Init' });
  addTopicEntry({ vaultDir, project: 'app', topic: 'auth', actor: 'cli:test', text: 'Existing auth fact.', timestamp: '2026-01-01T00:00:00Z' });

  const uploads: ArchiveFile[] = [
    {
      path: 'memories.json',
      content: Buffer.from(JSON.stringify([
        { topic: 'auth', content: 'Always rotate signing keys quarterly.', created_at: '2026-02-01T00:00:00Z', tags: ['security'] },
        { topic: 'billing', text: 'Invoices use integer cents.' },
      ])),
    },
    {
      path: 'mcp-memory.jsonl',
      content: Buffer.from([
        JSON.stringify({ type: 'entity', name: 'PostgresDB', entityType: 'database', observations: ['Uses pgvectorless FTS', 'WAL archiving enabled'] }),
        JSON.stringify({ type: 'relation', from: 'App', to: 'PostgresDB', relationType: 'reads' }),
      ].join('\n')),
    },
    { path: '.windsurfrules', content: Buffer.from('Always use strict TypeScript.') },
    { path: '.windsurf/rules/style.md', content: Buffer.from('---\ntrigger: always_on\n---\nUse LF endings.\n') },
    { path: '.clinerules', content: Buffer.from('Never commit secrets.') },
    { path: '.clinerules/paths.md', content: Buffer.from('---\npaths: src/**\n---\nScope rule.\n') },
    { path: '.agents/rules/testing.md', content: Buffer.from('---\ntrigger: always_on\n---\nRun tests.\n') },
    { path: '.opencode/rules/lint.md', content: Buffer.from('Keep functions small.\n') },
    { path: '.github/agents/reviewer.agent.md', content: Buffer.from('---\nname: reviewer\ndescription: Review diffs\n---\nCheck edge cases.\n') },
    { path: 'bad-memory.jsonl', content: Buffer.from('{not valid json') },
    { path: 'package.json', content: Buffer.from(JSON.stringify({ name: 'some-app', version: '1.0.0' })) },
  ];

  const plan = planImport(vaultDir, { uploads, project: 'app' });
  assert.ok(plan.ignored.includes('package.json'));
  assert.ok(plan.ignored.includes('bad-memory.jsonl'));
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/topics/auth.md')?.action, 'merge');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/topics/billing.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/topics/database.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/rules/windsurfrules.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/rules/style.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/rules/clinerules.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/rules/paths.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/rules/testing.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/rules/lint.md')?.action, 'create');
  assert.equal(plan.rows.find((r) => r.target === 'projects/app/agents/reviewer.md')?.action, 'create');

  // Entity name <private> redaction and secret rejection on foreign JSON imports.
  const secretAndRedactedPlan = planImport(vaultDir, {
    project: 'app',
    uploads: [
      {
        path: 'entities.json',
        content: Buffer.from(JSON.stringify({
          entities: [
            { name: 'Svc <private>hidden</private>\nLine2', entityType: 'service', observations: ['Uses TLS 1.3'] },
            { name: 'LeakSvc', entityType: 'leaks', observations: ['Key sk-1234567890abcdef'] },
          ],
        })),
      },
    ],
  });
  assert.equal(secretAndRedactedPlan.rows.find((r) => r.target === 'projects/app/topics/service.md')?.action, 'create');
  assert.equal(secretAndRedactedPlan.rows.find((r) => r.target === 'projects/app/topics/leaks.md')?.action, 'reject');

  const applied = await applyImport(
    { vaultDir, homeDir, by: 'cli:test', validate: importValidator({ vaultDir, homeDir, project: 'app' }, plan.rows) },
    { uploads, project: 'app' },
  );
  assert.ok(applied.written.includes('projects/app/topics/auth.md'));
  const mem = loadProjectMemory(vaultDir, 'app');
  const auth = mem.topics.find((x) => x.slug === 'auth');
  assert.equal(auth?.entries.length, 2);
  const db = mem.topics.find((x) => x.slug === 'database');
  assert.ok(db?.entries.some((e) => e.text === 'PostgresDB: Uses pgvectorless FTS'));

  // Re-importing the same JSON memories skips cleanly (idempotent union-merge).
  const replan = planImport(vaultDir, { uploads: uploads.slice(0, 2), project: 'app' });
  assert.ok(replan.rows.every((r) => r.action === 'skip'));
});
