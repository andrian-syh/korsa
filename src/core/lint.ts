import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { countLines, DEFAULT_LINT_LIMITS } from './budget.js';
import { buildLinkGraph } from './links.js';
import { liveEntries, loadProjectMemory, type LoadedProjectMemory } from './memory.js';
import { assertNoSymlinkEscape, resolveInside } from './paths.js';
import { buildRecallUnits } from './recall.js';
import { unknownKeys } from './settings.js';
import { compareAscii } from './sort.js';
import type { CanonicalIR, Diagnostic } from './types.js';

export const CORE_INVARIANTS_MAX_BYTES = 4_000;

const DAY_MS = 86_400_000;
const DEVICE_PATH_RE = /\b[A-Za-z]:[\\/][A-Za-z]|(?:\/Users|\/home)\/[A-Za-z][\w.-]*\//;
const TYPED_LINK_RE = /\b(rule|skill|agent|topic)\s+`([a-z0-9]+(?:-[a-z0-9]+)*)`/g;
const ENTRY_CITATION_RE = /`([a-z0-9]+(?:-[a-z0-9]+)*)#([a-f0-9]{6})`/g;

/**
 * Lints Plane A vault sources for structural rot, cross-device portability hazards,
 * stale working plans, topic bloat, ID collisions, dangling typed links, and agentskills.io depth violations.
 */
export function lintVault(
  ir: CanonicalIR,
  now: Date = new Date(),
  memory: LoadedProjectMemory = loadProjectMemory(ir.vaultDir, ir.project),
): Diagnostic[] {
  const limits = { ...DEFAULT_LINT_LIMITS, ...(ir.config.lint ?? {}) };
  const diagnostics: Diagnostic[] = [];

  const configFile = path.join(ir.vaultDir, 'korsa.yaml');
  for (const key of fs.existsSync(configFile) ? unknownKeys(YAML.parse(fs.readFileSync(configFile, 'utf8'))) : []) {
    diagnostics.push({
      severity: 'warn',
      code: 'UNKNOWN_SETTING',
      harness: 'core',
      path: 'korsa.yaml',
      message: `korsa.yaml has "${key}", which korsa does not know and ignores. \`korsa config list\` shows every setting`,
    });
  }

  if (ir.globalInvariants) {
    const lines = countLines(ir.globalInvariants);
    if (lines > limits.coreInvariantsMaxLines) {
      diagnostics.push({
        severity: 'warn',
        code: 'CORE_INVARIANTS_OVER_TARGET',
        harness: 'core',
        path: 'core/invariants.md',
        message: `core/invariants.md has ${lines} lines (target <= ${limits.coreInvariantsMaxLines})`,
      });
    }
  }

  const combinedCoreBytes =
    Buffer.byteLength(ir.globalInvariants, 'utf8') + Buffer.byteLength(ir.projectInvariants, 'utf8');
  if (combinedCoreBytes > CORE_INVARIANTS_MAX_BYTES) {
    diagnostics.push({
      severity: 'warn',
      code: 'CORE_MEMORY_OVER_BUDGET',
      harness: 'core',
      path: 'core/invariants.md',
      message: `Active core + project invariants total ${combinedCoreBytes} B (target <= ${CORE_INVARIANTS_MAX_BYTES} B)`,
    });
  }

  for (const rule of ir.rules) {
    if (rule.trigger === 'always_on') {
      const missed = ir.config.targets.filter(
        (t) =>
          (!rule.harnesses?.length || rule.harnesses.includes(t)) &&
          (t === 'cursor' || t === 'copilot' || (t === 'codex' && !rule.subdir)),
      );
      if (missed.length > 0) {
        diagnostics.push({
          severity: 'warn',
          code: 'ALWAYS_ON_NOT_DELIVERED',
          harness: 'core',
          path: rule.sourcePath,
          message: `always_on rule "${rule.id}" does not reach ${missed.join(', ')}; move it to invariants.md so AGENTS.md carries it`,
        });
      }
    }
    const hit = DEVICE_PATH_RE.exec(rule.body);
    if (hit) {
      diagnostics.push({
        severity: 'warn',
        code: 'DEVICE_PATH',
        harness: 'core',
        path: rule.sourcePath,
        message: `Rule "${rule.id}" contains machine-specific path "${hit[0]}"; use workspace-relative paths instead`,
      });
    }
  }

  for (const skill of ir.skills) {
    if (skill.compatibility && skill.compatibility.length > 500) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_COMPATIBILITY_TOO_LONG',
        harness: 'universal',
        path: skill.sourcePath,
        message: `Skill "${skill.name}" compatibility field is ${skill.compatibility.length} chars (agentskills.io cap: 500)`,
      });
    }
    for (const extra of skill.extraFiles) {
      const parts = extra.relPath.split('/');
      if (parts[0] === 'references' && parts.length > 2) {
        diagnostics.push({
          severity: 'warn',
          code: 'SKILL_RESOURCE_DEPTH',
          harness: 'universal',
          path: `skills/${skill.name}/${extra.relPath}`,
          message: `Skill reference "${extra.relPath}" is nested >1 level deep (agentskills.io recommends 1 level deep)`,
        });
      }
    }
  }

  // Build known symbol index for typed-link and topic#id citation verification (ctx Rule 03a).
  const ruleIds = new Set(ir.rules.map((r) => r.id));
  const skillNames = new Set(ir.skills.map((s) => s.name));
  const agentNames = new Set(ir.agents.map((a) => a.name));
  const topicKnownIds = new Map<string, Set<string>>();
  for (const t of memory.topics) {
    const ids = topicKnownIds.get(t.slug) ?? new Set<string>();
    for (const e of t.entries) {
      ids.add(e.id);
      for (const sup of e.supersedes) ids.add(sup);
    }
    topicKnownIds.set(t.slug, ids);
  }

  const checkLinksInText = (text: string, sourcePath: string) => {
    TYPED_LINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TYPED_LINK_RE.exec(text)) !== null) {
      const [, kind, slug] = m;
      const exists =
        (kind === 'rule' && ruleIds.has(slug)) ||
        (kind === 'skill' && skillNames.has(slug)) ||
        (kind === 'agent' && agentNames.has(slug)) ||
        (kind === 'topic' && topicKnownIds.has(slug));
      if (!exists) {
        diagnostics.push({
          severity: 'warn',
          code: 'LINK_UNRESOLVED',
          harness: 'core',
          path: sourcePath,
          message: `Unresolved link "${kind} \`${slug}\`" in ${sourcePath}`,
        });
      }
    }
    ENTRY_CITATION_RE.lastIndex = 0;
    while ((m = ENTRY_CITATION_RE.exec(text)) !== null) {
      const [, slug, id] = m;
      const ids = topicKnownIds.get(slug);
      if (!ids || !ids.has(id)) {
        diagnostics.push({
          severity: 'warn',
          code: 'LINK_UNRESOLVED',
          harness: 'core',
          path: sourcePath,
          message: `Unresolved citation \`${slug}#${id}\` in ${sourcePath}`,
        });
      }
    }
  };

  for (const rule of ir.rules) checkLinksInText(rule.body, rule.sourcePath);
  for (const skill of ir.skills) checkLinksInText(skill.body, skill.sourcePath);

  for (const topic of memory.topics) {
    const live = liveEntries(topic.entries);
    const bytes = fs.statSync(topic.sourcePath).size;

    for (const id of topic.idCollisions) {
      diagnostics.push({
        severity: 'warn',
        code: 'TOPIC_ID_COLLISION',
        harness: 'core',
        path: topic.relPath,
        message: `Topic "${topic.slug}" has two distinct entries sharing id "${id}"; reword the newer one`,
      });
    }

    if (topic.unreadLines > 0) {
      diagnostics.push({
        severity: 'warn',
        code: 'TOPIC_LINE_UNREAD',
        harness: 'core',
        path: topic.relPath,
        message: `Topic "${topic.slug}" has ${topic.unreadLines} line(s) without an id, which no agent sees; add each fact with \`korsa mem add\` and delete the line`,
      });
    }

    if (bytes > limits.topicMaxBytes || live.length > limits.topicMaxLiveEntries) {
      diagnostics.push({
        severity: 'warn',
        code: 'TOPIC_OVER_BUDGET',
        harness: 'core',
        path: topic.relPath,
        message: `Topic "${topic.slug}" has ${bytes} B and ${live.length} live entries (budget: ${limits.topicMaxBytes} B / ${limits.topicMaxLiveEntries} entries); split or compact`,
      });
    }

    for (const entry of live) {
      checkLinksInText(entry.text, `${topic.relPath}#${entry.id}`);
      const hit = DEVICE_PATH_RE.exec(entry.text);
      if (hit) {
        diagnostics.push({
          severity: 'warn',
          code: 'DEVICE_PATH',
          harness: 'core',
          path: `${topic.relPath}#${entry.id}`,
          message: `Live topic entry names machine-specific path "${hit[0]}"`,
        });
      }
    }
  }

  for (const w of memory.working) {
    if (w.status !== 'active') continue;
    const ms = Date.parse(w.updatedAt);
    if (Number.isNaN(ms)) continue;
    const ageDays = Math.floor((now.getTime() - ms) / DAY_MS);
    if (ageDays > limits.workingStaleDays) {
      diagnostics.push({
        severity: 'warn',
        code: 'WORKING_HANDOFF_STALE',
        harness: 'core',
        path: w.relPath,
        message: `Working handoff "${w.device}" is active but ${ageDays} days old (limit: ${limits.workingStaleDays} days)`,
      });
    }
  }

  return diagnostics;
}

