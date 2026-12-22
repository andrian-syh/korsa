import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { countExpandedGlobs } from '../src/adapters/claude-code.js';
import { syncClaudeNativeMemoryPointer } from '../src/adapters/claude-native-memory.js';
import { buildClaudeCodePlugin, evaluateClaudeHook } from '../src/plugins/claude-code.js';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { connectHarnessMcp } from '../src/cli/connect.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { countLines, enforceBudgets } from '../src/core/budget.js';
import { defaultVaultConfig } from '../src/core/config.js';
import { formatMarkdownWithFrontmatter } from '../src/core/frontmatter.js';
import { atomicWriteFileSync } from '../src/core/fs-atomic.js';
import { loadCanonicalIR } from '../src/core/loader.js';
import { writeWorkingHandoff } from '../src/core/memory.js';
import type { PlannedWrite } from '../src/core/types.js';

test('Brace-aware globs, non-destructive settings/MCP merges, and --global scope isolation work cleanly', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-cc-m1-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-cc-home-'));
  const customConfigDir = path.join(home, 'custom-claude-dir');
  const prevCfgEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = customConfigDir;

  try {
    initVault({ vaultDir: vault, project: 'demo', sync: 'local', targets: ['claude-code'] });

    // 1. String globs with {a,b} braces must not split on internal comma.
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'rules', 'ts-rules.md'),
      [
        '---',
        'id: ts-rules',
        'description: TypeScript rules',
        'trigger: glob',
        'globs: "src/**/*.{ts,tsx}, tests/*.{js,ts}"',
        '---',
        'Use strict TS.',
        '',
      ].join('\n'),
    );

    // Shared vs private items for --global scope isolation check.
    atomicWriteFileSync(
      path.join(vault, 'shared', 'rules', 'global-style.md'),
      formatMarkdownWithFrontmatter(
        { id: 'global-style', description: 'Shared rule', trigger: 'glob', globs: ['**/*.md'] },
        'Global shared style.',
      ),
    );
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'agents', 'private-helper.md'),
      formatMarkdownWithFrontmatter(
        {
          name: 'private-helper',
          description: 'Project-private helper',
          tools: ['read_file', 'run_command', 'edit_file'],
          model: 'balanced',
          effort: 'low',
          maxTurns: 8,
          disallowedTools: ['write_file'],
          isolation: 'worktree',
        },
        'Private agent body.',
      ),
    );

    // Shared + project hooks deep-merge cleanly with pre-existing .claude/settings.json user hooks.
    atomicWriteFileSync(
      path.join(vault, 'shared', 'hooks.yaml'),
      'claudeCode:\n  SessionStart:\n    - matcher: startup\n      hooks: []\n',
    );
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'hooks.yaml'),
      'claudeCode:\n  PreToolUse:\n    - matcher: Write\n      hooks: []\n',
    );
    atomicWriteFileSync(
      path.join(vault, '.claude', 'settings.json'),
      JSON.stringify({
        userSetting: true,
        hooks: {
          SessionStart: [{ matcher: 'user-custom', hooks: [{ type: 'command', command: 'echo user' }] }],
        },
      }),
    );

    // Pre-existing .mcp.json preserves user servers on merge.
    atomicWriteFileSync(
      path.join(vault, '.mcp.json'),
      JSON.stringify({ mcpServers: { existingLocal: { type: 'stdio', command: 'echo' } } }),
    );

    const ir = loadCanonicalIR({ vaultDir: vault, project: 'demo' });
    const tsRule = ir.rules.find((r) => r.id === 'ts-rules');
    assert.deepEqual(tsRule?.globs, ['src/**/*.{ts,tsx}', 'tests/*.{js,ts}']);

    const projRes = await runCompilePipeline({
      vaultDir: vault,
      project: 'demo',
      scope: 'project',
      targets: ['claude-code'],
      homeDir: home,
    });
    assert.equal(projRes.ok, true, JSON.stringify(projRes.allDiagnostics));
    const projMap = new Map(projRes.writes.map((w) => [w.path, w]));

    const settings = JSON.parse(String(projMap.get('.claude/settings.json')?.content ?? '{}')) as {
      userSetting?: boolean;
      hooks?: { SessionStart?: Array<{ matcher?: string }>; PreToolUse?: unknown[] };
    };
    assert.equal(settings.userSetting, true);
    assert.equal(settings.hooks?.SessionStart?.length, 2, 'must preserve user SessionStart hook alongside shared hook');
    assert.equal(settings.hooks?.PreToolUse?.length, 1);

    const mcpJson = JSON.parse(String(projMap.get('.mcp.json')?.content ?? '{}')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(mcpJson.mcpServers.existingLocal);
    assert.ok(mcpJson.mcpServers.korsa);

    const agentContent = String(projMap.get('.claude/agents/private-helper.md')?.content ?? '');
    assert.match(agentContent, /tools: Read, Bash, Edit/);
    assert.match(agentContent, /disallowedTools: Write/);
    assert.match(agentContent, /model: sonnet/);
    assert.match(agentContent, /effort: low/);
    assert.match(agentContent, /maxTurns: 8/);
    assert.match(agentContent, /isolation: worktree/);

    // Global scope honors CLAUDE_CONFIG_DIR and excludes private rules, agents, and project hooks.
    const globalRes = await runCompilePipeline({
      vaultDir: vault,
      project: 'demo',
      scope: 'global',
      targets: ['claude-code'],
      homeDir: home,
    });
    const globalPaths = new Set(globalRes.writes.map((w) => w.path));
    assert.ok(globalPaths.has(path.join(customConfigDir, 'CLAUDE.md')));
    assert.ok(globalPaths.has(path.join(customConfigDir, 'rules', 'global-style.md')));
    assert.ok(!globalPaths.has(path.join(customConfigDir, 'rules', 'ts-rules.md')), 'private rule must not leak to global');
    assert.ok(!globalPaths.has(path.join(customConfigDir, 'agents', 'private-helper.md')), 'private agent must not leak to global');
  } finally {
    if (prevCfgEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfgEnv;
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Claude adapter resolves skill {{include}}, validates built-in agent & synthetic rule-* limits, and filters korsa_app_* MCP tools', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-cc-skills-'));
  try {
    initVault({ vaultDir: vault, project: 'demo', sync: 'local', targets: ['claude-code'] });

    // Included fragment inside skill + array allowed-tools + Claude fields.
    atomicWriteFileSync(path.join(vault, 'shared', 'step.md'), 'Resolved included checklist line.');
    atomicWriteFileSync(
      path.join(vault, 'skills', 'deep-audit', 'SKILL.md'),
      formatMarkdownWithFrontmatter(
        {
          name: 'deep-audit',
          description: 'Audits vault security',
          'allowed-tools': ['Read', 'Grep'],
          context: 'fork',
          agent: 'Explore',
          effort: 'medium',
          'user-invocable': true,
          harnesses: ['claude-code'],
          codex_policy: { policy: { allow_implicit_invocation: false } },
        },
        'Check {{include: ../../shared/step.md}}',
      ),
    );

    // model_decision rule -> synthetic skill with user-invocable: false.
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'rules', 'on-demand.md'),
      formatMarkdownWithFrontmatter(
        { id: 'on-demand', description: 'Apply when asked about auth', trigger: 'model_decision' },
        'On-demand guidance.',
      ),
    );

    // Colliding built-in Claude agent name -> CLAUDE_RESERVED_AGENT_NAME error.
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'agents', 'explore.md'),
      formatMarkdownWithFrontmatter({ name: 'explore', description: 'Collides with built-in Explore' }, 'body'),
    );

    const compiled = await runCompilePipeline({ vaultDir: vault, project: 'demo', targets: ['claude-code'] });
    assert.ok(compiled.allDiagnostics.some((d) => d.code === 'CLAUDE_RESERVED_AGENT_NAME'));

    const byPath = new Map(compiled.writes.map((w) => [w.path, w]));
    const skillOut = String(byPath.get('.claude/skills/deep-audit/SKILL.md')?.content ?? '');
    assert.match(skillOut, /Resolved included checklist line\./);
    assert.doesNotMatch(skillOut, /\{\{include:/);
    assert.doesNotMatch(skillOut, /codex_policy/);
    assert.doesNotMatch(skillOut, /^harnesses:/m);
    assert.match(skillOut, /context: fork/);
    assert.match(skillOut, /allowed-tools: Read, Grep/);

    const synthRule = String(byPath.get('.claude/skills/rule-on-demand/SKILL.md')?.content ?? '');
    assert.match(synthRule, /user-invocable: false/);

    // MCP filtering: claude-code receives 7 tools (0 korsa_app_* tools); antigravity receives 13.
    const ccTools = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { vaultDir: vault, project: 'demo', device: 'dev', harness: 'claude-code' },
    );
    const ccToolList = (ccTools?.result as { tools: Array<{ name: string }> }).tools;
    assert.equal(ccToolList.length, 7);
    assert.ok(!ccToolList.some((t) => t.name.startsWith('korsa_app_')));

    const agyTools = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { vaultDir: vault, project: 'demo', device: 'dev', harness: 'antigravity' },
    );
    assert.equal(((agyTools?.result as { tools: unknown[] }).tools ?? []).length, 13);
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('Budget engine fixes countLines, brace-expanded paths cap, skill desc dedup, and unconditional rule cap', () => {
  assert.equal(countLines('line1\nline2\n'), 2);
  assert.equal(countLines(''), 0);
  assert.equal(countExpandedGlobs(['src/**/*.{a,b,c}/{1,2}.ts']), 6);

  const cfg = defaultVaultConfig({ targets: ['claude-code'] });
  const bigRule: PlannedWrite = {
    path: '.claude/rules/huge.md',
    scope: 'project',
    harness: 'claude-code',
    kind: 'always_on',
    content: Array.from({ length: 205 }, (_, i) => `- line ${i}`).join('\n') + '\n',
    metadata: { isUnconditionalClaudeRule: true },
  };
  const braceRule: PlannedWrite = {
    path: '.claude/rules/braces.md',
    scope: 'project',
    harness: 'claude-code',
    kind: 'rule',
    content: 'ok',
    metadata: { globsCount: 1, expandedGlobsCount: 1200 },
  };
  // Manual skill (disableModelInvocation: true) over 1536 chars should NOT fail CLAUDE_SKILL_DESC_EXCEEDED.
  const manualSkill: PlannedWrite = {
    path: '.claude/skills/manual-one/SKILL.md',
    scope: 'project',
    harness: 'claude-code',
    kind: 'skill',
    content: 'ok',
    metadata: { name: 'manual-one', description: 'x'.repeat(1600), disableModelInvocation: true },
  };

  const r = enforceBudgets([bigRule, braceRule, manualSkill], cfg);
  assert.equal(r.report.ok, false);
  assert.ok(r.report.diagnostics.some((d) => d.code === 'CLAUDE_MEMORY_BUDGET_EXCEEDED'));
  assert.ok(r.report.diagnostics.some((d) => d.code === 'CLAUDE_RULE_GLOBS_EXCEEDED'));
  assert.ok(!r.report.diagnostics.some((d) => d.code === 'CLAUDE_SKILL_DESC_EXCEEDED'));
});

