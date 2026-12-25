import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveClaudeJson } from '../src/adapters/claude-code.js';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';

function setup(t: TestContext) {
  const dirs = ['v', 'w', 'h'].map((n) => fs.mkdtempSync(path.join(os.tmpdir(), `korsa-own-${n}-`)));
  t.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const [vault, workspace, home] = dirs;
  initVault({ vaultDir: vault, project: 'demo' });
  const put = (root: string, rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const json = (rel: string, root = workspace) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const cli = (cmd: string, ...extra: string[]) =>
    runCli([cmd, '--vault', vault, '--workspace', workspace, '--home', home, ...extra]);
  const servers = (...ids: string[]) =>
    put(vault, 'shared/mcp.yaml', `servers:\n${ids.map((id) => `  ${id}:\n    transport: stdio\n    command: ${id}\n    env: { B: "1", A: "2" }\n`).join('')}`);
  return { vault, workspace, home, put, json, cli, servers };
}

const hooksYaml = (command: string) =>
  `claudeCode:\n  Stop:\n    - hooks:\n        - type: command\n          command: ${command}\n`;
const stopCommands = (settings: { hooks: { Stop?: Array<{ hooks: Array<{ command: string }> }> } }) =>
  (settings.hooks.Stop ?? []).map((h) => h.hooks[0].command);

test('Edited and removed hooks leave the settings file, and user hooks stay', async (t) => {
  const { vault, workspace, put, json, cli } = setup(t);
  const mine = { hooks: [{ type: 'command', command: 'mine' }] };
  put(workspace, '.claude/settings.json', JSON.stringify({ model: 'x', hooks: { Stop: [mine] } }));
  put(vault, 'shared/hooks.yaml', hooksYaml('old'));
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(stopCommands(json('.claude/settings.json')), ['mine', 'old']);

  put(vault, 'shared/hooks.yaml', hooksYaml('new'));
  assert.equal(await cli('check'), 1);
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(stopCommands(json('.claude/settings.json')), ['mine', 'new']);
  assert.equal(await cli('check'), 0);

  fs.unlinkSync(path.join(vault, 'shared/hooks.yaml'));
  assert.equal(await cli('check'), 1);
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(json('.claude/settings.json'), { model: 'x', hooks: { Stop: [mine] } });
  assert.equal(await cli('check'), 0);
});

test('Removed MCP servers leave every merged file, and values the user owns stay', async (t) => {
  const { workspace, put, json, cli, servers } = setup(t);
  const same = { type: 'stdio', command: 'same', env: { A: '2', B: '1' } };
  put(workspace, '.mcp.json', JSON.stringify({ mcpServers: { mine: { command: 'm' }, same } }));
  servers('gone', 'same', 'edited');
  assert.equal(await cli('sync'), 0);
  const doc = json('.mcp.json');
  assert.deepEqual(Object.keys(doc.mcpServers), ['mine', 'same', 'edited', 'gone', 'korsa']);
  doc.mcpServers.edited.command = 'changed by hand';
  put(workspace, '.mcp.json', JSON.stringify(doc));

  servers('kept');
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(Object.keys(json('.mcp.json').mcpServers), ['mine', 'same', 'edited', 'korsa', 'kept']);
  assert.deepEqual(Object.keys(json('.cursor/mcp.json').mcpServers), ['korsa', 'kept']);
  assert.deepEqual(Object.keys(json('.vscode/mcp.json').servers), ['korsa', 'kept']);
  const toml = fs.readFileSync(path.join(workspace, '.codex/config.toml'), 'utf8');
  assert.match(toml, /mcp_servers\.kept/);
  assert.doesNotMatch(toml, /gone|edited/);
});

test('Dropping a target cleans only that target, and --target leaves the others alone', async (t) => {
  const { vault, json, cli, servers } = setup(t);
  servers('extra');
  assert.equal(await cli('sync'), 0);
  servers('other');
  assert.equal(await cli('sync', '--target', 'codex'), 0);
  assert.ok(json('.cursor/mcp.json').mcpServers.extra);
  assert.equal(await cli('sync'), 0);
  assert.equal(json('.cursor/mcp.json').mcpServers.extra, undefined);

  const config = path.join(vault, 'korsa.yaml');
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/^\s+- cursor\n/m, ''));
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(json('.cursor/mcp.json').mcpServers, {});
  assert.ok(json('.mcp.json').mcpServers.other);
  assert.equal(await cli('check'), 0);
});

