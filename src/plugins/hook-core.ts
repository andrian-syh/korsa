import fs from 'node:fs';
import path from 'node:path';
import { loadVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { loadProjectMemory } from '../core/memory.js';
import { isPlaneATarget } from '../core/plane-a.js';
import { escapeSpotlightText, spotlightWrap } from '../core/recall.js';
import { loadConflicts } from '../sync/sync-store.js';
import type { PluginContext } from './shared.js';

const MAX_CONTEXT_CHARS = 1_000;

function alreadyInAgentsMd(workspaceDir: string, summaries: readonly string[]): boolean {
  const agentsMd = path.join(workspaceDir, 'AGENTS.md');
  if (!fs.existsSync(agentsMd)) return false;
  const content = normalizeLf(fs.readFileSync(agentsMd, 'utf8'));
  return summaries.every((s) => content.includes(s) || content.includes(escapeSpotlightText(s)));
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

/** Codex ignores spaces before a header. */
const PATCH_TARGET_RE = /^\s*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

/** File paths an `apply_patch` style patch writes or deletes. */
export function patchTargets(patch: string): string[] {
  return [...patch.matchAll(PATCH_TARGET_RE)].map((m) => m[1].trim());
}

/**
 * Reason to block a direct write into Plane A, or `undefined` to allow it. A direct write skips the
 * secret scan, the check that the vault still compiles, and the history a person needs to undo it.
 */
export function vaultWriteReason(paths: readonly string[], vaultDir: string, cwd = vaultDir): string | undefined {
  if (!paths.some((p) => p && isPlaneATarget(path.resolve(cwd, p), vaultDir))) return undefined;
  return (
    'Korsa blocked a direct edit of a vault file, because it would skip the checks and the history. ' +
    'For memory use korsa_memory_add, korsa_memory_patch, korsa_decision_add, or korsa_handoff_set. ' +
    'For a rule, skill, agent, or invariants use korsa_file_read, then korsa_file_change. ' +
    'Without these tools use "korsa mem" and "korsa file". Settings, hooks, and MCP servers are for the person to change.'
  );
}
