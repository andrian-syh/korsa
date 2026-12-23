import os from 'node:os';
import path from 'node:path';
import { createBuiltinRegistry } from '../adapters/index.js';
import { enforceBudgets, estimateTokens } from '../core/budget.js';
import { atomicWriteFileSync, getLockFilePath, readLockFile } from '../core/fs-atomic.js';
import { lintVault } from '../core/lint.js';
import { loadCanonicalIR } from '../core/loader.js';
import { loadProjectMemory, renderProjectCatalog, type LoadedProjectMemory } from '../core/memory.js';
import { reconcileMergedWrites } from '../core/merge-ownership.js';
import { resolvePlaneAPaths } from '../core/paths.js';
import type {
  AdapterContext,
  BudgetReport,
  CanonicalIR,
  CompileScope,
  Diagnostic,
  HarnessId,
  PlannedWrite,
} from '../core/types.js';

export interface CompilePipelineOptions {
  vaultDir: string;
  workspaceDir?: string;
  project?: string;
  scope?: CompileScope;
  targets?: HarnessId[];
  strict?: boolean;
  homeDir?: string;
  refreshCatalog?: boolean;
}

export interface CompilePipelineResult {
  ir: CanonicalIR;
  memory: LoadedProjectMemory;
  writes: PlannedWrite[];
  /** Harnesses whose earlier outputs this compile may prune; `undefined` means all. */
  activeHarnesses?: string[];
  budget: BudgetReport;
  lintDiagnostics: Diagnostic[];
  adapterDiagnostics: Diagnostic[];
  allDiagnostics: Diagnostic[];
  ok: boolean;
}

function buildWorkingSummary(memory: LoadedProjectMemory): string {
  const active = memory.working.filter((w) => w.status !== 'completed');
  if (active.length === 0) return '';
  return active
    .slice(0, 3)
    .map((w) => `- [${w.device} | ${w.branch} | ${w.updatedAt || 'recent'}] ${w.summary}`)
    .join('\n');
}

function buildCatalogPointer(memory: LoadedProjectMemory): string {
  const activeTopics = memory.topics.filter((t) => t.status === 'active').length;
  const activeDecisions = memory.decisions.filter((d) => d.status === 'accepted' || d.status === 'active').length;
  return [
    `- Catalog index: \`projects/${memory.project}/catalog.yaml\` (${activeTopics} topics, ${activeDecisions} decisions).`,
    `- Query on demand via MCP \`korsa_recall\` or \`korsa recall "<query>" --project ${memory.project}\`.`,
  ].join('\n');
}

export async function runCompilePipeline(options: CompilePipelineOptions): Promise<CompilePipelineResult> {
  const vaultDir = path.resolve(options.vaultDir);
  const workspaceDir = path.resolve(options.workspaceDir ?? vaultDir);
  const scope: CompileScope = options.scope ?? 'project';
  const strict = options.strict ?? false;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());

  const ir = loadCanonicalIR({ vaultDir, workspaceDir, project: options.project });
  const memory = loadProjectMemory(vaultDir, ir.project);

  if (options.refreshCatalog) {
    const planeA = resolvePlaneAPaths(vaultDir);
    const catalogAbs = path.join(planeA.projectsDir, ir.project, 'catalog.yaml');
    atomicWriteFileSync(catalogAbs, renderProjectCatalog(memory));
  }

  const targets = options.targets && options.targets.length > 0 ? options.targets : ir.config.targets;
  const effectiveConfig = { ...ir.config, targets };
  const effectiveIr: CanonicalIR = { ...ir, config: effectiveConfig };

  const ctx: AdapterContext = {
    vaultDir,
    workspaceDir,
    project: ir.project,
    scope,
    targets,
    strict,
    homeDir,
    config: effectiveConfig,
    estimateTokens: (text: string) => estimateTokens(text, effectiveConfig.tokenEstimator),
    renderWorkingSummary: () => buildWorkingSummary(memory),
    renderCatalogPointer: () => buildCatalogPointer(memory),
  };

  const registry = createBuiltinRegistry();
  const planned = await registry.planAll(effectiveIr, ctx);
  const activeHarnesses = options.targets?.length
    // Files that several agents share stay, because the agents left out may still need them.
    ? ['universal', ...options.targets]
    : scope === 'global'
      ? ['shared', ...targets]
      : undefined;
  const lock = readLockFile(getLockFilePath(workspaceDir, scope, homeDir));
  const merged = reconcileMergedWrites(planned.writes, lock, { workspaceDir, scope, activeHarnesses });
  const adapterDiagnostics = [...planned.diagnostics, ...merged.diagnostics];
  const { writes, report: budget } = enforceBudgets(merged.writes, effectiveConfig, { strict, scope });
  const lintDiagnostics = lintVault(effectiveIr, new Date(), memory);

  const allDiagnostics = [...adapterDiagnostics, ...budget.diagnostics, ...lintDiagnostics];
  const hasError = allDiagnostics.some((d) => d.severity === 'error');
  const hasWarn = allDiagnostics.some((d) => d.severity === 'warn');

  return {
    ir: effectiveIr,
    memory,
    writes,
    activeHarnesses,
    budget,
    lintDiagnostics,
    adapterDiagnostics,
    allDiagnostics,
    ok: !hasError && (!strict || !hasWarn),
  };
}

/** Compiles the vault to check a change to `relPath`, with the project that owns the file. */
export function vaultValidator(
  ctx: { vaultDir: string; homeDir?: string; project?: string },
  relPath: string,
): () => Promise<CompilePipelineResult> {
  const owner = /^projects\/([^/]+)\//.exec(relPath)?.[1];
  return () => runCompilePipeline({ vaultDir: ctx.vaultDir, homeDir: ctx.homeDir, project: owner ?? ctx.project });
}

/** Compiles every project that an import touches, so a broken file in any of them stops it. */
export function importValidator(
  ctx: { vaultDir: string; homeDir?: string; project?: string },
  rows: ReadonlyArray<{ target?: string }>,
): () => Promise<void> {
  const owners = new Map(rows.map(({ target = '' }) => [/^projects\/([^/]+)\//.exec(target)?.[1], target]));
  return async () => {
    for (const target of owners.size > 0 ? owners.values() : ['']) await vaultValidator(ctx, target)();
  };
}
