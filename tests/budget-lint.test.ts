import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { enforceBudgets } from '../src/core/budget.js';
import { defaultVaultConfig } from '../src/core/config.js';
import { formatMarkdownWithFrontmatter } from '../src/core/frontmatter.js';
import { atomicWriteFileSync } from '../src/core/fs-atomic.js';
import { lintVault } from '../src/core/lint.js';
import { loadCanonicalIR } from '../src/core/loader.js';
import { writeWorkingHandoff } from '../src/core/memory.js';
import type { PlannedWrite } from '../src/core/types.js';

test('Budget engine enforces R2 AGENTS.md caps, Codex 32 KiB chain, and Antigravity deterministic auto-demotion', () => {
  const cfg = defaultVaultConfig({ targets: ['claude-code', 'antigravity', 'codex', 'cursor', 'copilot'] });

  // 1. Root AGENTS.md exceeding 180 lines -> hard error.
  const hugeAgents: PlannedWrite = {
    path: 'AGENTS.md',
    scope: 'project',
    harness: 'universal',
    kind: 'always_on',
    content: Array.from({ length: 190 }, (_, i) => `- rule line ${i}`).join('\n'),
    metadata: { isAgentsMd: true },
  };
  const r1 = enforceBudgets([hugeAgents], cfg);
  assert.equal(r1.report.ok, false);
  assert.ok(r1.report.diagnostics.some((d) => d.code === 'AGENTS_MD_BUDGET_EXCEEDED'));

  // 2. Codex cumulative nested AGENTS.md chain > 32 KiB -> hard error.
  const bigChunk = 'x'.repeat(18_000);
  const r2 = enforceBudgets(
    [
      { path: 'AGENTS.md', scope: 'project', harness: 'universal', kind: 'always_on', content: 'root', metadata: { isAgentsMd: true } },
      { path: 'packages/AGENTS.md', scope: 'project', harness: 'codex', kind: 'rule', subdir: 'packages', content: bigChunk },
      { path: 'packages/api/AGENTS.md', scope: 'project', harness: 'codex', kind: 'rule', subdir: 'packages/api', content: bigChunk },
    ],
    cfg,
  );
  assert.equal(r2.report.ok, false);
  assert.ok(r2.report.diagnostics.some((d) => d.code === 'CODEX_CHAIN_BYTES_EXCEEDED'));

  // 3. An Antigravity rule over 24 KB is an error at every priority: moving it on demand would lose its text.
  const hugeAgyRule: PlannedWrite = {
    path: '.agents/rules/heavy.md',
    scope: 'project',
    harness: 'antigravity',
    kind: 'always_on',
    priority: 2,
    ruleId: 'heavy',
    description: 'Heavy style guide',
    content: 'a'.repeat(25_000),
    metadata: { demotable: true },
  };
  const r3 = enforceBudgets([hugeAgyRule], cfg);
  assert.equal(r3.report.ok, false);
  assert.equal(r3.writes[0].content, hugeAgyRule.content);
  const p0Huge: PlannedWrite = {
    ...hugeAgyRule,
    path: '.agents/rules/p0-critical.md',
    priority: 0,
    metadata: { demotable: false },
  };
  const r4 = enforceBudgets([p0Huge], cfg);
  assert.equal(r4.report.ok, false);
  assert.ok(r4.report.diagnostics.some((d) => d.code === 'AGY_FILE_BYTES_EXCEEDED'));
});

test('lintVault catches device paths, deep skill references, and stale working handoffs', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-lint-'));
  try {
    initVault({ vaultDir: vault, project: 'demo' });

    // Machine-specific Windows path in rule.
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'rules', 'bad-path.md'),
      formatMarkdownWithFrontmatter(
        { id: 'bad-path', description: 'demo', trigger: 'glob', globs: ['src/**'] },
        'Read config from C:\\Users\\alice\\secret.json.',
      ),
    );

    // Skill reference nested > 1 level deep.
    atomicWriteFileSync(
      path.join(vault, 'skills', 'memory-hygiene', 'references', 'deep', 'nested.md'),
      '# Deep reference\n',
    );

    // Stale working handoff (> 14 days old).
    writeWorkingHandoff({
      vaultDir: vault,
      homeDir: vault,
      project: 'demo',
      device: 'old-laptop',
      harness: 'codex',
      objective: 'Stale task',
      updatedAt: '2026-01-01T00:00:00Z',
    });

    // Dangling typed link & broken citation -> LINK_UNRESOLVED.
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'rules', 'broken-links.md'),
      formatMarkdownWithFrontmatter(
        { id: 'broken-links', description: 'demo', trigger: 'glob', globs: ['src/**'] },
        'See rule `nonexistent-rule` and `missing-topic#abcdef`.',
      ),
    );

    // Core invariants > 4,000 bytes -> CORE_MEMORY_OVER_BUDGET.
    atomicWriteFileSync(
      path.join(vault, 'core', 'invariants.md'),
      `---\nid: core-invariants\n---\n\n${'- invariant line\n'.repeat(260)}`,
    );

    const ir = loadCanonicalIR({ vaultDir: vault, project: 'demo' });
    const diags = lintVault(ir, new Date('2026-06-01T00:00:00Z'));
    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has('DEVICE_PATH'));
    assert.ok(codes.has('SKILL_RESOURCE_DEPTH'));
    assert.ok(codes.has('WORKING_HANDOFF_STALE'));
    assert.ok(codes.has('LINK_UNRESOLVED'));
    assert.ok(codes.has('CORE_MEMORY_OVER_BUDGET'));
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('A new vault has no broken links', (t) => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-new-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  initVault({ vaultDir: vault, project: 'demo' });
  assert.deepEqual(lintVault(loadCanonicalIR({ vaultDir: vault, project: 'demo' })).filter((d) => d.code === 'LINK_UNRESOLVED'), []);
});
