import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncClaudeNativeMemoryPointer } from '../adapters/claude-native-memory.js';
import { AUTOSTART_PROBLEMS, autostartState } from '../core/autostart.js';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { applyPlannedWrites, checkDrift, getLockFilePath, updateManagedGitignore } from '../core/fs-atomic.js';
import { checkWorkspaceCodeRefs } from '../core/lint.js';
import { resolveInside, resolvePlaneAPaths, resolvePlaneBPaths } from '../core/paths.js';
import { readRecallStats } from '../core/recall-stats.js';
import { planSync } from '../core/sync-plan.js';
import type { CompileScope, Diagnostic, HarnessId } from '../core/types.js';
import { boolFlag, csvFlag, stringFlag, type ParsedArgs } from './args.js';
import { initVault, parseProviders } from './init.js';
import { runCompilePipeline } from './pipeline.js';
import { measureSession } from './session-cost.js';
import { projectFlag } from './project.js';

function resolvePaths(flags: Record<string, string | boolean>) {
  const homeDir = path.resolve(stringFlag(flags, 'home') ?? os.homedir());
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const workspaceDir = path.resolve(stringFlag(flags, 'workspace') ?? vaultDir);
  const scopeRaw = boolFlag(flags, 'global') ? 'global' : (stringFlag(flags, 'scope') ?? 'project');
  if (scopeRaw !== 'project' && scopeRaw !== 'global') {
    throw new Error(`Invalid --scope "${scopeRaw}": expected project | global`);
  }
  const targets = [...csvFlag(flags, 'target'), ...csvFlag(flags, 'targets')] as HarnessId[];
  return {
    homeDir,
    vaultDir,
    workspaceDir,
    project: projectFlag(flags, vaultDir),
    scope: scopeRaw as CompileScope,
    targets: targets.length > 0 ? targets : undefined,
    strict: boolFlag(flags, 'strict'),
    force: boolFlag(flags, 'force'),
    outDir: stringFlag(flags, 'out'),
    dryRun: boolFlag(flags, 'dry-run'),
    asJson: boolFlag(flags, 'json'),
    pruneOrphans: !boolFlag(flags, 'no-prune'),
  };
}

function printDiagnostics(diagnostics: readonly Diagnostic[]): void {
  for (const d of diagnostics) {
    const tag = d.severity.toUpperCase();
    const loc = d.path ? ` (${d.path})` : '';
    const line = `[${tag}] ${d.code}${loc}: ${d.message}`;
    if (d.severity === 'error') console.error(line);
    else if (d.severity === 'warn') console.warn(line);
    else console.log(line);
  }
}

