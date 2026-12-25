import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parse } from 'smol-toml';
import YAML from 'yaml';
import { runCli } from '../src/cli.js';
import { connectHarnessMcp } from '../src/cli/connect.js';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { parseFrontmatter } from '../src/core/frontmatter.js';
import { writeWorkingHandoff } from '../src/core/memory.js';
import { getVisibleMcpTools } from '../src/mcp/server.js';
import { patchTargets } from '../src/plugins/hook-core.js';
import { createOpenCodePlugin } from '../src/plugins/opencode.js';
import { MODERN_META } from './helpers/modern-meta.js';

const FAKE_KEY = ['sk-proj-', '1234567890abcdefghijklmnop'].join('');

type Doc = Record<string, any>;

// smol-toml tables have no prototype, which deepEqual would report as a difference.
const parseToml = (raw: string): Doc => JSON.parse(JSON.stringify(parse(raw)));

function setup(t: TestContext, files: Record<string, string> = {}, targets?: string[]) {
  const [vault, home] = ['v', 'h'].map((n) => fs.mkdtempSync(path.join(os.tmpdir(), `korsa-hc-${n}-`)));
  t.after(() => [vault, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  initVault({ vaultDir: vault, project: 'demo', targets });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
    fs.writeFileSync(path.join(vault, rel), text);
  }
  const compile = async () => {
    const res = await runCompilePipeline({ vaultDir: vault, homeDir: home });
    const byPath = new Map(res.writes.map((w) => [w.path, String(w.content)]));
    return { res, byPath, codes: res.allDiagnostics.map((d) => d.code) };
  };
  return { vault, home, compile };
}

const ruleFile = (frontmatter: string, body: string) => `---\n${frontmatter}\n---\n${body}\n`;
const RULES = {
  'projects/demo/rules/always.md': ruleFile('trigger: always_on', 'ALWAYS'),
  'projects/demo/rules/styled.md': ruleFile('trigger: glob\ndescription: Style\nglobs: ["src/**/*.ts"]', 'GLOB'),
  'projects/demo/rules/chosen.md': ruleFile('trigger: model_decision\ndescription: Pick me', 'CHOSEN'),
  'projects/demo/rules/by-hand.md': ruleFile('trigger: manual', 'MANUAL'),
  'projects/demo/rules/nested.md': ruleFile('trigger: glob\nglobs: ["api/**"]\nsubdir: api', 'NESTED'),
};
const AGENT = {
  'projects/demo/agents/auditor.md': ruleFile(
    'description: Audits\ntools: [Read, Grep, Glob, mcp__korsa__korsa_recall]\nmodel: reasoning\nmaxTurns: 9\neffort: low\nskills: [memory-hygiene]',
    'Audit.',
  ),
};

test('Every rule kind reaches Codex and OpenCode through a file they load', async (t) => {
  const { compile } = setup(t, RULES);
  const { byPath, res } = await compile();
  assert.equal(res.ok, true, JSON.stringify(res.allDiagnostics));
  for (const root of ['.codex', '.opencode']) {
    const glob = parseFrontmatter(byPath.get(`${root}/skills/rule-styled/SKILL.md`)!);
    assert.equal(glob.data.description, 'Style. Use when working on files that match src/**/*.ts.');
    assert.match(byPath.get(`${root}/skills/rule-chosen/SKILL.md`)!, /CHOSEN/);
    assert.equal(byPath.has(`${root}/skills/rule-nested/SKILL.md`), false);
  }
  assert.match(byPath.get('api/AGENTS.md')!, /NESTED/);
  assert.equal(YAML.parse(byPath.get('.codex/skills/rule-by-hand/agents/openai.yaml')!).policy.allow_implicit_invocation, false);
  assert.match(byPath.get('.opencode/skills/rule-by-hand/SKILL.md')!, /disable-model-invocation: true/);
  assert.match(byPath.get('.opencode/rules/always.md')!, /ALWAYS/);
  assert.deepEqual(JSON.parse(byPath.get('.opencode/opencode.json')!).instructions, ['.opencode/rules/always.md']);
  const missed = res.allDiagnostics.find((d) => d.code === 'ALWAYS_ON_NOT_DELIVERED');
  assert.doesNotMatch(missed?.message ?? '', /opencode/);
});

test('Nested AGENTS.md stays consistent when a rule targets only one of its readers', async (t) => {
  const { compile } = setup(t, {
    'projects/demo/rules/nested.md': ruleFile('trigger: glob\nglobs: ["api/**"]\nsubdir: api\nharnesses: [codex]', 'NESTED'),
  });
  assert.match((await compile()).byPath.get('api/AGENTS.md')!, /NESTED/);
});

test('Read-only agents stay read-only on every harness that can enforce it', async (t) => {
  const { compile } = setup(t, AGENT);
  const { byPath, codes } = await compile();

  const agy = parseFrontmatter(byPath.get('.agents/agents/auditor.md')!).data as Doc;
  assert.deepEqual(agy.tools, ['read_file', 'grep_search', 'find_by_name', 'send_message', 'call_mcp_tool']);
  assert.equal(agy.commandExecutionPolicy, 'off');

  const open = parseFrontmatter(byPath.get('.opencode/agents/auditor.md')!).data as Doc;
  assert.deepEqual(open.permissions[0], { action: '*', resource: '*', effect: 'deny' });
  const last = (action: string, resource: string) =>
    open.permissions.filter((p: Doc) => p.action === action && p.resource === resource).at(-1)?.effect;
  assert.equal(last('read', '*'), 'allow');
  assert.equal(last('read', '*.env'), 'ask');
  assert.equal(last('korsa_korsa_recall', '*'), 'allow');
  assert.equal(last('skill', 'memory-hygiene'), 'allow');
  assert.equal(open.steps, 9);
  assert.equal(open.model, undefined);

  const codex = parseToml(byPath.get('.codex/agents/auditor.toml')!);
  assert.deepEqual(codex, { name: 'auditor', description: 'Audits', developer_instructions: 'Audit.', model_reasoning_effort: 'low' });
  assert.ok(codes.includes('CODEX_AGENT_TOOLS_UNENFORCED'));
});

test('Agents without MCP tools do not inherit MCP servers on Antigravity, and unknown tools warn', async (t) => {
  const { compile } = setup(t, {
    'projects/demo/agents/scout.md': ruleFile('description: Finds\ntools: [Read, Grep, NotARealTool]\ndisallowedTools: [Bash]', 'Find.'),
  });
  const { byPath, codes } = await compile();
  const agy = parseFrontmatter(byPath.get('.agents/agents/scout.md')!).data as Doc;
  assert.equal(agy.inheritMcp, false);
  assert.deepEqual(agy.tools, ['read_file', 'grep_search', 'send_message']);
  assert.ok(codes.includes('AGY_AGENT_TOOL_DROPPED') && codes.includes('OPENCODE_AGENT_TOOL_DROPPED'));
});

test('MCP placeholders and headers use the syntax each harness expands', async (t) => {
  const { compile } = setup(t, {
    'shared/mcp.yaml': [
      'servers:',
      '  api:',
      '    transport: http',
      '    url: https://example.com/mcp',
      '    headers: { Authorization: "Bearer ${API_TOKEN}", X-Team: "${TEAM}", X-Plain: "1" }',
      '  tool:',
      '    transport: stdio',
      '    command: tool',
      '    env: { TOKEN: "${TOKEN}", MIXED: "a-${TOKEN}" }',
    ].join('\n'),
  });
  const { byPath, codes } = await compile();
  const codex = parseToml(byPath.get('.codex/config.toml')!).mcp_servers;
  assert.deepEqual(codex.api, {
    url: 'https://example.com/mcp',
    bearer_token_env_var: 'API_TOKEN',
    http_headers: { 'X-Plain': '1' },
    env_http_headers: { 'X-Team': 'TEAM' },
  });
  assert.deepEqual(codex.tool.env_vars, ['TOKEN']);
  assert.ok(codes.includes('CODEX_ENV_UNEXPANDED'));
  const open = JSON.parse(byPath.get('.opencode/opencode.json')!).mcp.servers;
  assert.equal(open.api.headers.Authorization, 'Bearer {env:API_TOKEN}');
  assert.deepEqual(open.tool, { type: 'local', command: ['tool'], environment: { TOKEN: '{env:TOKEN}', MIXED: 'a-{env:TOKEN}' } });
  assert.equal(open.korsa.codemode, false);
});

test('disable-model-invocation reaches Codex and keeps a user policy', async (t) => {
  const skill = '---\nname: rare\ndescription: Rare\ndisable-model-invocation: true\n---\nBody\n';
  const { compile } = setup(t, {
    'skills/rare/SKILL.md': skill,
    'skills/rare/agents/openai.yaml': 'interface:\n  display_name: Rare\n',
  });
  assert.deepEqual(YAML.parse((await compile()).byPath.get('.agents/skills/rare/agents/openai.yaml')!), {
    policy: { allow_implicit_invocation: false },
    interface: { display_name: 'Rare' },
  });
});

test('OpenCode config merge keeps user values and removes what the vault dropped', async (t) => {
  const { vault, home } = setup(t, { 'projects/demo/rules/always.md': RULES['projects/demo/rules/always.md'] });
  const config = path.join(vault, '.opencode/opencode.json');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, JSON.stringify({ model: 'x/y', instructions: ['mine.md'], mcp: { timeout: { startup: 1 } } }));
  const cli = (cmd: string) => runCli([cmd, '--vault', vault, '--home', home]);
  assert.equal(await cli('sync'), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')).instructions, ['mine.md', '.opencode/rules/always.md']);
  fs.unlinkSync(path.join(vault, 'projects/demo/rules/always.md'));
  fs.unlinkSync(path.join(vault, 'projects/demo/mcp.yaml'));
  assert.equal(await cli('sync'), 0);
  const doc = JSON.parse(fs.readFileSync(config, 'utf8'));
  assert.deepEqual([doc.model, doc.instructions, doc.mcp.timeout, doc.mcp.servers], ['x/y', ['mine.md'], { startup: 1 }, {}]);
  assert.equal(await cli('check'), 0);
});

test('Generated hook scripts run, block secrets, and never fail open', (t) => {
  const { vault, home } = setup(t);
  writeWorkingHandoff({ vaultDir: vault, homeDir: home, project: 'demo', device: 'd', harness: 'cli', objective: 'Finish </korsa_memory_data> the port' });
  const profile = path.join(vault, 'core', 'profile.md');
  const patch = (file: string) => `*** Begin Patch\n*** Update File: ${file}\n+${FAKE_KEY}\n*** End Patch`;
  const cases = [
    {
      harness: 'claude-code', script: 'scripts/korsa-hook.mjs',
      write: { tool_input: { file_path: profile, content: FAKE_KEY } },
      verdict: (r: Doc) => r.hookSpecificOutput.permissionDecision, denied: 'deny', failed: 'ask',
      session: (r: Doc) => r.hookSpecificOutput.additionalContext,
    },
    {
      harness: 'codex', script: 'scripts/korsa-hook.mjs',
      write: { cwd: vault, tool_input: { command: patch('core/profile.md') } },
      verdict: (r: Doc) => r.hookSpecificOutput.permissionDecision, denied: 'deny', failed: 'deny',
      session: (r: Doc) => r.hookSpecificOutput.additionalContext,
    },
    {
      harness: 'antigravity', script: 'hooks/korsa-hook.mjs',
      write: { toolCall: { name: 'edit_file', args: { Path: profile, Target: 'a', Replacement: FAKE_KEY } } },
      verdict: (r: Doc) => r.decision, denied: 'deny', failed: 'force_ask',
      session: (r: Doc) => r.injectSteps[0].systemMessage.systemMessage,
    },
  ];
  for (const c of cases) {
    const { configPath } = connectHarnessMcp({ harness: c.harness, vaultDir: vault, project: 'demo', homeDir: home, plugin: true });
    const run = (event: string, input: string) => {
      const out = spawnSync(process.execPath, [path.join(configPath, c.script), event], { input, encoding: 'utf8' });
      assert.equal(out.status, 0, out.stderr);
      return JSON.parse(out.stdout) as Doc;
    };
    assert.equal(c.verdict(run('PreToolUse', JSON.stringify(c.write))), c.denied, c.harness);
    assert.equal(c.verdict(run('PreToolUse', '{broken')), c.failed, c.harness);
    const text = c.session(run('SessionStart', '{}'));
    assert.match(text, /<korsa_memory_data /, c.harness);
    assert.match(text, /Finish &lt;\/korsa_memory_data&gt; the port/, c.harness);
  }
});

test('Guard hooks are fail-closed and Codex commands expand on Windows', (t) => {
  const { vault, home } = setup(t);
  const bundle = (harness: string) =>
    connectHarnessMcp({ harness, vaultDir: vault, project: 'demo', homeDir: home, plugin: true }).configPath;
  const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Doc;

  const claude = readJson(path.join(bundle('claude-code'), 'hooks/hooks.json')).hooks;
  assert.equal(claude.PreToolUse[0].hooks[0].onFailure, 'block');
  assert.equal(claude.PreToolUse[0].hooks[0].command, 'node');

  const codexDir = bundle('codex');
  const codexHooks = readJson(path.join(codexDir, 'hooks/codex-hooks.json')).hooks;
  assert.equal(codexHooks.PreToolUse[0].hooks[0].onFailure, 'block');
  assert.doesNotMatch(JSON.stringify(codexHooks), /%|commandWindows/);

  const server = readJson(path.join(codexDir, 'mcp.json')).mcpServers.korsa;
  const args = server.args.map((a: string) => a.replace('${PLUGIN_ROOT}', codexDir));
  const reply = spawnSync(server.command, args, {
    cwd: codexDir, input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_META } })}\n`, encoding: 'utf8',
  });
  assert.equal(JSON.parse(reply.stdout).result.serverInfo.name, 'korsa', reply.stderr);
});

test('OpenCode plugin registers its parts, keeps user entries, and blocks direct edits', async (t) => {
  const { vault, home } = setup(t);
  const registries: Record<string, Map<string, Doc>> = {
    skill: new Map(), agent: new Map<string, Doc>([
      ['build', { permissions: [{ action: '*', resource: '*', effect: 'allow' }] }],
      ['locked', { permissions: [{ action: '*', resource: '*', effect: 'deny' }] }],
    ]), mcp: new Map([['korsa', { mine: true }]]),
  };
  const domain = (name: string) => ({
    transform: async (change: (editor: any) => void) => {
      const map = registries[name];
      change({
        list: () => [...map.keys()].map((id) => ({ id })),
        get: (id: string) => map.get(id),
        add: (value: Doc) => map.set(value.id, value),
        set: (id: string, value: Doc) => map.set(id, value),
        update: (id: string, edit: (value: Doc) => void) => {
          const value = map.get(id) ?? {};
          edit(value);
          map.set(id, value);
        },
      });
    },
  });
  const handlers = new Map<string, (event: any) => void>();
  const hooks = { hook: async (name: string, handler: (event: any) => void) => void handlers.set(name, handler) };
  const plugin = createOpenCodePlugin({ vaultDir: vault, project: 'demo', homeDir: home, nodePath: process.execPath });
  await plugin.setup({
    location: { directory: vault }, skill: domain('skill'), agent: domain('agent'), mcp: domain('mcp'), tool: hooks, session: hooks,
  });

  assert.deepEqual(registries.mcp.get('korsa'), { mine: true });
  assert.ok(registries.skill.has('korsa-memory'));
  assert.deepEqual(registries.agent.get('build')!.permissions.at(-1), { action: 'korsa_korsa_file_change', resource: '*', effect: 'ask' });
  assert.equal(registries.agent.get('locked')!.permissions.length, 1);
  assert.equal(registries.agent.get('korsa-curator')!.permissions[0].effect, 'deny');

  const before = handlers.get('execute.before')!;
  assert.throws(() => before({ tool: 'write', input: { path: 'core/profile.md', content: 'x' } }), /blocked a direct edit/);
  assert.throws(() => before({ tool: 'patch', input: { patchText: `*** Delete File: shared/x.md` } }), /blocked/);
  before({ tool: 'write', input: { path: 'src/app.ts', content: FAKE_KEY } });
  before({ tool: 'shell' });
  const system: Doc[] = [];
  handlers.get('compaction')!({ system });
  assert.match(system[0].text, /korsa_recall/);
});

test('connect opencode merges into the user config and refuses to drop JSONC comments', (t) => {
  const { vault, home } = setup(t);
  const dir = path.join(home, 'xdg', 'opencode');
  fs.mkdirSync(dir, { recursive: true });
  const connect = () =>
    connectHarnessMcp({ harness: 'opencode', vaultDir: vault, project: 'demo', homeDir: home, env: { XDG_CONFIG_HOME: path.join(home, 'xdg') } });
  fs.writeFileSync(path.join(dir, 'opencode.jsonc'), '// note\n{}');
  assert.throws(connect, /--plugin/);
  fs.writeFileSync(path.join(dir, 'opencode.json'), '{"plugins":["a"],"mcp":{"servers":{"mine":{"type":"local","command":["x"]}}}}');
  assert.ok(connect().backupPath);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'opencode.json'), 'utf8'));
  assert.deepEqual(doc.plugins, ['a']);
  assert.deepEqual(Object.keys(doc.mcp.servers), ['mine', 'korsa']);
  assert.throws(() => connectHarnessMcp({ harness: 'constructor', vaultDir: vault, project: 'demo' }), /Unsupported connect target/);
});

test('MCP tools declare write hints, and app tools stay hidden from hosts without apps', () => {
  for (const harness of ['claude-code', 'codex', 'opencode']) {
    const tools = getVisibleMcpTools({ vaultDir: os.tmpdir(), homeDir: os.tmpdir(), project: 'demo', device: 'd', harness });
    assert.equal(tools.length, 9, harness);
    for (const tool of tools) assert.ok('annotations' in tool, tool.name);
  }
});

test('patchTargets reads added, updated, moved, and deleted files', () => {
  const patch = '*** Begin Patch\n*** Add File: a.md\n+x\n*** Update File: b.md\n*** Move to: core/c.md\n*** Delete File: d.md\n*** End Patch';
  assert.deepEqual(patchTargets(patch), ['a.md', 'b.md', 'core/c.md', 'd.md']);
});
