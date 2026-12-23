import fs from 'node:fs';
import path from 'node:path';
import { loadVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { loadProjectMemory } from '../core/memory.js';
import { isPlaneATarget } from '../core/plane-a.js';
import { spotlightWrap } from '../core/recall.js';
import { findSecrets } from '../core/secrets.js';
import { loadConflicts } from '../sync/sync-store.js';
import type { PluginContext } from './shared.js';

const MAX_CONTEXT_CHARS = 1_000;

function alreadyInAgentsMd(workspaceDir: string, summaries: readonly string[]): boolean {
  const agentsMd = path.join(workspaceDir, 'AGENTS.md');
  if (!fs.existsSync(agentsMd)) return false;
  const content = normalizeLf(fs.readFileSync(agentsMd, 'utf8'));
  return summaries.every((s) => content.includes(s));
}

/**
 * Text a session starts with: open handoffs that AGENTS.md does not already carry, and queued Drive
 * conflicts. After a compaction the handoff is always repeated, because the earlier copy may be gone.
 */
export function buildSessionContext(ctx: PluginContext, afterCompaction: boolean, workspaceDir = ctx.vaultDir): string {
  const memory = loadProjectMemory(ctx.vaultDir, ctx.project);
  const conflicts = loadConflicts(loadVaultConfig(ctx.vaultDir).vault.id, ctx.homeDir);
  const active = memory.working.filter((w) => w.status !== 'completed').slice(0, 2);
  const lines: string[] = [];
  if (active.length > 0 && (afterCompaction || !alreadyInAgentsMd(workspaceDir, active.map((w) => w.summary)))) {
    const handoffs = active.map((w) => `- [${w.device} | ${w.branch}] ${w.summary}`).join('\n').slice(0, MAX_CONTEXT_CHARS);
    lines.push(`Korsa active handoff (${ctx.project}):`, spotlightWrap(ctx.project, handoffs));
  }
  if (conflicts.length > 0) {
    lines.push(`Korsa Drive conflicts queued (${conflicts.length}): run "korsa cloud conflicts".`);
  }
  if (afterCompaction) {
    lines.push(`Call korsa_recall (project "${ctx.project}") for details lost in compaction.`);
  }
  return lines.join('\n');
}

const PATCH_TARGET_RE = /^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm;

/** File paths an `apply_patch` style patch writes. */
export function patchTargets(patch: string): string[] {
  return [...patch.matchAll(PATCH_TARGET_RE)].map((m) => m[1].trim());
}

/** Reason to block a write that would put a literal secret into Plane A, or `undefined` to allow it. */
export function secretWriteReason(
  write: { paths: readonly string[]; texts: readonly unknown[]; cwd?: string },
  vaultDir: string,
): string | undefined {
  const base = write.cwd ?? vaultDir;
  if (!write.paths.some((p) => p && isPlaneATarget(path.resolve(base, p), vaultDir))) return undefined;
  const hits = findSecrets(write.texts.filter((t): t is string => typeof t === 'string').join('\n'));
  if (hits.length === 0) return undefined;
  return `Korsa blocked a literal secret in a vault write (${hits.join(', ')}). Use a \${ENV_VAR} placeholder instead.`;
}
