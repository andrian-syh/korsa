import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { buildAntigravityPlugin } from '../adapters/antigravity-plugin.js';
import { buildClaudeCodePlugin } from '../adapters/claude-code-plugin.js';
import { readMergeBase } from '../adapters/shared.js';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { renderToml } from '../core/toml.js';
import { boolFlag, stringFlag, type ParsedArgs } from './args.js';

export interface ConnectResult {
  harness: string;
  configPath: string;
  backupPath?: string;
  status: 'written' | 'skipped';
  warnings?: string[];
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
  const env = options.env ?? process.env;
  const vaultDir = path.resolve(options.vaultDir);
  const mcpArgs = ['mcp', '--vault', vaultDir, '--project', options.project];

  const writeWithBackup = (targetPath: string, nextContent: string): { status: 'written' | 'skipped'; backupPath?: string } => {
    let existingStat: fs.Stats | null = null;
    try {
      existingStat = fs.lstatSync(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink at "${targetPath}" (zero-symlink policy)`);
      }
      if (sha256(fs.readFileSync(targetPath)) === sha256(nextContent)) {
        return { status: 'skipped' };
      }
      const backupPath = `${targetPath}.bak`;
      fs.copyFileSync(targetPath, backupPath);
      return { status: atomicWriteFileSync(targetPath, nextContent), backupPath };
    }
    return { status: atomicWriteFileSync(targetPath, nextContent) };
  };

  const requireMergeBase = (
    targetPath: string,
    parse: (raw: string) => unknown,
    code: string,
  ): Record<string, unknown> => {
    const diags: Array<{ severity: 'info' | 'warn' | 'error'; code: string; harness?: string; message: string; path?: string }> = [];
    const base = readMergeBase(targetPath, parse, { code, harness }, diags);
    if (!base) {
      throw new Error(`Refusing to overwrite corrupt config at "${targetPath}"`);
    }
    return base;
  };

  if (harness === 'antigravity') {
    if (options.plugin) {
      const built = buildAntigravityPlugin({
        vaultDir,
        project: options.project,
        homeDir,
        outDir: options.outDir,
      });
      return {
        harness: 'antigravity-plugin',
        configPath: built.pluginDir,
        status: built.written.length > 0 ? 'written' : 'skipped',
      };
    }

    const targetPath = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
    const base = requireMergeBase(targetPath, (raw) => JSON.parse(raw), 'AGY_MCP_PARSE_ERROR');
    const mcpServers = {
      ...((base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
        ? base.mcpServers
        : {}) as Record<string, unknown>),
      korsa: {
        command: 'korsa',
        args: [...mcpArgs, '--harness', 'antigravity'],
        tools: {
          korsa_recall: { eager: true },
        },
      },
    };
    const { status, backupPath } = writeWithBackup(targetPath, `${JSON.stringify({ ...base, mcpServers }, null, 2)}\n`);
    return { harness, configPath: targetPath, backupPath, status };
  }

  if (harness === 'claude-code') {
    if (options.plugin) {
      const built = buildClaudeCodePlugin({
        vaultDir,
        project: options.project,
        homeDir,
        outDir: options.outDir,
      });
      return {
        harness: 'claude-code-plugin',
        configPath: built.pluginDir,
        status: built.written.length > 0 ? 'written' : 'skipped',
      };
    }

    const targetPath = path.join(homeDir, '.claude.json');
    const base = requireMergeBase(targetPath, (raw) => JSON.parse(raw), 'CLAUDE_MCP_PARSE_ERROR');
    const mcpServers = {
      ...((base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
        ? base.mcpServers
        : {}) as Record<string, unknown>),
      korsa: { type: 'stdio', command: 'korsa', args: [...mcpArgs, '--harness', 'claude-code'] },
    };
    const warnings: string[] = [];
    const projectsMap = base.projects as Record<string, { mcpServers?: Record<string, unknown> }> | undefined;
    if (projectsMap && projectsMap[vaultDir]?.mcpServers?.korsa) {
      warnings.push(
        `Project-local MCP entry for "korsa" exists in ~/.claude.json projects["${vaultDir}"] and will shadow user-scope config.`,
      );
    }
    const { status, backupPath } = writeWithBackup(targetPath, `${JSON.stringify({ ...base, mcpServers }, null, 2)}\n`);
    return {
      harness,
      configPath: targetPath,
      backupPath,
      status,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  if (harness === 'codex') {
    const codexHome = env.CODEX_HOME?.trim() ? path.resolve(env.CODEX_HOME.trim()) : path.join(homeDir, '.codex');
    const targetPath = path.join(codexHome, 'config.toml');
    const base = requireMergeBase(targetPath, (raw) => parseToml(raw), 'CODEX_CONFIG_PARSE_ERROR');
    const mcpServers = {
      ...((base.mcp_servers && typeof base.mcp_servers === 'object' && !Array.isArray(base.mcp_servers)
        ? base.mcp_servers
        : {}) as Record<string, unknown>),
      korsa: { command: 'korsa', args: [...mcpArgs, '--harness', 'codex'] },
    };
    const { status, backupPath } = writeWithBackup(
      targetPath,
      renderToml({ ...base, mcp_servers: mcpServers }),
    );
    return { harness, configPath: targetPath, backupPath, status };
  }

  throw new Error(`Unsupported connect target "${harness}". Supported: antigravity | claude-code | codex`);
}

export function cmdConnect(args: ParsedArgs): number {
  const harness = args.positional[0];
  if (!harness) {
    throw new Error('korsa connect requires a target harness: antigravity | claude-code | codex');
  }
  const homeDir = stringFlag(args.flags, 'home');
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const config = loadVaultConfig(vaultDir);
  const project = stringFlag(args.flags, 'project') ?? config.defaultProject;

  const res = connectHarnessMcp({
    harness,
    vaultDir,
    project,
    homeDir,
    plugin: boolFlag(args.flags, 'plugin'),
    outDir: stringFlag(args.flags, 'out'),
  });
  if (boolFlag(args.flags, 'json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`Connected "${res.harness}" -> ${res.configPath} (${res.status})`);
    if (res.backupPath) console.log(`Backup saved at ${res.backupPath}`);
    for (const w of res.warnings ?? []) console.warn(`WARN: ${w}`);
  }
  return 0;
}
