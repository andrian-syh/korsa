import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { resolveOpenCodeConfigDir } from '../adapters/opencode.js';
import { readMergeBase } from '../adapters/shared.js';
import { isTemporaryInstall } from '../core/autostart.js';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { validateKebabSlug } from '../core/paths.js';
import { changeSetting } from '../core/settings-store.js';
import { losesTomlLayout, renderToml } from '../core/toml.js';
import { buildAntigravityPlugin } from '../plugins/antigravity.js';
import { buildClaudeCodePlugin } from '../plugins/claude-code.js';
import { buildCodexPlugin } from '../plugins/codex.js';
import { buildOpenCodePlugin } from '../plugins/opencode.js';
import type { PluginOptions, PluginResult } from '../plugins/shared.js';
import { boolFlag, csvFlag, stringFlag, type ParsedArgs } from './args.js';

export interface ConnectResult {
  harness: string;
  configPath: string;
  backupPath?: string;
  status: 'written' | 'skipped';
  warnings?: string[];
  nextSteps?: string[];
}

type Doc = Record<string, unknown>;

interface Connector {
  configPath: (homeDir: string, env: NodeJS.ProcessEnv) => string;
  parse: (raw: string) => unknown;
  render: (doc: Doc) => string;
  /** Returns the user's config with the Korsa server added. */
  addServer: (doc: Doc, args: string[]) => Doc;
  warnings?: (doc: Doc, vaultDir: string) => string[];
  buildPlugin: (options: PluginOptions) => PluginResult;
  pluginSteps: (pluginDir: string) => string[];
}

const asDoc = (value: unknown): Doc =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Doc) : {};
const renderJson = (doc: Doc) => `${JSON.stringify(doc, null, 2)}\n`;

const CONNECTORS: Record<string, Connector> = {
  antigravity: {
    configPath: (homeDir) => path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
    parse: JSON.parse,
    render: renderJson,
    addServer: (doc, args) => ({
      ...doc,
      mcpServers: { ...asDoc(doc.mcpServers), korsa: { command: 'korsa', args, tools: { korsa_recall: { eager: true } } } },
    }),
    buildPlugin: buildAntigravityPlugin,
    pluginSteps: () => ['Restart Antigravity (or agy) to load the plugin.'],
  },
  'claude-code': {
    configPath: (homeDir) => path.join(homeDir, '.claude.json'),
    parse: JSON.parse,
    render: renderJson,
    addServer: (doc, args) => ({
      ...doc,
      mcpServers: { ...asDoc(doc.mcpServers), korsa: { type: 'stdio', command: 'korsa', args } },
    }),
    warnings: (doc, vaultDir) =>
      asDoc(asDoc(asDoc(doc.projects)[vaultDir]).mcpServers).korsa
        ? [`Project-local MCP entry for "korsa" exists in ~/.claude.json projects["${vaultDir}"] and will shadow user-scope config.`]
        : [],
    buildPlugin: buildClaudeCodePlugin,
    pluginSteps: (dir) => [`claude plugin marketplace add "${dir}"`, 'claude plugin install korsa@korsa-local'],
  },
  codex: {
    configPath: (homeDir, env) =>
      path.join(env.CODEX_HOME?.trim() ? path.resolve(env.CODEX_HOME.trim()) : path.join(homeDir, '.codex'), 'config.toml'),
    parse: parseToml,
    render: renderToml,
    addServer: (doc, args) => ({ ...doc, mcp_servers: { ...asDoc(doc.mcp_servers), korsa: { command: 'korsa', args } } }),
    buildPlugin: buildCodexPlugin,
    pluginSteps: (dir) => [
      `codex plugin marketplace add "${dir}"`,
      'codex plugin add korsa@korsa-local',
      'Start codex and trust the Korsa hooks with /hooks (Codex 0.175.0 or later).',
    ],
  },
  opencode: {
    configPath: (homeDir, env) => {
      const dir = resolveOpenCodeConfigDir(homeDir, env);
      const file = path.join(dir, 'opencode.json');
      if (!fs.existsSync(file) && fs.existsSync(path.join(dir, 'opencode.jsonc'))) {
        throw new Error(`"${path.join(dir, 'opencode.jsonc')}" holds comments Korsa would lose. Use "korsa connect opencode --plugin" instead.`);
      }
      return file;
    },
    parse: JSON.parse,
    render: renderJson,
    addServer: (doc, args) => {
      const mcp = asDoc(doc.mcp);
      const korsa = { type: 'local', command: ['korsa', ...args], codemode: false };
      return { $schema: 'https://opencode.ai/config.json', ...doc, mcp: { ...mcp, servers: { ...asDoc(mcp.servers), korsa } } };
    },
    buildPlugin: buildOpenCodePlugin,
    pluginSteps: () => ['Restart OpenCode, or run "opencode service restart".'],
  },
};

