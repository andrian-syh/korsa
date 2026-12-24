import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { expandAntigravityGlobs } from '../src/adapters/antigravity.js';
import { buildAntigravityPlugin, evaluateAntigravityHook } from '../src/plugins/antigravity.js';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { connectHarnessMcp } from '../src/cli/connect.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { enforceBudgets } from '../src/core/budget.js';
import { defaultVaultConfig } from '../src/core/config.js';
import { formatMarkdownWithFrontmatter } from '../src/core/frontmatter.js';
import { atomicWriteFileSync } from '../src/core/fs-atomic.js';
import { runCli } from '../src/cli.js';
import { writeWorkingHandoff } from '../src/core/memory.js';
import type { PlannedWrite } from '../src/core/types.js';
import { MCP_APP_MIME, MCP_APP_URI } from '../src/ui/mcp-app.js';

test('expandAntigravityGlobs expands braces and prefixes relative globs for absolute-path matching', () => {
  const out = expandAntigravityGlobs(['src/**/*.{ts,tsx}', '**/already.md', '*.json', './docs/{a,b}.md']);
  assert.deepEqual(out, [
    '**/src/**/*.ts',
    '**/src/**/*.tsx',
    '**/already.md',
    '*.json',
    '**/docs/a.md',
    '**/docs/b.md',
  ]);
});

test('Antigravity adapter guards reserved agent names, validates hooks, and emits global skills/hooks/MCP eager', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-agy-m1-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-agy-home1-'));
  try {
    initVault({ vaultDir: vault, project: 'demo', targets: ['antigravity'] });

    // Reserved built-in agent name must trigger AGY_RESERVED_AGENT_NAME error (shared so --global includes it).
    atomicWriteFileSync(
      path.join(vault, 'shared', 'agents', 'browser.md'),
      formatMarkdownWithFrontmatter({ name: 'browser', description: 'Conflicts with built-in' }, 'body'),
    );

    // Retired hook matcher must emit AGY_HOOK_RETIRED_MATCHER warning.
    atomicWriteFileSync(
      path.join(vault, 'shared', 'hooks.yaml'),
      [
        'antigravity:',
        '  guard:',
        '    PreToolUse:',
        '      - matcher: view_file|Bash',
        '        hooks:',
        '          - type: command',
        '            command: "echo {}"',
        '',
      ].join('\n'),
    );

    const globalRes = await runCompilePipeline({
      vaultDir: vault,
      project: 'demo',
      scope: 'global',
      targets: ['antigravity'],
      homeDir: home,
    });
    assert.ok(globalRes.allDiagnostics.some((d) => d.code === 'AGY_RESERVED_AGENT_NAME'));
    assert.ok(globalRes.allDiagnostics.some((d) => d.code === 'AGY_HOOK_RETIRED_MATCHER'));
    assert.ok(globalRes.writes.some((w) => w.path === path.join(home, '.gemini', 'config', 'hooks.json')));
    assert.ok(
      globalRes.writes.some(
        (w) => w.path === path.join(home, '.gemini', 'config', 'skills', 'memory-hygiene', 'SKILL.md'),
      ),
    );
    const mcpWrite = globalRes.writes.find((w) => w.path === path.join(home, '.gemini', 'config', 'mcp_config.json'));
    assert.ok(mcpWrite);
    const parsedMcp = JSON.parse(String(mcpWrite.content)) as {
      mcpServers: { korsa: { eager?: unknown; tools?: Record<string, { eager?: boolean }> } };
    };
    assert.equal(parsedMcp.mcpServers.korsa.eager, undefined, 'must not emit invalid server-level eager');
    assert.equal(parsedMcp.mcpServers.korsa.tools?.korsa_recall?.eager, true);
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Budget engine preserves rule body on aggregate demotion and separates 24 KB skill preload warn vs 46 KB hard cap', () => {
  const cfg = defaultVaultConfig({ targets: ['antigravity'] });
  cfg.budgets = { antigravityMaxTokens: 500 };
  cfg.globalReserveTokens = 100;

  const p2Rule: PlannedWrite = {
    path: '.agents/rules/style.md',
    scope: 'project',
    harness: 'antigravity',
    kind: 'always_on',
    priority: 2,
    ruleId: 'style',
    description: 'Style rules',
    content: `---\ntrigger: always_on\ndescription: Style rules\n---\n\nKEEP_THIS_BODY\n${'x'.repeat(2000)}\n`,
    metadata: { demotable: true },
  };
  const demotedRes = enforceBudgets([p2Rule], cfg);
  assert.equal(demotedRes.report.ok, true);
  assert.match(String(demotedRes.writes[0].content), /trigger: model_decision/);
  assert.match(String(demotedRes.writes[0].content), /KEEP_THIS_BODY/, 'aggregate demotion must preserve body');

  // 30 KB skill warns (> 24 KB preload) but does NOT fail; 50 KB skill fails (> 46,080 B per-read cap).
  const warnSkill: PlannedWrite = {
    path: '.agents/skills/big/SKILL.md',
    scope: 'project',
    harness: 'universal',
    kind: 'skill',
    content: 'a'.repeat(30_000),
    metadata: { name: 'big', description: 'desc' },
  };
  const rWarn = enforceBudgets([warnSkill], defaultVaultConfig({ targets: ['antigravity'] }));
  assert.equal(rWarn.report.ok, true);
  assert.ok(rWarn.report.diagnostics.some((d) => d.code === 'AGY_SKILL_PRELOAD_OVER_TARGET'));

  const failSkill: PlannedWrite = { ...warnSkill, content: 'a'.repeat(50_000) };
  const rFail = enforceBudgets([failSkill], defaultVaultConfig({ targets: ['antigravity'] }));
  assert.equal(rFail.report.ok, false);
  assert.ok(rFail.report.diagnostics.some((d) => d.code === 'AGY_SKILL_READ_CAP_EXCEEDED'));
});

