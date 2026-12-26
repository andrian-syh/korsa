import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { measureSession } from '../src/cli/session-cost.js';
import { buildLinkGraph, connectionsOf, countNamedLinks } from '../src/core/links.js';
import { addTopicEntry, createDecision, loadProjectMemory } from '../src/core/memory.js';
import { buildRecallUnits, recall } from '../src/core/recall.js';

function vault(t: TestContext) {
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-ln-'));
  t.after(() => fs.rmSync(vaultDir, { recursive: true, force: true }));
  initVault({ vaultDir, project: 'demo' });
  const fact = (topic: string, text: string, more = {}) => (addTopicEntry({ vaultDir, project: 'demo', topic, text, actor: 'a:b', ...more }) as { id: string }).id;
  const decide = (slug: string, more = {}) => createDecision({ vaultDir, project: 'demo', slug, title: slug, summary: 's', context: 'c', decision: 'd', actor: 'a:b', ...more });
  return { vaultDir, fact, decide, graph: () => buildLinkGraph(vaultDir, loadProjectMemory(vaultDir, 'demo')) };
}

test('Connections come from the references that stand in the text', (t) => {
  const { vaultDir, fact, decide, graph } = vault(t);
  decide('storage');
  decide('database', { supersedes: ['0001-storage'] });
  fs.mkdirSync(path.join(vaultDir, 'projects/demo/research'), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, 'projects/demo/research/db.md'), '# Which database\n\nLeads to 0002-database.\n');
  const first = fact('auth', 'Tokens live in `src/auth/token.ts`.');
  const second = fact('auth', `See auth#${first}, 0002-database, \`projects/demo/research/db.md\`, and skill \`memory-hygiene\`; also \`src/auth/token.ts\`.`);
  fact('other', 'An id such as 1999-gone or other#ffffff leads nowhere.');

  const show = (ref: string) => connectionsOf(graph(), ref)!.connections.map((c) => `${c.kind} ${c.direction} ${c.node.ref}`);
  assert.deepEqual(show(`auth#${second}`).sort(), [
    'names out decision:0002-database', `names out auth#${first}`, 'names out file:skills/memory-hygiene/SKILL.md', 'names out file:projects/demo/research/db.md', 'names out code:src/auth/token.ts',
    'holds in topic:auth',
  ].sort());
  assert.ok(show(`auth#${first}`).includes(`names in auth#${second}`));
  assert.deepEqual(show('code:src/auth/token.ts').sort(), [`names in auth#${first}`, `names in auth#${second}`].sort(), 'code leads to every fact about it');
  assert.ok(show('decision:0002-database').includes('replaces out decision:0001-storage'));
  assert.ok(show('decision:0001-storage').includes('replaces in decision:0002-database'));
  assert.ok(!show('project:demo').includes('holds out decision:0001-storage'), 'a replaced decision is reached only through the new one');
  assert.equal(countNamedLinks(graph()).get(`auth#${second}`), 5);
  assert.equal(countNamedLinks(graph()).get('topic:other'), undefined);
  assert.equal(connectionsOf(graph(), 'auth#ffffff'), null);
  // Files of another project never show up.
  initVault({ vaultDir, project: 'secret' });
  assert.ok([...graph().nodes.values()].every((n) => !n.path?.startsWith('projects/secret/')));
});

test('A search leaves out hits that match only a common word, unless a person asks', (t) => {
  const { vaultDir, fact } = vault(t);
  fact('auth', 'The dashboard access cookie is signed with the device key.');
  for (let i = 0; i < 6; i++) fact('misc', `Access to thing ${i} is described at length in another place that nobody reads any more, number ${i * 7}.`);
  const units = buildRecallUnits(loadProjectMemory(vaultDir, 'demo'));
  assert.equal(recall(units, 'dashboard access cookie').length, 1);
  assert.equal(recall(units, 'dashboard access cookie', { weak: true }).length, 5);
  assert.equal(recall(units, 'access').length, 5, 'equal hits all stay');

  // One entry that matches most words of a long query must not hide the one that answers the rest.
  fact('ops', 'Release checklist: deploy the gateway, rotate the token, check the staging database migration and notify the team.');
  fact('auth', 'Tokens expire after an hour.');
  const found = recall(buildRecallUnits(loadProjectMemory(vaultDir, 'demo')), 'token expiry staging database migration deploy gateway').map((h) => h.text);
  assert.ok(found.includes('Tokens expire after an hour.'), found.join(' | '));
});

test('The session report counts what each agent loads at the start', async (t) => {
  const { vaultDir } = vault(t);
  const { writes, ir } = await runCompilePipeline({ vaultDir, workspaceDir: vaultDir, project: 'demo', refreshCatalog: false });
  const { agents, memory } = measureSession({ vaultDir, homeDir: vaultDir, project: 'demo', targets: ir.config.targets, writes });
  assert.deepEqual(agents.map((a) => a.harness), ir.config.targets);
  for (const a of agents) assert.ok(a.instructions > 0 && a.skills > 0 && a.tools > 0, JSON.stringify(a));
  const of = (name: string) => agents.find((a) => a.harness === name)!;
  // Claude Code looks up the other tools only when it needs them.
  assert.ok(of('claude-code').tools < of('antigravity').tools / 3);
  assert.deepEqual(memory, { all: 0, perSearch: 0 });
});
