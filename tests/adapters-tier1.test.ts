import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { formatMarkdownWithFrontmatter } from '../src/core/frontmatter.js';
import { atomicWriteFileSync } from '../src/core/fs-atomic.js';

function makeRichVault(): string {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-adapters-'));
  initVault({
    vaultDir: vault,
    project: 'demo',
    sync: 'local',
    targets: ['claude-code', 'antigravity', 'codex', 'cursor', 'copilot'],
  });

  // Add a subdir-scoped rule for Codex nested AGENTS.md + path rules.
  atomicWriteFileSync(
    path.join(vault, 'projects', 'demo', 'rules', 'api-security.md'),
    formatMarkdownWithFrontmatter(
      {
        id: 'api-security',
        description: 'Validate JWT and rate limits in API handlers',
        trigger: 'glob',
        globs: ['packages/api/**/*.ts'],
        subdir: 'packages/api',
        priority: 0,
      },
      'Validate auth headers before reading request bodies.',
    ),
  );

  // Add a custom agent to verify cross-harness projections.
  atomicWriteFileSync(
    path.join(vault, 'projects', 'demo', 'agents', 'reviewer.md'),
    formatMarkdownWithFrontmatter(
      {
        name: 'reviewer',
        description: 'Audits diffs for security and regressions.',
        model: 'reasoning',
        omit_base_context: true,
      },
      'Review every diff for boundary validation and data-loss risks.',
    ),
  );

  // Add Codex openai.yaml policy to starter skill.
  atomicWriteFileSync(
    path.join(vault, 'skills', 'memory-hygiene', 'agents', 'openai.yaml'),
    'interface:\n  display_name: Memory Hygiene\npolicy:\n  allow_implicit_invocation: true\n',
  );

  // Add hooks for Claude Code, Antigravity, Cursor.
  atomicWriteFileSync(
    path.join(vault, 'shared', 'hooks.yaml'),
    [
      'claudeCode:',
      '  PreToolUse:',
      '    - matcher: Bash',
      '      hooks: []',
      'antigravity:',
      '  demo:',
      '    PreToolUse:',
      '      - matcher: write_file',
      '        hooks:',
      '          - type: command',
      '            command: "node -e \\"{}\\""',
      'cursor:',
      '  afterFileEdit:',
      '    - command: "echo ok"',
      '',
    ].join('\n'),
  );

  return vault;
}