test('Zero-setup Antigravity plugin bundle and fast hooks work cleanly without touching config.json', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-plugin-v-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-plugin-h-'));
  try {
    initVault({ vaultDir: vault, project: 'demo' });
    writeWorkingHandoff({
      vaultDir: vault,
      homeDir: home,
      project: 'demo',
      device: 'devbox',
      harness: 'antigravity',
      branch: 'main',
      objective: 'Ship native Antigravity plugin bundle',
    });

    const conn = connectHarnessMcp({ harness: 'antigravity', vaultDir: vault, project: 'demo', homeDir: home, plugin: true });
    assert.equal(conn.harness, 'antigravity-plugin');
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'korsa');
    assert.equal(conn.configPath, pluginDir);
    assert.ok(!fs.existsSync(path.join(home, '.gemini', 'config', 'config.json')), 'must never touch LS-owned config.json');

    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(manifest.name, 'korsa');
    assert.equal(manifest.disabled, undefined);
    assert.equal((manifest.suggestedPrompts as unknown[]).length, 3);

    const mcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8')) as {
      mcpServers: { vault?: { tools?: Record<string, { eager?: boolean }> } };
    };
    assert.ok(mcp.mcpServers.vault, 'server key should be "vault" -> korsa_vault');
    assert.equal(mcp.mcpServers.vault.tools?.korsa_recall?.eager, true);
    assert.ok(fs.existsSync(path.join(pluginDir, 'hooks.json')));
    assert.ok(fs.existsSync(path.join(pluginDir, 'rules', 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(pluginDir, 'agents', 'korsa-curator.md')));

    // Idempotent second build skips unchanged files.
    const second = buildAntigravityPlugin({ vaultDir: vault, project: 'demo', homeDir: home });
    assert.equal(second.written.length, 0);

    // Pure hook evaluation: SessionStart injects handoff once; PreToolUse blocks direct edits of Plane A.
    const ss = evaluateAntigravityHook('SessionStart', {}, { vaultDir: vault, project: 'demo', homeDir: home }) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    assert.match(ss.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /Ship native Antigravity plugin bundle/);

    const deny = evaluateAntigravityHook(
      'PreToolUse',
      { toolCall: { name: 'write_file', args: { Path: path.join(vault, 'core', 'profile.md'), Content: 'safe' } } },
      { vaultDir: vault, project: 'demo', homeDir: home },
    );
    assert.equal(deny.decision, 'deny');

    const allowOutside = evaluateAntigravityHook(
      'PreToolUse',
      { toolCall: { name: 'write_file', args: { Path: path.join(vault, 'src', 'app.ts'), Content: 'safe' } } },
      { vaultDir: vault, project: 'demo', homeDir: home },
    );
    assert.deepEqual(allowOutside, { decision: 'allow' });
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('SEP-1865 MCP App ui://korsa/inspector.html and app-only hidden tools work across protocol versions', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-mcpapp-v-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-mcpapp-h-'));
  try {
    initVault({ vaultDir: vault, project: 'demo' });
    const ctx = { vaultDir: vault, project: 'demo', device: 'testbox', harness: 'antigravity', homeDir: home };

    // 2025-03-26 protocol negotiation + resource templates.
    const init = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      ctx,
    );
    assert.equal((init?.result as { protocolVersion: string }).protocolVersion, '2025-03-26');

    const templates = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'resources/templates/list' }, ctx);
    assert.ok(((templates?.result as { resourceTemplates: unknown[] }).resourceTemplates ?? []).length >= 1);

    // Read ui://korsa/inspector.html resource.
    const uiRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: MCP_APP_URI } },
      ctx,
    );
    const uiContent = (uiRes?.result as { contents: Array<{ mimeType: string; text: string }> }).contents[0];
    assert.equal(uiContent.mimeType, MCP_APP_MIME);
    assert.match(uiContent.text, /ui\/initialize/);
    assert.match(uiContent.text, /com\.google\.antigravity\/toggle-aux-pane/);

    // korsa_inspector works with empty {} arguments (required for aux_pane / global entrypoint launches).
    const insp = await handleMcpRequest(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'korsa_inspector', arguments: {} } },
      ctx,
    );
    assert.ok(insp && !insp.error);
    const inspData = (insp.result as { structuredContent: { project: string; files: unknown[] } }).structuredContent;
    assert.equal(inspData.project, 'demo');
    assert.ok(inspData.files.length >= 6);

    // App-only save rolls back broken YAML frontmatter fail-closed.
    const orig = fs.readFileSync(path.join(vault, 'core', 'profile.md'), 'utf8');
    const badSave = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'korsa_app_doc_save', arguments: { path: 'core/profile.md', content: '---\nbroken: [1, 2\n' } },
      },
      ctx,
    );
    assert.ok(badSave?.error);
    assert.equal(fs.readFileSync(path.join(vault, 'core', 'profile.md'), 'utf8'), orig);

    // The panel updates the folder that korsa already writes to, and never starts one by itself.
    const work = path.join(home, 'work');
    fs.mkdirSync(work, { recursive: true });
    const call = (name: string, more = {}) => handleMcpRequest({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name, arguments: {} } }, { ...ctx, ...more });
    const drift = async (more = {}) => ((await call('korsa_app_overview', more))!.result as { structuredContent: { driftOk: boolean | null } }).structuredContent.driftOk;
    assert.equal(await drift({ workspaceDir: work }), null);
    assert.match((await call('korsa_app_sync', { workspaceDir: work }))!.error!.message, /korsa sync --project demo --workspace/);
    assert.deepEqual([fs.readdirSync(work), fs.existsSync(path.join(vault, 'AGENTS.md'))], [[], false]);

    assert.equal(await runCli(['sync', '--vault', vault, '--workspace', work, '--home', home]), 0);
    assert.deepEqual([await drift({ workspaceDir: work }), await drift()], [true, null]);
    // The folder holds the files of demo, so the panel of another project leaves it alone.
    initVault({ vaultDir: vault, project: 'other' });
    assert.equal(await drift({ workspaceDir: work, project: 'other' }), null);
    assert.ok((await call('korsa_app_sync', { workspaceDir: work, project: 'other' }))!.error);
    fs.appendFileSync(path.join(vault, 'core', 'invariants.md'), '\n- One more rule.\n');
    assert.equal(await drift({ workspaceDir: work }), false);
    assert.ok(!(await call('korsa_app_sync', { workspaceDir: work }))!.error);
    assert.match(fs.readFileSync(path.join(work, 'AGENTS.md'), 'utf8'), /One more rule/);
    assert.ok(!fs.existsSync(path.join(vault, 'AGENTS.md')));

    const text = async (harness: string) => ((await call('korsa_inspector', { harness }))!.result as { content: Array<{ text: string }> }).content[0].text;
    assert.match(await text('antigravity'), /Antigravity always-on: \d+ tok/);
    assert.doesNotMatch(await text('codex'), /Antigravity|Claude/);
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
