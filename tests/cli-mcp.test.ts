import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import { parseArgs } from '../src/cli/args.js';
import { connectHarnessMcp } from '../src/cli/connect.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { MODERN_META } from './helpers/modern-meta.js';

test('CLI arg parser rejects unknown flags and parses valid flags cleanly', () => {
  assert.throws(() => parseArgs(['sync', '--dryrun']), /Unknown flag "--dryrun"/);
  const parsed = parseArgs(['sync', '--project', 'demo', '--strict', '--dry-run']);
  assert.deepEqual(parsed.positional, ['sync']);
  assert.equal(parsed.flags.project, 'demo');
  assert.equal(parsed.flags.strict, true);
  assert.equal(parsed.flags['dry-run'], true);
});

test('End-to-end CLI flow (init -> sync -> check -> drift -> doctor -> mem -> recall) works with zero .git', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-e2e-'));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-home-'));
  try {
    assert.equal(await runCli(['init', vault, '--project', 'app']), 0);
    assert.ok(!fs.existsSync(path.join(vault, '.git')), 'init must not require or create .git');

    assert.equal(await runCli(['sync', '--vault', vault, '--home', fakeHome]), 0);
    assert.ok(fs.existsSync(path.join(vault, 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(vault, 'CLAUDE.md')));
    assert.ok(fs.existsSync(path.join(vault, 'korsa.lock.json')));

    assert.equal(await runCli(['check', '--vault', vault, '--home', fakeHome]), 0);
    assert.equal(await runCli(['doctor', '--vault', vault, '--home', fakeHome]), 0);

    // Introduce drift and verify check catches it.
    fs.writeFileSync(path.join(vault, 'CLAUDE.md'), '# hand-edited drift\n');
    assert.equal(await runCli(['check', '--vault', vault, '--home', fakeHome]), 1);

    // Re-sync restores clean state.
    assert.equal(await runCli(['sync', '--vault', vault, '--home', fakeHome]), 0);
    assert.equal(await runCli(['check', '--vault', vault, '--home', fakeHome]), 0);

    // Memory CLI commands + recall.
    assert.equal(
      await runCli([
        'mem',
        'add',
        '--vault',
        vault,
        '--home',
        fakeHome,
        '--topic',
        'deploy',
        'Production deploys require passing typecheck and unit tests.',
      ]),
      0,
    );
    assert.equal(
      await runCli(['recall', 'Production deploys', '--vault', vault, '--home', fakeHome]),
      0,
    );
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Dual-Era MCP handler supports both 2026-07-28 stateless and legacy 2025-11-25 clients', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-mcp-'));
  try {
    assert.equal(await runCli(['init', vault, '--project', 'demo']), 0);
    const ctx = { vaultDir: vault, project: 'demo', device: 'testbox', harness: 'mcp' };

    // 1. MCP 2026-07-28 stateless discovery without prior initialize.
    const discover = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_META } }, ctx);
    assert.ok(discover && !discover.error);
    const discRes = discover.result as { protocolVersion: string; stateless: boolean; tools: Array<{ name: string; _meta?: Record<string, unknown> }> };
    assert.equal(discRes.protocolVersion, '2026-07-28');
    assert.equal(discRes.stateless, true);
    assert.equal(discRes.tools.length, 15);
    const recallTool = discRes.tools.find((t) => t.name === 'korsa_recall');
    assert.equal(recallTool?._meta?.['antigravity/alwaysLoad'], true);

    // 2. Stateless tool call using per-request _meta.
    const addRes = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          _meta: { project: 'demo' },
          name: 'korsa_memory_add',
          arguments: { topic: 'sync', text: 'Drive sync uses flat vaultId metadata queries.' },
        },
      },
      ctx,
    );
    assert.ok(addRes && !addRes.error);

    const recallRes = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'korsa_recall',
          arguments: { query: 'Drive sync vaultId' },
        },
      },
      ctx,
    );
    assert.ok(recallRes && !recallRes.error);
    const text = ((recallRes.result as { content: Array<{ text: string }> }).content[0] ?? { text: '' }).text;
    assert.match(text, /<korsa_memory_data trust="historical-data"/);
    assert.match(text, /flat vaultId metadata queries/);

    // 3. Legacy MCP 2025-11-25 initialize handshake + resources/read.
    const initRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      ctx,
    );
    assert.equal((initRes?.result as { protocolVersion: string }).protocolVersion, '2025-11-25');

    const catRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'korsa://projects/demo/catalog' } },
      ctx,
    );
    assert.ok(catRes && !catRes.error);
    const yamlText = ((catRes.result as { contents: Array<{ text: string }> }).contents[0] ?? { text: '' }).text;
    assert.match(yamlText, /id: sync/);
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('korsa connect registers global MCP configs with .bak backups and refuses corrupt configs', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-conn-vault-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-conn-home-'));
  try {
    // Seed existing Antigravity config to verify backup + merge.
    const agyCfg = path.join(home, '.gemini', 'config', 'mcp_config.json');
    fs.mkdirSync(path.dirname(agyCfg), { recursive: true });
    fs.writeFileSync(agyCfg, JSON.stringify({ mcpServers: { other: { command: 'echo' } } }));

    const r1 = connectHarnessMcp({ harness: 'antigravity', vaultDir: vault, project: 'demo', homeDir: home });
    assert.equal(r1.status, 'written');
    assert.ok(r1.backupPath && fs.existsSync(r1.backupPath));
    const parsedAgy = JSON.parse(fs.readFileSync(agyCfg, 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.ok(parsedAgy.mcpServers.other);
    assert.ok(parsedAgy.mcpServers.korsa);

    // Claude Code & Codex connect cleanly.
    const r2 = connectHarnessMcp({ harness: 'claude-code', vaultDir: vault, project: 'demo', homeDir: home });
    assert.equal(r2.status, 'written');
    assert.ok(fs.existsSync(path.join(home, '.claude.json')));

    const r3 = connectHarnessMcp({ harness: 'codex', vaultDir: vault, project: 'demo', homeDir: home, env: {} });
    assert.equal(r3.status, 'written');
    assert.match(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.korsa\]/);

    // Corrupt JSON must fail-closed without overwriting.
    fs.writeFileSync(agyCfg, '{corrupt json');
    assert.throws(
      () => connectHarnessMcp({ harness: 'antigravity', vaultDir: vault, project: 'demo', homeDir: home }),
      /Refusing to overwrite corrupt config/,
    );
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