export function cmdInit(args: ParsedArgs): number {
  const vaultDir = path.resolve(args.positional[0] ?? stringFlag(args.flags, 'vault') ?? process.cwd());
  const sync = parseProviders(csvFlag(args.flags, 'sync'));
  const targets = [...csvFlag(args.flags, 'target'), ...csvFlag(args.flags, 'targets')] as HarnessId[];
  const res = initVault({
    vaultDir,
    vaultName: stringFlag(args.flags, 'name'),
    project: stringFlag(args.flags, 'project'),
    sync,
    targets: targets.length > 0 ? targets : undefined,
    force: boolFlag(args.flags, 'force'),
    homeDir: stringFlag(args.flags, 'home'),
  });

  if (boolFlag(args.flags, 'json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`Initialized Korsa vault "${res.vaultId}" at ${res.vaultDir} (project: ${res.project})`);
    console.log(`Created ${res.created.length} file(s), skipped ${res.skipped.length}.`);
    if (res.skipped.includes('korsa.yaml')) console.log('The vault keeps its korsa.yaml. Change it with "korsa config set".');
  }
  return 0;
}

export async function cmdSync(args: ParsedArgs): Promise<number> {
  const opts = resolvePaths(args.flags);
  const wantGitignore = boolFlag(args.flags, 'gitignore');
  if (wantGitignore && opts.scope === 'global') {
    throw new Error('--gitignore works only in project scope (not --global)');
  }
  const compiled = await runCompilePipeline({
    vaultDir: opts.vaultDir,
    workspaceDir: opts.workspaceDir,
    project: opts.project,
    scope: opts.scope,
    targets: opts.targets,
    strict: opts.strict,
    homeDir: opts.homeDir,
    refreshCatalog: !opts.dryRun,
  });

  if (!compiled.ok) {
    if (opts.asJson) {
      console.log(JSON.stringify({ ok: false, diagnostics: compiled.allDiagnostics, budget: compiled.budget }, null, 2));
    } else {
      printDiagnostics(compiled.allDiagnostics);
    }
    return 1;
  }

  if (opts.dryRun) {
    if (opts.asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dryRun: true,
            ...(wantGitignore ? { gitignore: true } : {}),
            planned: compiled.writes.map((w) => ({ path: w.path, harness: w.harness, kind: w.kind })),
            diagnostics: compiled.allDiagnostics,
          },
          null,
          2,
        ),
      );
    } else {
      printDiagnostics(compiled.allDiagnostics);
      console.log(`Dry run: ${compiled.writes.length} planned output(s) for project "${compiled.ir.project}".`);
    }
    return 0;
  }

  const writeRes = await applyPlannedWrites(opts.workspaceDir, compiled.writes, {
    scope: opts.scope,
    homeDir: opts.homeDir,
    outDir: opts.outDir,
    pruneOrphans: opts.pruneOrphans,
    force: opts.force,
    activeHarnesses: compiled.activeHarnesses,
    project: compiled.ir.project,
  });

  const targetRoot = opts.outDir ? resolveInside(opts.workspaceDir, opts.outDir, 'Output directory') : opts.workspaceDir;
  const gitignore = wantGitignore
    ? updateManagedGitignore(targetRoot, getLockFilePath(targetRoot, 'project', opts.homeDir))
    : undefined;

  const claudeNativeMemory = boolFlag(args.flags, 'claude-native-memory')
    ? syncClaudeNativeMemoryPointer({
        workspaceDir: opts.workspaceDir,
        vaultDir: opts.vaultDir,
        project: compiled.ir.project,
        homeDir: opts.homeDir,
      })
    : undefined;

  if (opts.asJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          project: compiled.ir.project,
          scope: opts.scope,
          ...writeRes,
          ...(gitignore ? { gitignore } : {}),
          ...(claudeNativeMemory ? { claudeNativeMemory } : {}),
          diagnostics: compiled.allDiagnostics,
        },
        null,
        2,
      ),
    );
  } else {
    printDiagnostics(compiled.allDiagnostics);
    if (gitignore) {
      console.log(`Gitignore block: ${gitignore.status} (${gitignore.count} entries)`);
    }
    if (claudeNativeMemory) {
      console.log(
        `Claude native memory pointer: ${claudeNativeMemory.status}${claudeNativeMemory.path ? ` (${claudeNativeMemory.path})` : ''}${claudeNativeMemory.reason ? ` — ${claudeNativeMemory.reason}` : ''}`,
      );
    }
    for (const backup of writeRes.backups) console.log(`Comments and layout were rewritten; original saved at ${backup}`);
    console.log(
      `Synced "${compiled.ir.project}" (${opts.scope}): ${writeRes.written.length} written, ${writeRes.skipped.length} unchanged, ${writeRes.pruned.length} pruned.`,
    );
  }
  return 0;
}

export async function cmdBuild(args: ParsedArgs): Promise<number> {
  const opts = resolvePaths(args.flags);
  if (opts.scope === 'global') {
    throw new Error('korsa build writes to an output folder and has no global scope; preview with "korsa sync --global --dry-run"');
  }
  const outDir = opts.outDir ?? '.korsa-build';
  const compiled = await runCompilePipeline({
    vaultDir: opts.vaultDir,
    workspaceDir: opts.workspaceDir,
    project: opts.project,
    scope: opts.scope,
    targets: opts.targets,
    strict: opts.strict,
    homeDir: opts.homeDir,
    refreshCatalog: false,
  });

  if (!compiled.ok) {
    if (opts.asJson) {
      console.log(JSON.stringify({ ok: false, diagnostics: compiled.allDiagnostics }, null, 2));
    } else {
      printDiagnostics(compiled.allDiagnostics);
    }
    return 1;
  }

  const writeRes = await applyPlannedWrites(opts.workspaceDir, compiled.writes, {
    scope: opts.scope,
    homeDir: opts.homeDir,
    outDir,
    pruneOrphans: opts.pruneOrphans,
    force: opts.force,
  });

  if (opts.asJson) {
    console.log(JSON.stringify({ ok: true, outDir, ...writeRes, diagnostics: compiled.allDiagnostics }, null, 2));
  } else {
    printDiagnostics(compiled.allDiagnostics);
    console.log(`Built "${compiled.ir.project}" into ${outDir}: ${writeRes.written.length} written, ${writeRes.skipped.length} unchanged.`);
  }
  return 0;
}