export const CONNECTABLE_AGENTS = Object.keys(CONNECTORS);

/** Replaces a user config, keeping the previous version as `.bak`. A version Korsa rendered never replaces an earlier backup. */
function writeWithBackup(targetPath: string, content: string): { status: 'written' | 'skipped'; backupPath?: string } {
  if (!fs.lstatSync(targetPath, { throwIfNoEntry: false })) return { status: atomicWriteFileSync(targetPath, content) };
  if (fs.lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink at "${targetPath}" (zero-symlink policy)`);
  }
  if (sha256(fs.readFileSync(targetPath)) === sha256(content)) return { status: 'skipped' };
  const backupPath = `${targetPath}.bak`;
  const hasUserLayout = targetPath.endsWith('.toml') && losesTomlLayout(fs.readFileSync(targetPath, 'utf8'));
  const backUp = hasUserLayout || !fs.existsSync(backupPath);
  if (backUp) fs.copyFileSync(targetPath, backupPath);
  return { status: atomicWriteFileSync(targetPath, content), ...(backUp ? { backupPath } : {}) };
}

export function connectHarnessMcp(options: {
  harness: string;
  vaultDir: string;
  project: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  plugin?: boolean;
  outDir?: string;
}): ConnectResult {
  const harness = options.harness.trim().toLowerCase();
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const vaultDir = path.resolve(options.vaultDir);
  if (!Object.hasOwn(CONNECTORS, harness)) {
    throw new Error(`Unsupported connect target "${harness}". Supported: ${Object.keys(CONNECTORS).join(' | ')}`);
  }
  const connector = CONNECTORS[harness];
  validateKebabSlug(options.project, 'project');

  if (options.plugin) {
    if (isTemporaryInstall()) {
      throw new Error('korsa runs from a temporary npx folder, which can disappear, and the plugin would stop working with it. Install it with "npm install -g @andrian-syh/korsa@beta", then connect again.');
    }
    const built = connector.buildPlugin({ vaultDir, project: options.project, homeDir, outDir: options.outDir });
    return {
      harness: `${harness}-plugin`,
      configPath: built.pluginDir,
      status: built.written.length > 0 ? 'written' : 'skipped',
      nextSteps: connector.pluginSteps(built.pluginDir),
    };
  }

  const configPath = connector.configPath(homeDir, options.env ?? process.env);
  const base = readMergeBase(configPath, connector.parse, { code: 'CONNECT_PARSE_ERROR', harness }, []);
  if (!base) throw new Error(`Refusing to overwrite corrupt config at "${configPath}"`);
  const warnings = connector.warnings?.(base, vaultDir) ?? [];
  const args = ['mcp', '--vault', vaultDir, '--project', options.project, '--harness', harness];
  return {
    harness,
    configPath,
    ...writeWithBackup(configPath, connector.render(connector.addServer(base, args))),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function cmdConnect(args: ParsedArgs): number {
  const harness = args.positional[0];
  if (!harness) {
    throw new Error('korsa connect requires a target harness: ' + Object.keys(CONNECTORS).join(' | '));
  }
  const homeDir = stringFlag(args.flags, 'home');
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const config = loadVaultConfig(vaultDir);
  const project = stringFlag(args.flags, 'project') ?? config.defaultProject;
  const projects = csvFlag(args.flags, 'projects');
  const missing = projects.filter((name) => !fs.existsSync(path.join(vaultDir, 'projects', validateKebabSlug(name, 'project'))));
  if (missing.length > 0) throw new Error(`The vault has no project ${missing.join(', ')}`);

  const res = connectHarnessMcp({
    harness,
    vaultDir,
    project,
    homeDir,
    plugin: boolFlag(args.flags, 'plugin'),
    outDir: stringFlag(args.flags, 'out'),
  });
  if (projects.length > 0) changeSetting({ vaultDir, homeDir }, 'agentProjects', projects.join(','));
  if (boolFlag(args.flags, 'json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`Connected "${res.harness}" -> ${res.configPath} (${res.status})`);
    if (projects.length > 0) console.log(`Agents on this device may use: ${[...new Set([project, ...projects])].join(', ')}`);
    if (res.backupPath) console.log(`Backup saved at ${res.backupPath}`);
    if (res.nextSteps) console.log(['Next:', ...res.nextSteps.map((s) => `  ${s}`)].join('\n'));
    for (const w of res.warnings ?? []) console.warn(`WARN: ${w}`);
  }
  return 0;
}