/** Verifies that code paths cited in memory that agents still see exist in `workspaceDir`, or in the vault itself. */
export function checkWorkspaceCodeRefs(
  vaultDir: string,
  memory: LoadedProjectMemory,
  workspaceDir: string,
): Diagnostic[] {
  const graph = buildLinkGraph(vaultDir, memory);
  // A replaced decision or a finished handoff may name code that is gone, and nobody edits either.
  const current = new Set(buildRecallUnits(memory).map((unit) => unit.ref));
  const existsIn = (root: string, rel: string) => {
    try {
      const abs = resolveInside(root, rel, 'Code reference');
      assertNoSymlinkEscape(root, abs, 'Code reference');
      return fs.existsSync(abs);
    } catch {
      return false;
    }
  };
  const seen = new Set<string>();
  const diagnostics: Diagnostic[] = [];

  for (const link of graph.links) {
    if (link.kind !== 'names' || !link.to.startsWith('code:') || !current.has(link.from)) continue;
    const codeRel = link.to.slice('code:'.length);
    const fromNode = graph.nodes.get(link.from);
    const fromPath = fromNode?.path ?? undefined;
    const dedupeKey = `${fromPath ?? ''}\0${link.from}\0${codeRel}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    if (!existsIn(workspaceDir, codeRel) && !existsIn(vaultDir, codeRel)) {
      diagnostics.push({
        severity: 'warn',
        code: 'CODE_REF_MISSING',
        harness: 'core',
        path: fromPath,
        message: `Memory entry "${link.from}" cites \`${codeRel}\`, which does not exist in workspace`,
      });
    }
  }

  return diagnostics.sort((a, b) => compareAscii(a.path ?? '', b.path ?? '') || compareAscii(a.message, b.message));
}
