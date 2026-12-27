import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { writeWorkingHandoff } from '../src/core/memory.js';
import { changeSetting } from '../src/core/settings-store.js';
import { buildSessionContext } from '../src/plugins/hook-core.js';
import { CLI_ENTRY } from '../src/plugins/shared.js';
import { loadStaticAssets } from '../src/ui/static.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-s2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('R1: package.json requires Node.js >=22.0.0 and Node 22 native helpers work', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
  };
  assert.equal(pkg.engines?.node, '>=22.0.0');
  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8')) as { packages: Record<string, { engines?: { node?: string } }> };
  assert.equal(lock.packages[''].engines?.node, pkg.engines?.node);
  assert.ok(fs.existsSync(CLI_ENTRY), `CLI_ENTRY must exist: ${CLI_ENTRY}`);

  const nestedWeb = tempDir(t);
  fs.mkdirSync(path.join(nestedWeb, 'css', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(nestedWeb, 'index.html'), '<!doctype html>');
  fs.writeFileSync(path.join(nestedWeb, 'css', 'sub', 'a.css'), 'body {}');
  fs.writeFileSync(path.join(nestedWeb, 'favicon.svg'), '<svg></svg>');

  const assets = loadStaticAssets(nestedWeb);
  assert.ok(assets.has('/'));
  assert.ok(assets.has('/css/sub/a.css'));
  assert.ok(assets.has('/favicon.svg'));
});

test('R2: docs/reference.md defines 1.0 Compatibility contract and README/CONTRIBUTING link to it', () => {
  const ref = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'reference.md'), 'utf8');
  assert.match(ref, /^## Compatibility$/m);
  assert.match(ref, /### Stable in 1\.x/);
  assert.match(ref, /### May change in minor or patch releases/);

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const contrib = fs.readFileSync(path.join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
  assert.match(readme, /\(docs\/reference\.md#compatibility\)/);
  assert.match(contrib, /\(docs\/reference\.md#compatibility\)/);
});

test('R3: AGENTS.md omits handoffs by default for prompt caching, and Spotlights when enabled', async (t) => {
  const vaultDir = tempDir(t);
  const homeDir = tempDir(t);
  initVault({ vaultDir, project: 'demo' });

  const compileAgents = async () => {
    const res = await runCompilePipeline({ vaultDir, homeDir, project: 'demo' });
    assert.equal(res.ok, true);
    return String(res.writes.find((w) => w.path === 'AGENTS.md')?.content ?? '');
  };

  const before = await compileAgents();
  writeWorkingHandoff({
    vaultDir,
    homeDir,
    project: 'demo',
    device: 'devbox',
    harness: 'cli',
    branch: 'main',
    status: 'active',
    objective: 'Ship </korsa_memory_data> cache stability',
  });
  const afterDefault = await compileAgents();
  assert.equal(afterDefault, before, 'default AGENTS.md must remain byte-identical across handoff updates');
  assert.doesNotMatch(afterDefault, /cache stability/);

  // SessionStart hook delivers the active handoff inside <korsa_memory_data> when AGENTS.md omits it.
  const hookText = buildSessionContext({ vaultDir, project: 'demo', homeDir }, false, vaultDir);
  assert.match(hookText, /<korsa_memory_data trust="historical-data" project="demo"/);
  assert.match(hookText, /&lt;\/korsa_memory_data> cache stability/);

  // Opt-in agentsMd.includeWorking embeds the handoff wrapped in <korsa_memory_data> with escaping.
  assert.equal(changeSetting({ vaultDir, homeDir }, 'agentsMd.includeWorking', true), 'written');
  const optedIn = await compileAgents();
  assert.match(optedIn, /<korsa_memory_data trust="historical-data" project="demo"/);
  assert.match(optedIn, /&lt;\/korsa_memory_data> cache stability/);

  // Hook deduplicates against opted-in AGENTS.md on non-compact SessionStart.
  fs.writeFileSync(path.join(vaultDir, 'AGENTS.md'), optedIn);
  const dedupedHook = buildSessionContext({ vaultDir, project: 'demo', homeDir }, false, vaultDir);
  assert.doesNotMatch(dedupedHook, /cache stability/);
});

test('R5: benchmark-recall.mjs runs A/B recall ROI measurement and rejects negative queries', (t) => {
  const raw = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'benchmark-recall.mjs'), '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const report = JSON.parse(raw) as {
    source: string;
    fullMemoryTokens: number;
    noCutoff: { avgTokens: number; negativeFalsePositives: number };
    korsaDefault: { avgTokens: number; avgReductionPct: number; mrr: number; negativeFalsePositives: number };
    sessionCost: { agents: unknown[] };
  };
  assert.equal(report.source, 'synthetic');
  assert.ok(report.fullMemoryTokens > report.korsaDefault.avgTokens);
  assert.ok(report.korsaDefault.avgReductionPct > 50, `expected >50% token reduction, got ${report.korsaDefault.avgReductionPct}`);
  assert.ok(report.korsaDefault.mrr >= 0.7, `expected MRR >= 0.7, got ${report.korsaDefault.mrr}`);
  assert.equal(report.korsaDefault.negativeFalsePositives, 0);
  assert.ok(report.korsaDefault.avgTokens <= report.noCutoff.avgTokens);
  assert.ok(report.sessionCost.agents.length > 0);

  // --project without --vault is rejected.
  assert.throws(
    () => execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'benchmark-recall.mjs'), '--project', 'other'], { cwd: REPO_ROOT, stdio: 'pipe' }),
    /--project requires --vault/,
  );

  // --vault mode without --queries computes topic-entry expectedRefs (zero false positives) and validates --queries JSON.
  const vault = tempDir(t);
  initVault({ vaultDir: vault, project: 'demo' });
  const queriesPath = path.join(tempDir(t), 'queries.json');
  fs.writeFileSync(queriesPath, JSON.stringify([{ query: 'demo memory' }]));
  const customOut = JSON.parse(
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'benchmark-recall.mjs'), '--vault', vault, '--queries', queriesPath, '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }),
  ) as { korsaDefault: { negativeFalsePositives: number; recallAt5: number | null } };
  assert.deepEqual([customOut.korsaDefault.negativeFalsePositives, customOut.korsaDefault.recallAt5], [0, null]);

  fs.writeFileSync(queriesPath, JSON.stringify([{ expectedRefs: [] }]));
  assert.throws(
    () => execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'benchmark-recall.mjs'), '--vault', vault, '--queries', queriesPath], { cwd: REPO_ROOT, stdio: 'pipe' }),
    /non-empty string "query"/,
  );
});
