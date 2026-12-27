import path from 'node:path';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { estimateTokens } from '../core/budget.js';
import { loadProjectMemory } from '../core/memory.js';
import { defaultDeviceSlug, validateKebabSlug } from '../core/paths.js';
import { recordRecallStat } from '../core/recall-stats.js';
import { buildRecallUnits, formatRecallHits, missingRefs, recall, spotlightWrap, unitsByRef } from '../core/recall.js';
import { startMcpStdioServer } from '../mcp/server.js';
import { boolFlag, csvFlag, numberFlag, stringFlag, type ParsedArgs } from './args.js';
import { projectFlag } from './project.js';

export function cmdRecall(args: ParsedArgs): number {
  const homeDir = stringFlag(args.flags, 'home');
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const config = loadVaultConfig(vaultDir);
  const project = projectFlag(args.flags, vaultDir) ?? config.defaultProject;

  const memory = loadProjectMemory(vaultDir, project);
  const units = buildRecallUnits(memory);
  const refs = csvFlag(args.flags, 'refs');
  const query = args.positional.join(' ').trim();

  if (refs.length === 0 && !query) {
    throw new Error('korsa recall requires a <query> or --refs a,b');
  }

  const hits = refs.length > 0
    ? unitsByRef(units, refs)
    : recall(units, query, {
        limit: numberFlag(args.flags, 'limit') ?? 5,
        maxTokens: numberFlag(args.flags, 'max-tokens') ?? 2000,
        branch: stringFlag(args.flags, 'branch'),
      });

  if (refs.length === 0 && query) {
    const formatted = hits.length > 0 ? formatRecallHits(hits, boolFlag(args.flags, 'compact')) : '';
    recordRecallStat({
      vaultDir,
      homeDir,
      project,
      harness: stringFlag(args.flags, 'harness') ?? 'cli',
      query,
      hits: hits.length,
      tokens: formatted ? estimateTokens(formatted) : 0,
    });
  }

  const missing = missingRefs(memory, units, refs);
  if (boolFlag(args.flags, 'json')) {
    console.log(JSON.stringify({ project, count: hits.length, hits, ...(refs.length > 0 ? { missing } : {}) }, null, 2));
    return 0;
  }

  const found = hits.length > 0 ? [formatRecallHits(hits, boolFlag(args.flags, 'compact'))] : [];
  console.log(spotlightWrap(project, [...found, ...missing].join('\n') || 'No matching memory entries.'));
  return 0;
}

export async function cmdMcp(args: ParsedArgs): Promise<number> {
  const homeDir = stringFlag(args.flags, 'home');
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const config = loadVaultConfig(vaultDir);
  const project = validateKebabSlug(stringFlag(args.flags, 'project') ?? config.defaultProject, 'project');
  const device = defaultDeviceSlug(stringFlag(args.flags, 'device-id'), machine.deviceId);
  const harness = stringFlag(args.flags, 'harness') ?? 'mcp';

  return startMcpStdioServer({ vaultDir, project, device, harness, homeDir, workspaceDir: process.cwd() });
}