const UPDATE_HINT = 'To update these files, run "korsa sync" with the same options. It replaces edits made in them, so copy what you want to keep into the vault first.';

export async function cmdCheck(args: ParsedArgs): Promise<number> {
  const opts = resolvePaths(args.flags);
  const compiled = await runCompilePipeline({
    vaultDir: opts.vaultDir,
    workspaceDir: opts.workspaceDir,
    project: opts.project,
    scope: opts.scope,
    targets: opts.targets,
    strict: opts.strict,
    homeDir: opts.homeDir,
    refreshCatalog: false,
  });

  const drift = checkDrift(opts.workspaceDir, compiled.writes, {
    scope: opts.scope,
    homeDir: opts.homeDir,
    outDir: opts.outDir,
    activeHarnesses: compiled.activeHarnesses,
  });

  const checkCodeRefs =
    opts.scope === 'project' &&
    stringFlag(args.flags, 'workspace') !== undefined &&
    path.resolve(opts.workspaceDir) !== path.resolve(opts.vaultDir);
  const codeDiags = checkCodeRefs ? checkWorkspaceCodeRefs(opts.vaultDir, compiled.memory, opts.workspaceDir) : [];
  const diagnostics = [...compiled.allDiagnostics, ...codeDiags];
  const strictFail = opts.strict && codeDiags.length > 0;
  const ok = compiled.ok && !strictFail && drift.ok;
  if (opts.asJson) {
    console.log(JSON.stringify({ ok, drift, budget: compiled.budget, diagnostics }, null, 2));
  } else {
    printDiagnostics(diagnostics);
    if (!drift.ok) {
      if (drift.missing.length > 0) console.error(`DRIFT missing: ${drift.missing.join(', ')}`);
      if (drift.modified.length > 0) console.error(`DRIFT modified/orphan: ${drift.modified.join(', ')}`);
      console.error(UPDATE_HINT);
    } else if (ok) {
      console.log(`Check OK for "${compiled.ir.project}" (${compiled.writes.length} files in sync).`);
    }
  }
  return ok ? 0 : 1;
}

export async function cmdBudget(args: ParsedArgs): Promise<number> {
  const opts = resolvePaths(args.flags);
  const compiled = await runCompilePipeline({
    vaultDir: opts.vaultDir,
    workspaceDir: opts.workspaceDir,
    project: opts.project,
    scope: opts.scope,
    targets: opts.targets,
    strict: opts.strict,
    homeDir: opts.homeDir,
    refreshCatalog: false,
  });

  const session = measureSession({ ...opts, project: compiled.ir.project, targets: compiled.ir.config.targets, writes: compiled.writes });
  const recallStats = readRecallStats({ vaultDir: opts.vaultDir, homeDir: opts.homeDir, project: compiled.ir.project });
  if (opts.asJson) {
    console.log(JSON.stringify({ ...compiled.budget, session, recallStats }, null, 2));
  } else {
    const m = compiled.budget.metrics;
    const l = compiled.budget.limits;
    console.log(`Budget report for "${compiled.ir.project}" (${opts.scope}): ${compiled.budget.ok ? 'PASS' : 'FAIL'}`);
    console.log(`  AGENTS.md:        ${m.rootAgentsLines}/${l.agentsMdMaxLines} lines, ${m.rootAgentsBytes}/${l.agentsMdMaxBytes} B`);
    console.log(`  Codex chain:      ${m.codexTotalChainBytes}/${l.codexMaxChainBytes} B (safe ${l.codexSafeChainBytes} B)`);
    console.log(`  Skill catalog:    ${m.canonicalSkillCatalogChars}/${l.codexMaxSkillChars} chars`);
    console.log(`  Antigravity tok:  ${m.antigravityAggregateTokens}/${l.antigravityEffectiveTokens} tok`);
    console.log(`  Claude agent tok: ${m.claudeAgentTokens}/${l.claudeEffectiveAgentTokens} tok`);
    if (compiled.budget.demoted.length > 0) {
      console.log(`  Demoted rules:    ${compiled.budget.demoted.join(', ')}`);
    }
    console.log('Added to the start of a session, in estimated tokens:');
    for (const { harness, instructions, skills, tools } of session.agents) {
      console.log(`  ${`${harness}:`.padEnd(17)} ${instructions + skills + tools} (instructions ${instructions}, skill list ${skills}, korsa tools ${tools})`);
    }
    console.log(`  A memory search adds about ${session.memory.perSearch}. The whole memory of the project has ${session.memory.all}.`);
    if (recallStats.searches > 0) {
      console.log(
        `  Observed searches: ${recallStats.searches}, avg ${recallStats.avgTokens} tok/search, ${recallStats.zeroHits} empty.`,
      );
      if (recallStats.blindSpots.length > 0) {
        const top = recallStats.blindSpots.map((b) => `"${b.query}" (${b.count})`).join(', ');
        console.log(`  Zero-hit queries:  ${top}`);
      }
    }
    printDiagnostics(compiled.budget.diagnostics);
  }
  return compiled.budget.ok ? 0 : 1;
}