test('Zero-bin native Claude plugin bundle, fast hooks, and non-destructive MEMORY.md pointer work cleanly', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-cc-plug-v-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-cc-plug-h-'));
  try {
    initVault({ vaultDir: vault, project: 'demo', sync: 'local' });
    writeWorkingHandoff({
      vaultDir: vault,
      project: 'demo',
      device: 'devbox',
      harness: 'claude-code',
      branch: 'main',
      objective: 'Ship native Claude Code plugin bundle',
    });

    const conn = connectHarnessMcp({ harness: 'claude-code', vaultDir: vault, project: 'demo', homeDir: home, plugin: true });
    assert.equal(conn.harness, 'claude-code-plugin');
    const plugDir = conn.configPath;

    // Must never have top-level bin/ (rejected by claude.ai & Cowork).
    assert.ok(!fs.existsSync(path.join(plugDir, 'bin')), 'plugin must NEVER contain top-level bin/');
    assert.ok(fs.existsSync(path.join(plugDir, 'scripts', 'korsa-mcp.mjs')));
    assert.ok(fs.existsSync(path.join(plugDir, 'scripts', 'korsa-hook.mjs')));

    const pluginJson = JSON.parse(fs.readFileSync(path.join(plugDir, '.claude-plugin', 'plugin.json'), 'utf8')) as {
      mcpServers?: unknown;
      userConfig?: { stopNudge?: { enum?: unknown; default?: boolean } };
    };
    assert.equal(pluginJson.mcpServers, undefined, 'mcpServers belongs in .mcp.json, not plugin.json');
    assert.equal(pluginJson.userConfig?.stopNudge?.default, false);
    assert.equal(pluginJson.userConfig?.stopNudge?.enum, undefined);

    const hooksJson = JSON.parse(fs.readFileSync(path.join(plugDir, 'hooks', 'hooks.json'), 'utf8')) as {
      hooks?: Record<string, unknown>;
    };
    assert.ok(hooksJson.hooks?.SessionStart);
    assert.ok(hooksJson.hooks?.PreToolUse);
    assert.ok(fs.existsSync(path.join(plugDir, 'skills', 'korsa-audit', 'SKILL.md')));
    assert.match(fs.readFileSync(path.join(plugDir, 'skills', 'korsa-audit', 'SKILL.md'), 'utf8'), /context: fork/);
    assert.match(fs.readFileSync(path.join(plugDir, 'agents', 'korsa-curator.md'), 'utf8'), /omitClaudeMd: true/);

    // Second build skips unchanged files.
    const second = buildClaudeCodePlugin({ vaultDir: vault, project: 'demo', homeDir: home });
    assert.equal(second.written.length, 0);

    // SessionStart dedups against AGENTS.md when summary is already present, and emits on compact.
    atomicWriteFileSync(path.join(vault, 'AGENTS.md'), '- [devbox | main] Ship native Claude Code plugin bundle\n');
    assert.equal(
      evaluateClaudeHook('SessionStart', { source: 'startup' }, { vaultDir: vault, project: 'demo', homeDir: home }),
      null,
    );
    const onCompact = evaluateClaudeHook(
      'SessionStart',
      { source: 'compact' },
      { vaultDir: vault, project: 'demo', homeDir: home },
    ) as { hookSpecificOutput?: { additionalContext?: string } };
    assert.match(onCompact.hookSpecificOutput?.additionalContext ?? '', /Ship native Claude Code plugin bundle/);

    // PreToolUse blocks literal secret in Plane A via permissionDecision: deny, skips outside Plane A.
    const fakeKey = ['sk-proj-', '1234567890abcdefghijklmnop'].join('');
    const denied = evaluateClaudeHook(
      'PreToolUse',
      { tool_name: 'Write', tool_input: { file_path: path.join(vault, 'core', 'profile.md'), content: fakeKey } },
      { vaultDir: vault, project: 'demo', homeDir: home },
    ) as { hookSpecificOutput?: { permissionDecision?: string } };
    assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(
      evaluateClaudeHook(
        'PreToolUse',
        { tool_name: 'Write', tool_input: { file_path: path.join(vault, 'src', 'app.ts'), content: fakeKey } },
        { vaultDir: vault, project: 'demo', homeDir: home },
      ),
      null,
    );

    // Stop hook disabled by default, obeys stop_hook_active, fires once per session when opted-in.
    assert.equal(evaluateClaudeHook('Stop', { session_id: 's1' }, { vaultDir: vault, project: 'demo', homeDir: home }), null);
    assert.equal(
      evaluateClaudeHook(
        'Stop',
        { session_id: 's1', stop_hook_active: true },
        { vaultDir: vault, project: 'demo', homeDir: home, stopNudge: true },
      ),
      null,
    );
    const stopRes = evaluateClaudeHook(
      'Stop',
      { session_id: 's1' },
      { vaultDir: vault, project: 'demo', homeDir: home, stopNudge: true, pluginDataDir: path.join(home, 'pdata') },
    ) as { decision?: string };
    assert.equal(stopRes.decision, 'block');
    assert.equal(
      evaluateClaudeHook(
        'Stop',
        { session_id: 's1' },
        { vaultDir: vault, project: 'demo', homeDir: home, stopNudge: true, pluginDataDir: path.join(home, 'pdata') },
      ),
      null,
    );

    // Non-destructive MEMORY.md pointer preserves user lines & respects CLAUDE_CODE_DISABLE_AUTO_MEMORY.
    const encoded = path.resolve(vault).replace(/[^A-Za-z0-9]/g, '-');
    const memPath = path.join(home, '.claude', 'projects', encoded, 'memory', 'MEMORY.md');
    atomicWriteFileSync(memPath, '# My Notes\n\n- User custom note here.\n');

    const p1 = syncClaudeNativeMemoryPointer({ workspaceDir: vault, vaultDir: vault, project: 'demo', homeDir: home, env: {} });
    assert.equal(p1.status, 'written');
    const afterMem = fs.readFileSync(memPath, 'utf8');
    assert.match(afterMem, /- User custom note here\./);
    assert.match(afterMem, /korsa:memory-pointer:start/);

    const p2 = syncClaudeNativeMemoryPointer({ workspaceDir: vault, vaultDir: vault, project: 'demo', homeDir: home, env: {} });
    assert.equal(p2.status, 'skipped');

    const disabled = syncClaudeNativeMemoryPointer({
      workspaceDir: vault,
      vaultDir: vault,
      project: 'demo',
      homeDir: home,
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    });
    assert.equal(disabled.status, 'disabled');
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