test('Global sync removes a server it added to ~/.claude.json', async (t) => {
  const { vault, home, put, json, cli } = setup(t);
  const custom = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  t.after(() => custom !== undefined && (process.env.CLAUDE_CONFIG_DIR = custom));
  put(home, '.claude.json', JSON.stringify({ userID: 'u', mcpServers: { mine: { command: 'm' } } }));
  assert.equal(await cli('sync', '--global', '--target', 'claude-code'), 0);
  assert.ok(json('.claude.json', home).mcpServers.korsa);
  fs.unlinkSync(path.join(vault, 'projects/demo/mcp.yaml'));
  assert.equal(await cli('sync', '--global', '--target', 'claude-code'), 0);
  assert.deepEqual(json('.claude.json', home), { userID: 'u', mcpServers: { mine: { command: 'm' } } });
});

test('A folder named by CLAUDE_CONFIG_DIR also holds .claude.json', () => {
  assert.equal(resolveClaudeJson('/h', {}), path.join('/h', '.claude.json'));
  assert.equal(resolveClaudeJson('/h', { CLAUDE_CONFIG_DIR: ' /work ' }), path.join(path.resolve('/work'), '.claude.json'));
});

test('Cursor and VS Code get every placeholder in their own syntax', async (t) => {
  const { vault, put, json, cli } = setup(t);
  put(vault, 'shared/mcp.yaml', 'servers:\n  web:\n    transport: http\n    url: https://example.test/${TENANT}/mcp\n    headers:\n      Authorization: Bearer ${API_TOKEN}\n  local:\n    transport: stdio\n    command: tool\n    args: ["--key=${API_TOKEN}", "${workspaceFolder}/x"]\n    env:\n      KEY: ${API_TOKEN}\n');
  assert.equal(await cli('sync', '--target', 'cursor,copilot'), 0);
  for (const servers of [json('.cursor/mcp.json').mcpServers, json('.vscode/mcp.json').servers]) {
    assert.equal(servers.web.url, 'https://example.test/${env:TENANT}/mcp');
    assert.equal(servers.web.headers.Authorization, 'Bearer ${env:API_TOKEN}');
    assert.deepEqual(servers.local.args, ['--key=${env:API_TOKEN}', '${workspaceFolder}/x']);
    assert.equal(servers.local.env.KEY, '${env:API_TOKEN}');
  }
});

test('Locks without ownership adopt current entries so later removals work', async (t) => {
  const { workspace, put, json, cli, servers } = setup(t);
  servers('gone');
  await cli('sync');
  const lock = json('korsa.lock.json');
  for (const entry of Object.values(lock.entries) as Array<{ managed?: unknown }>) delete entry.managed;
  put(workspace, 'korsa.lock.json', JSON.stringify(lock));
  await cli('sync');
  servers('kept');
  await cli('sync');
  assert.deepEqual(Object.keys(json('.mcp.json').mcpServers), ['korsa', 'kept']);
});

test('Codex config keeps the commented original as .bak across later syncs', async (t) => {
  const { workspace, put, cli, servers } = setup(t);
  const original = '# my note\nmodel = "x"\n';
  put(workspace, '.codex/config.toml', original);
  await cli('sync');
  servers('later');
  await cli('sync');
  assert.match(fs.readFileSync(path.join(workspace, '.codex/config.toml'), 'utf8'), /later/);
  assert.equal(fs.readFileSync(path.join(workspace, '.codex/config.toml.bak'), 'utf8'), original);
});

test('.mcp.json omits servers whose harnesses all have their own MCP file', async (t) => {
  const { vault, put, json, cli } = setup(t);
  const server = (id: string, harnesses: string) => `  ${id}:\n    transport: stdio\n    command: x\n    harnesses: ${harnesses}\n`;
  put(vault, 'shared/mcp.yaml', `servers:\n${server('codex-only', '[codex]')}${server('claude-only', '[claude-code]')}${server('tier-two', '[windsurf]')}`);
  await cli('sync');
  assert.deepEqual(Object.keys(json('.mcp.json').mcpServers), ['claude-only', 'korsa', 'tier-two']);
  assert.deepEqual(Object.keys(json('.cursor/mcp.json').mcpServers), ['korsa']);
});