export async function cmdDoctor(args: ParsedArgs): Promise<number> {
  const opts = resolvePaths(args.flags);
  const planeA = resolvePlaneAPaths(opts.vaultDir);
  const planeB = resolvePlaneBPaths({ homeDir: opts.homeDir });
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

  const hasConfig = fs.existsSync(planeA.vaultConfigFile);
  checks.push({
    name: 'vault-config',
    ok: hasConfig,
    detail: hasConfig ? planeA.vaultConfigFile : `Missing korsa.yaml at ${planeA.vaultConfigFile} (run "korsa init")`,
  });

  checks.push({
    name: 'plane-b-paths',
    ok: true,
    detail: `config=${planeB.configDir} | cache=${planeB.cacheDir} | state=${planeB.stateDir}`,
  });
  const autostart = autostartState(opts.homeDir);
  if (autostart.enabled) {
    checks.push({
      name: 'start-at-login',
      ok: autostart.problems.length === 0,
      detail: autostart.problems.map((p) => AUTOSTART_PROBLEMS[p]).join(' ') || `on, port ${autostart.entry?.port}`,
    });
  }

  let diagnostics: Diagnostic[] = [];
  /** One broken part must not hide what the other checks find. */
  const attempt = async (name: string, run: () => Promise<void> | void) => {
    try {
      await run();
    } catch (err) {
      checks.push({ name, ok: false, detail: (err as Error).message });
    }
  };
  let isReadable = false;
  if (hasConfig) {
    await attempt('korsa.yaml', () => {
      const cfg = loadVaultConfig(opts.vaultDir);
      isReadable = true;
      checks.push({
        name: 'storage-mode',
        ok: true,
        detail: `memory=on, sync=${planSync(cfg.storage).mode}, targets=[${cfg.targets.join(', ')}]`,
      });
    });
  }
  if (isReadable) {
    await attempt('compile-and-budget', async () => {
      const compiled = await runCompilePipeline({
        vaultDir: opts.vaultDir,
        workspaceDir: opts.workspaceDir,
        project: opts.project,
        scope: opts.scope,
        targets: opts.targets,
        strict: opts.strict,
        homeDir: opts.homeDir,
        refreshCatalog: false,
      });
      diagnostics = compiled.allDiagnostics;
      const count = (severity: Diagnostic['severity']) => diagnostics.filter((d) => d.severity === severity).length;
      checks.push({
        name: 'compile-and-budget',
        ok: compiled.ok,
        detail: `${compiled.writes.length} planned writes, ${count('error')} error(s), ${count('warn')} warning(s)`,
      });
      const drift = checkDrift(opts.workspaceDir, compiled.writes, {
        scope: opts.scope,
        homeDir: opts.homeDir,
        activeHarnesses: compiled.activeHarnesses,
      });
      checks.push({
        name: 'workspace-drift',
        ok: drift.ok,
        detail: drift.ok ? 'All generated projections match lock' : `${drift.missing.length} missing, ${drift.modified.length} modified. ${UPDATE_HINT}`,
      });
    });
  }

  const ok = checks.every((c) => c.ok);
  if (opts.asJson) {
    console.log(JSON.stringify({ ok, checks, diagnostics }, null, 2));
  } else {
    for (const c of checks) console.log(`[${c.ok ? 'OK' : 'FAIL'}] ${c.name}: ${c.detail}`);
    printDiagnostics(diagnostics);
  }
  return ok ? 0 : 1;
}