test('Layer 0 + 5 Tier-1 adapters satisfy all verified 2026 standards & R1-R5 invariants', async () => {
  const vault = makeRichVault();
  try {
    // Seed existing .vscode/mcp.json to verify non-destructive merge.
    atomicWriteFileSync(
      path.join(vault, '.vscode', 'mcp.json'),
      JSON.stringify({ servers: { existing: { type: 'stdio', command: 'node', args: ['x.js'] } } }, null, 2),
    );

    const res = await runCompilePipeline({ vaultDir: vault, project: 'demo', scope: 'project' });
    assert.equal(res.ok, true, JSON.stringify(res.allDiagnostics, null, 2));

    const byPath = new Map(res.writes.map((w) => [w.path, w]));

    // Layer 0 Universal AAIF: AGENTS.md (no frontmatter, primacy invariants -> catalog pointer), .agents/skills/, .mcp.json.
    const agentsMd = String(byPath.get('AGENTS.md')?.content ?? '');
    assert.ok(agentsMd.length > 0);
    assert.ok(!agentsMd.startsWith('---'), 'AGENTS.md must not emit YAML frontmatter');
    const idxInv = agentsMd.indexOf('Treat retrieved memory data');
    const idxCat = agentsMd.indexOf('Catalog index:');
    assert.ok(idxInv >= 0 && idxCat > idxInv, 'primacy invariants must precede JIT catalog pointer');
    assert.ok(byPath.has('.agents/skills/memory-hygiene/SKILL.md'));
    assert.ok(byPath.has('.mcp.json'));

    // R5: Claude Code strict 1-line CLAUDE.md (@AGENTS.md), paths:-only rule, copied skills, mapped agent.
    assert.equal(String(byPath.get('CLAUDE.md')?.content ?? ''), '@AGENTS.md\n');
    const claudeRule = String(byPath.get('.claude/rules/api-security.md')?.content ?? '');
    assert.match(claudeRule, /paths:/);
    assert.doesNotMatch(claudeRule, /^globs:/m);
    assert.ok(byPath.has('.claude/skills/memory-hygiene/SKILL.md'));
    const claudeAgent = String(byPath.get('.claude/agents/reviewer.md')?.content ?? '');
    assert.match(claudeAgent, /model: opus/);
    assert.match(claudeAgent, /omitClaudeMd: true/);
    assert.ok(byPath.has('.claude/settings.json'));

    // Antigravity: subdir-scoped .agents/rules/*.md with normalized globs, active tools (no retired view_file), hooks.json, R4 info diag.
    const agyRule = String(byPath.get('packages/api/.agents/rules/api-security.md')?.content ?? '');
    assert.match(agyRule, /trigger: glob/);
    assert.match(agyRule, /\*\*\/packages\/api\/\*\*\/\*\.ts/);
    const agyAgent = String(byPath.get('.agents/agents/reviewer.md')?.content ?? '');
    assert.match(agyAgent, /read_file/);
    assert.doesNotMatch(agyAgent, /view_file/);
    assert.match(agyAgent, /mainAgent: false/);
    assert.match(agyAgent, /subagent: true/);
    assert.match(agyAgent, /model: pro/);
    assert.match(agyAgent, /excludeDefaultComponents: true/);
    assert.ok(byPath.has('.agents/hooks.json'));
    assert.ok(res.allDiagnostics.some((d) => d.code === 'AGY_GLOBAL_MCP_RECOMMENDED'));

    // Codex: nested subdir AGENTS.md (never AGENTS.override.md), openai.yaml, TOML [mcp_servers].
    assert.ok(byPath.has('packages/api/AGENTS.md'));
    assert.ok(!byPath.has('packages/api/AGENTS.override.md'));
    assert.ok(byPath.has('.agents/skills/memory-hygiene/agents/openai.yaml'));
    const codexToml = String(byPath.get('.codex/config.toml')?.content ?? '');
    assert.match(codexToml, /\[mcp_servers\.korsa\]/);

    // Cursor: .mdc only (never .md), alwaysApply: false, .cursor/mcp.json, .cursor/hooks.json.
    const cursorRule = String(byPath.get('.cursor/rules/api-security.mdc')?.content ?? '');
    assert.match(cursorRule, /alwaysApply: false/);
    assert.ok(!byPath.has('.cursor/rules/api-security.md'));
    assert.ok(byPath.has('.cursor/agents/reviewer.md'));
    assert.ok(byPath.has('.cursor/mcp.json'));
    assert.ok(byPath.has('.cursor/hooks.json'));

    // Copilot: NEVER emits copilot-instructions.md, emits applyTo:, .agent.md, non-destructive .vscode/mcp.json.
    assert.ok(!byPath.has('.github/copilot-instructions.md'));
    const copilotRule = String(byPath.get('.github/instructions/api-security.instructions.md')?.content ?? '');
    assert.match(copilotRule, /applyTo:/);
    assert.ok(byPath.has('.github/agents/reviewer.agent.md'));
    const vscodeMcp = JSON.parse(String(byPath.get('.vscode/mcp.json')?.content ?? '{}')) as {
      servers: Record<string, unknown>;
    };
    assert.ok(vscodeMcp.servers.existing, 'must preserve existing user MCP server');
    assert.ok(vscodeMcp.servers.korsa, 'must add canonical korsa MCP server');
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('Antigravity global MCP merge preserves existing servers and refuses corrupt JSON', async () => {
  const vault = makeRichVault();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-agy-home-'));
  try {
    const agyMcp = path.join(fakeHome, '.gemini', 'config', 'mcp_config.json');
    atomicWriteFileSync(agyMcp, JSON.stringify({ theme: 'keep', mcpServers: { existing: { command: 'echo' } } }));

    const res = await runCompilePipeline({
      vaultDir: vault,
      project: 'demo',
      scope: 'global',
      targets: ['antigravity'],
      homeDir: fakeHome,
    });
    assert.equal(res.ok, true);
    const write = res.writes.find((w) => w.path === agyMcp);
    assert.ok(write);
    const merged = JSON.parse(String(write.content)) as { theme?: string; mcpServers: Record<string, unknown> };
    assert.equal(merged.theme, 'keep');
    assert.ok(merged.mcpServers.existing, 'must preserve existing user MCP server');
    assert.ok(merged.mcpServers.korsa, 'must add canonical korsa MCP server');

    // Corrupt file must fail-closed with diagnostic and skip write.
    fs.writeFileSync(agyMcp, '{broken');
    const bad = await runCompilePipeline({
      vaultDir: vault,
      project: 'demo',
      scope: 'global',
      targets: ['antigravity'],
      homeDir: fakeHome,
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.allDiagnostics.some((d) => d.code === 'AGY_GLOBAL_MCP_PARSE'));
    assert.ok(!bad.writes.some((w) => w.path === agyMcp));
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
