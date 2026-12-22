import path from 'node:path';
import { normalizeLf } from './frontmatter.js';
import { toPosixRelPath } from './paths.js';
import { compareAscii } from './sort.js';
import type {
  BudgetItemReport,
  BudgetReport,
  CompileScope,
  Diagnostic,
  KorsaVaultConfig,
  LintLimitsConfig,
  PlannedWrite,
  TokenEstimatorConfig,
} from './types.js';

export const DEFAULT_AGENTS_MD_WARN_LINES = 120;
export const DEFAULT_AGENTS_MD_WARN_BYTES = 4_096;
export const DEFAULT_AGENTS_MD_MAX_LINES = 180;
export const DEFAULT_AGENTS_MD_MAX_BYTES = 6_144;

export const DEFAULT_CODEX_SAFE_CHAIN_BYTES = 28_672;
export const DEFAULT_CODEX_MAX_CHAIN_BYTES = 32_768;
export const DEFAULT_CODEX_MAX_SKILL_CATALOG_CHARS = 8_000;
export const DEFAULT_CODEX_WARN_SKILL_CATALOG_CHARS = 6_500;

export const DEFAULT_AGY_MAX_FILE_BYTES = 24_000;
export const DEFAULT_AGY_MAX_TOKENS = 20_000;
export const DEFAULT_AGY_MAX_CUSTOMIZATION_TOKENS = 20_000;
export const DEFAULT_AGY_SKILL_READ_MAX_LINES = 800;
export const DEFAULT_AGY_SKILL_READ_MAX_BYTES = 46_080;

export const DEFAULT_CLAUDE_MAX_MEMORY_LINES = 200;
export const DEFAULT_CLAUDE_MAX_MEMORY_BYTES = 25_000;
export const DEFAULT_CLAUDE_MAX_AGENT_TOKENS = 15_000;
export const DEFAULT_CLAUDE_MAX_RULE_GLOBS = 1_000;
export const DEFAULT_CLAUDE_MAX_SKILL_DESC_CHARS = 1_536;
export const DEFAULT_CLAUDE_SKILL_LISTING_BUDGET_CHARS = 16_000;

export const DEFAULT_CURSOR_MAX_RULE_LINES = 500;

export const DEFAULT_LINT_LIMITS: Required<LintLimitsConfig> = {
  topicMaxBytes: 8_192,
  topicMaxLiveEntries: 40,
  workingStaleDays: 14,
  coreInvariantsMaxLines: 60,
};

export const DEFAULT_SKILL_DESC_MAX_CHARS = 1_024;
export const DEFAULT_SKILL_BODY_MAX_LINES = 500;
export const DEFAULT_SKILL_BODY_MAX_TOKENS = 5_000;

export function estimateTokens(text: string, cfg?: Partial<TokenEstimatorConfig>): number {
  if (!text) return 0;
  const lf = normalizeLf(text);
  const pos = (v: number | undefined, fb: number) => (v !== undefined && v > 0 ? v : fb);
  const bytesDiv = pos(cfg?.bytesDivisor, 3.5);
  const charsDiv = pos(cfg?.charsDivisor, 3.0);
  return Math.ceil(Math.max(Buffer.byteLength(lf, 'utf8') / bytesDiv, lf.length / charsDiv));
}

export function countLines(text: string): number {
  if (!text) return 0;
  const lf = normalizeLf(text);
  const trimmed = lf.endsWith('\n') ? lf.slice(0, -1) : lf;
  return trimmed ? trimmed.split('\n').length : 0;
}

export function measureWrite(write: PlannedWrite, cfg?: Partial<TokenEstimatorConfig>): BudgetItemReport {
  if (Buffer.isBuffer(write.content)) {
    return {
      path: toPosixRelPath(write.path),
      bytes: write.content.byteLength,
      lines: 0,
      tokens: 0,
      chars: 0,
    };
  }
  const lf = normalizeLf(write.content);
  return {
    path: toPosixRelPath(write.path),
    bytes: Buffer.byteLength(lf, 'utf8'),
    lines: countLines(lf),
    tokens: estimateTokens(lf, cfg),
    chars: lf.length,
  };
}

export function computeMaxSubdirChainBytes(writes: readonly PlannedWrite[]): number {
  const subdirBytes = new Map<string, number>();
  for (const w of writes) {
    const posix = toPosixRelPath(w.path);
    if (posix === 'AGENTS.md' || !posix.endsWith('/AGENTS.md')) continue;
    const dir = w.subdir ? toPosixRelPath(w.subdir).replace(/\/+$/, '') : path.posix.dirname(posix);
    if (!dir || dir === '.') continue;
    const bytes = typeof w.content === 'string' ? Buffer.byteLength(normalizeLf(w.content), 'utf8') : w.content.byteLength;
    subdirBytes.set(dir, (subdirBytes.get(dir) ?? 0) + bytes);
  }
  let maxChain = 0;
  for (const dir of subdirBytes.keys()) {
    let sum = 0;
    let prefix = '';
    for (const part of dir.split('/').filter(Boolean)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      sum += subdirBytes.get(prefix) ?? 0;
    }
    if (sum > maxChain) maxChain = sum;
  }
  return maxChain;
}

/**
 * Non-destructive demotion for <= 24 KB rules: flips `trigger: always_on` -> `trigger: model_decision`
 * while preserving the entire rule body intact. Falls back to stub only when a single file exceeds 24 KB.
 */
function demoteAntigravityRule(write: PlannedWrite, preserveBody: boolean): string {
  const id = write.ruleId ?? path.posix.basename(toPosixRelPath(write.path), '.md');
  const desc = write.description || write.metadata?.description || `Apply rule ${id} when relevant`;
  if (preserveBody && typeof write.content === 'string') {
    const lf = normalizeLf(write.content);
    if (/^---\n[\s\S]*?\n---\n/.test(lf)) {
      const flipped = lf.replace(/^trigger:\s*always_on\s*$/m, 'trigger: model_decision');
      if (/^description:/m.test(flipped)) return flipped;
      return flipped.replace(/^trigger:\s*model_decision$/m, `trigger: model_decision\ndescription: ${JSON.stringify(desc)}`);
    }
    return `---\ntrigger: model_decision\ndescription: ${JSON.stringify(desc)}\n---\n\n${lf.trim()}\n`;
  }
  return [
    '---',
    'trigger: model_decision',
    `description: ${JSON.stringify(desc)}`,
    '---',
    '',
    `[Demoted from always_on to stay within Antigravity's 24 KB / 20,000-token rules budget. Read canonical rule \`${id}\` via Korsa when applicable.]`,
    '',
  ].join('\n');
}

function skillCatalogChars(w: PlannedWrite): number {
  if (w.metadata?.disableModelInvocation) return 0;
  if (w.metadata?.catalogEntryChars !== undefined) return w.metadata.catalogEntryChars;
  const name = w.metadata?.name ?? path.posix.basename(path.posix.dirname(toPosixRelPath(w.path)));
  const desc = w.metadata?.description ?? w.description ?? '';
  return name.length + desc.length + toPosixRelPath(w.path).length;
}

export function enforceBudgets(
  plannedWrites: readonly PlannedWrite[],
  config: KorsaVaultConfig,
  options?: { strict?: boolean; scope?: CompileScope },
): { writes: PlannedWrite[]; report: BudgetReport } {
  const strict = options?.strict ?? false;
  const scope: CompileScope = options?.scope ?? 'project';
  const est = config.tokenEstimator;
  const margin = est.safetyMargin ?? 0.9;
  const b = config.budgets ?? {};

  const diagnostics: Diagnostic[] = [];
  const demoted: string[] = [];
  const writes = plannedWrites.map((w) => ({ ...w }));

  // 1. Layer 0 root AGENTS.md layered budget (R2: Gloaguen et al. + cross-harness safety)
  const agentsWarnLines = b.agentsMdWarnLines ?? DEFAULT_AGENTS_MD_WARN_LINES;
  const agentsWarnBytes = b.agentsMdWarnBytes ?? DEFAULT_AGENTS_MD_WARN_BYTES;
  const agentsMaxLines = b.agentsMdMaxLines ?? DEFAULT_AGENTS_MD_MAX_LINES;
  const agentsMaxBytes = b.agentsMdMaxBytes ?? DEFAULT_AGENTS_MD_MAX_BYTES;

  let rootAgentsBytes = 0;
  let rootAgentsLines = 0;
  for (const w of writes) {
    const posix = toPosixRelPath(w.path);
    if ((posix === 'AGENTS.md' || w.metadata?.isAgentsMd) && typeof w.content === 'string') {
      const m = measureWrite(w, est);
      rootAgentsBytes = m.bytes;
      rootAgentsLines = m.lines;
      if (m.lines > agentsMaxLines || m.bytes > agentsMaxBytes) {
        diagnostics.push({
          severity: 'error',
          code: 'AGENTS_MD_BUDGET_EXCEEDED',
          harness: 'universal',
          path: posix,
          message: `Root AGENTS.md (${m.lines} lines, ${m.bytes} B) exceeds hard cap (${agentsMaxLines} lines, ${agentsMaxBytes} B)`,
        });
      } else if (m.lines > agentsWarnLines || m.bytes > agentsWarnBytes) {
        diagnostics.push({
          severity: strict ? 'error' : 'warn',
          code: 'AGENTS_MD_OVER_TARGET',
          harness: 'universal',
          path: posix,
          message: `Root AGENTS.md (${m.lines} lines, ${m.bytes} B) exceeds lean target (${agentsWarnLines} lines, ${agentsWarnBytes} B); move details to path rules or skills`,
        });
      }
    }
  }

  // 2. Codex cumulative AGENTS.md chain (<= 28 KiB warn, <= 32 KiB hard fail) & skill catalog
  const codexSafeChain = b.codexSafeChainBytes ?? DEFAULT_CODEX_SAFE_CHAIN_BYTES;
  const codexMaxChain = b.codexMaxChainBytes ?? DEFAULT_CODEX_MAX_CHAIN_BYTES;
  const codexMaxSkillChars = b.codexMaxSkillCatalogChars ?? DEFAULT_CODEX_MAX_SKILL_CATALOG_CHARS;

  const subdirChainBytes = computeMaxSubdirChainBytes(writes);
  const totalChainBytes = rootAgentsBytes + subdirChainBytes;
  if (config.targets.includes('codex')) {
    if (totalChainBytes > codexMaxChain) {
      diagnostics.push({
        severity: 'error',
        code: 'CODEX_CHAIN_BYTES_EXCEEDED',
        harness: 'codex',
        message: `Codex AGENTS.md chain (${rootAgentsBytes} root + ${subdirChainBytes} subdir = ${totalChainBytes} B) exceeds ${codexMaxChain} B`,
      });
    } else if (totalChainBytes > codexSafeChain) {
      diagnostics.push({
        severity: strict ? 'error' : 'warn',
        code: 'CODEX_CHAIN_NEAR_CAP',
        harness: 'codex',
        message: `Codex AGENTS.md chain (${totalChainBytes} B) exceeds safe threshold (${codexSafeChain} B / ${codexMaxChain} B)`,
      });
    }
  }

  // 3. Universal agentskills.io + Codex skill catalog + Claude skill desc
  const maxSkillDesc = b.maxSkillDescriptionChars ?? DEFAULT_SKILL_DESC_MAX_CHARS;
  const maxSkillLines = b.maxSkillBodyLines ?? DEFAULT_SKILL_BODY_MAX_LINES;
  const maxSkillTokens = b.maxSkillBodyTokens ?? DEFAULT_SKILL_BODY_MAX_TOKENS;
  const agyMaxFileBytes = b.antigravityMaxFileBytes ?? DEFAULT_AGY_MAX_FILE_BYTES;

  let canonicalSkillCatalogChars = 0;
  for (const w of writes) {
    const posix = toPosixRelPath(w.path);
    if (w.kind !== 'skill' || !posix.endsWith('/SKILL.md') || typeof w.content !== 'string') continue;
    const m = measureWrite(w, est);
    if (posix.startsWith('.agents/skills/') || posix.startsWith('.codex/skills/')) {
      canonicalSkillCatalogChars += skillCatalogChars(w);
    }
    const desc = w.metadata?.description ?? '';
    if (desc.length > maxSkillDesc) {
      diagnostics.push({
        severity: 'error',
        code: 'SKILL_DESCRIPTION_TOO_LONG',
        harness: 'universal',
        path: posix,
        message: `Skill "${posix}" description is ${desc.length} chars (agentskills.io cap: ${maxSkillDesc})`,
      });
    }
    const isClaudeSkill = posix.includes('/.claude/skills/') || posix.startsWith('.claude/skills/');
    const combinedClaudeDesc = desc.length + (w.metadata?.whenToUse?.length ?? 0);
    if (
      config.targets.includes('claude-code') &&
      isClaudeSkill &&
      w.metadata?.disableModelInvocation !== true &&
      combinedClaudeDesc > DEFAULT_CLAUDE_MAX_SKILL_DESC_CHARS
    ) {
      diagnostics.push({
        severity: 'error',
        code: 'CLAUDE_SKILL_DESC_EXCEEDED',
        harness: 'claude-code',
        path: posix,
        message: `Skill "${posix}" description + when_to_use is ${combinedClaudeDesc} chars (Claude Code cap: ${DEFAULT_CLAUDE_MAX_SKILL_DESC_CHARS})`,
      });
    }
    if (m.lines > maxSkillLines || m.tokens > maxSkillTokens) {
      diagnostics.push({
        severity: strict ? 'error' : 'warn',
        code: 'SKILL_BODY_OVER_TARGET',
        harness: 'universal',
        path: posix,
        message: `Skill "${posix}" (${m.lines} lines, ~${m.tokens} tok) exceeds agentskills.io guideline (<${maxSkillLines} lines, <${maxSkillTokens} tok)`,
      });
    }
    const antigravityReads = w.harness === 'universal' || w.harness === 'shared' || w.harness === 'antigravity';
    if (config.targets.includes('antigravity') && antigravityReads) {
      if (m.lines > DEFAULT_AGY_SKILL_READ_MAX_LINES || m.bytes > DEFAULT_AGY_SKILL_READ_MAX_BYTES) {
        diagnostics.push({
          severity: 'error',
          code: 'AGY_SKILL_READ_CAP_EXCEEDED',
          harness: 'antigravity',
          path: posix,
          message: `Skill "${posix}" (${m.lines} lines, ${m.bytes} B) exceeds Antigravity per-read cap (${DEFAULT_AGY_SKILL_READ_MAX_LINES} lines / ${DEFAULT_AGY_SKILL_READ_MAX_BYTES} B)`,
        });
      } else if (m.bytes > agyMaxFileBytes) {
        diagnostics.push({
          severity: strict ? 'error' : 'warn',
          code: 'AGY_SKILL_PRELOAD_OVER_TARGET',
          harness: 'antigravity',
          path: posix,
          message: `Skill "${posix}" (${m.bytes} B) exceeds Antigravity 24,000 B preloaded body limit; move bulky tables into references/`,
        });
      }
    }
  }

  if (config.targets.includes('codex')) {
    if (canonicalSkillCatalogChars > codexMaxSkillChars) {
      diagnostics.push({
        severity: 'error',
        code: 'CODEX_SKILL_CATALOG_EXCEEDED',
        harness: 'codex',
        message: `Skill catalog (${canonicalSkillCatalogChars} chars) exceeds Codex ${codexMaxSkillChars}-char cap`,
      });
    } else if (canonicalSkillCatalogChars > DEFAULT_CODEX_WARN_SKILL_CATALOG_CHARS) {
      diagnostics.push({
        severity: strict ? 'error' : 'warn',
        code: 'CODEX_SKILL_CATALOG_NEAR_CAP',
        harness: 'codex',
        message: `Skill catalog (${canonicalSkillCatalogChars} chars) is approaching Codex ${codexMaxSkillChars}-char cap`,
      });
    }
  }

  // 4. Antigravity 24 KB/rule & 20,000-token aggregate always_on budget (with deterministic auto-demotion)
  const agyRawTokenCap = b.antigravityMaxTokens ?? DEFAULT_AGY_MAX_TOKENS;
  const agyEffectiveTokens = Math.floor(agyRawTokenCap * margin);
  const globalReserve = scope === 'project' ? (config.globalReserveTokens ?? 4000) : 0;

  if (config.targets.includes('antigravity')) {
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      if (w.harness !== 'antigravity' || typeof w.content !== 'string') continue;
      if (w.kind !== 'rule' && w.kind !== 'always_on' && w.kind !== 'memory') continue;
      const m = measureWrite(w, est);
      if (m.bytes > agyMaxFileBytes) {
        if ((w.priority ?? 2) >= 1 && w.metadata?.demotable !== false) {
          writes[i] = { ...w, kind: 'rule', content: demoteAntigravityRule(w, false) };
          demoted.push(toPosixRelPath(w.path));
          diagnostics.push({
            severity: strict ? 'error' : 'warn',
            code: 'AGY_FILE_DEMOTED',
            harness: 'antigravity',
            path: toPosixRelPath(w.path),
            message: `Antigravity rule "${w.path}" (${m.bytes} B > ${agyMaxFileBytes} B) demoted to model_decision stub`,
          });
        } else {
          diagnostics.push({
            severity: 'error',
            code: 'AGY_FILE_BYTES_EXCEEDED',
            harness: 'antigravity',
            path: toPosixRelPath(w.path),
            message: `Antigravity rule "${w.path}" exceeds ${agyMaxFileBytes} bytes (${m.bytes} B)`,
          });
        }
      }
    }

    const calcAgyAlwaysOnTokens = () =>
      writes
        .filter((w) => {
          if (typeof w.content !== 'string') return false;
          if (w.kind !== 'always_on') return false;
          return w.harness === 'antigravity' || w.harness === 'universal' || w.harness === 'shared';
        })
        .reduce((sum, w) => sum + estimateTokens(w.content as string, est), 0) + globalReserve;

    let agyTotal = calcAgyAlwaysOnTokens();
    if (agyTotal > agyEffectiveTokens) {
      const candidates = writes
        .map((w, idx) => ({ w, idx }))
        .filter(({ w }) =>
          w.harness === 'antigravity' &&
          w.kind === 'always_on' &&
          (w.priority ?? 2) >= 1 &&
          w.metadata?.demotable !== false,
        )
        .sort((a, b2) =>
          ((b2.w.priority ?? 2) - (a.w.priority ?? 2)) ||
          compareAscii(b2.w.ruleId ?? b2.w.path, a.w.ruleId ?? a.w.path),
        );

      for (const { w, idx } of candidates) {
        if (agyTotal <= agyEffectiveTokens) break;
        writes[idx] = { ...w, kind: 'rule', content: demoteAntigravityRule(w, true) };
        demoted.push(toPosixRelPath(w.path));
        diagnostics.push({
          severity: strict ? 'error' : 'warn',
          code: 'AGY_AGGREGATE_DEMOTED',
          harness: 'antigravity',
          path: toPosixRelPath(w.path),
          message: `Demoted "${w.path}" to trigger: model_decision (body preserved) to stay under Antigravity 20k rules budget (${agyEffectiveTokens})`,
        });
        agyTotal = calcAgyAlwaysOnTokens();
      }

      if (agyTotal > agyEffectiveTokens) {
        diagnostics.push({
          severity: 'error',
          code: 'AGY_AGGREGATE_TOKENS_EXCEEDED',
          harness: 'antigravity',
          message: `Antigravity always-on rules + reserve (${agyTotal} tok) exceeds effective cap (${agyEffectiveTokens} tok)`,
        });
      }
    }

    // Separate Antigravity 20,000-token customization metadata budget (user skills + custom subagents)
    const agyCustEffective = Math.floor(DEFAULT_AGY_MAX_CUSTOMIZATION_TOKENS * margin);
    let agyCustomizationTokens = 0;
    for (const w of writes) {
      const posix = toPosixRelPath(w.path);
      if (w.kind === 'skill' && posix.startsWith('.agents/skills/') && posix.endsWith('/SKILL.md')) {
        agyCustomizationTokens += estimateTokens(
          `${w.metadata?.name ?? ''}\n${posix}\n${w.metadata?.description ?? ''}`,
          est,
        );
      } else if (w.harness === 'antigravity' && w.kind === 'agent') {
        agyCustomizationTokens += w.metadata?.agentDescriptionTokens ??
          estimateTokens(`${w.metadata?.name ?? ''}\n${w.metadata?.description ?? w.description ?? ''}`, est);
      }
    }
    if (agyCustomizationTokens > agyCustEffective) {
      diagnostics.push({
        severity: strict ? 'error' : 'warn',
        code: 'AGY_CUSTOMIZATION_BUDGET_OVER',
        harness: 'antigravity',
        message: `Antigravity user skills + subagents metadata (${agyCustomizationTokens} tok) exceeds effective customization budget (${agyCustEffective} tok)`,
      });
    }
  }

  // 5. Claude Code & Cursor per-target ceilings
  const claudeMaxLines = b.claudeMaxMemoryLines ?? DEFAULT_CLAUDE_MAX_MEMORY_LINES;
  const claudeMaxBytes = b.claudeMaxMemoryBytes ?? DEFAULT_CLAUDE_MAX_MEMORY_BYTES;
  const claudeMaxGlobs = b.claudeMaxRuleGlobs ?? DEFAULT_CLAUDE_MAX_RULE_GLOBS;
  const claudeEffectiveAgentTokens = Math.floor((b.claudeMaxAgentTokens ?? DEFAULT_CLAUDE_MAX_AGENT_TOKENS) * margin);
  const cursorMaxLines = b.cursorMaxRuleLines ?? DEFAULT_CURSOR_MAX_RULE_LINES;

  let claudeAgentTokens = 0;
  let claudeSkillListingChars = 0;
  for (const w of writes) {
    if (typeof w.content !== 'string') continue;
    const posix = toPosixRelPath(w.path);
    if (w.harness === 'claude-code') {
      if (w.kind === 'skill' && posix.endsWith('/SKILL.md') && w.metadata?.disableModelInvocation !== true) {
        const nameLen = w.metadata?.name?.length ?? 0;
        const descLen = w.metadata?.description?.length ?? 0;
        const whenLen = w.metadata?.whenToUse?.length ?? 0;
        claudeSkillListingChars += nameLen + Math.min(DEFAULT_CLAUDE_MAX_SKILL_DESC_CHARS, descLen + whenLen);
      }
      if (w.kind === 'memory' || w.metadata?.isMemorySnapshot || w.metadata?.isUnconditionalClaudeRule) {
        const m = measureWrite(w, est);
        if (m.lines > claudeMaxLines || m.bytes > claudeMaxBytes) {
          diagnostics.push({
            severity: 'error',
            code: 'CLAUDE_MEMORY_BUDGET_EXCEEDED',
            harness: 'claude-code',
            path: posix,
            message: `Claude memory/rule "${posix}" (${m.lines} lines, ${m.bytes} B) exceeds (${claudeMaxLines} lines, ${claudeMaxBytes} B)`,
          });
        }
      }
      const rulePatternCount = Math.max(w.metadata?.globsCount ?? 0, w.metadata?.expandedGlobsCount ?? 0);
      if (w.kind === 'rule' && rulePatternCount > claudeMaxGlobs) {
        diagnostics.push({
          severity: 'error',
          code: 'CLAUDE_RULE_GLOBS_EXCEEDED',
          harness: 'claude-code',
          path: posix,
          message: `Claude rule "${posix}" expands to ${rulePatternCount} globs (cap: ${claudeMaxGlobs})`,
        });
      }
      if (w.kind === 'agent') {
        const desc = `${w.metadata?.name ?? ''}\n${w.metadata?.description ?? w.description ?? ''}`.trim();
        claudeAgentTokens += w.metadata?.agentDescriptionTokens ?? estimateTokens(desc || w.content, est);
      }
    }
    if (w.harness === 'cursor' && w.kind === 'rule') {
      const m = measureWrite(w, est);
      if (m.lines > cursorMaxLines) {
        diagnostics.push({
          severity: strict ? 'error' : 'warn',
          code: 'CURSOR_RULE_OVER_TARGET',
          harness: 'cursor',
          path: posix,
          message: `Cursor rule "${posix}" (${m.lines} lines) exceeds recommended ${cursorMaxLines}-line cap`,
        });
      }
    }
  }
  if (claudeAgentTokens > claudeEffectiveAgentTokens) {
    diagnostics.push({
      severity: 'error',
      code: 'CLAUDE_AGENT_TOKENS_EXCEEDED',
      harness: 'claude-code',
      message: `Claude custom agent descriptions (${claudeAgentTokens} tok) exceed ceiling (${claudeEffectiveAgentTokens} tok)`,
    });
  }
  if (claudeSkillListingChars > DEFAULT_CLAUDE_SKILL_LISTING_BUDGET_CHARS) {
    diagnostics.push({
      severity: strict ? 'error' : 'warn',
      code: 'CLAUDE_SKILL_LISTING_OVER_TARGET',
      harness: 'claude-code',
      message: `Claude skill descriptions total ${claudeSkillListingChars} chars (exceeds ~${DEFAULT_CLAUDE_SKILL_LISTING_BUDGET_CHARS} char listing budget; set disable-model-invocation: true on rare skills)`,
    });
  }

  const agyAggregateTokens = config.targets.includes('antigravity')
    ? writes
        .filter(
          (w) =>
            typeof w.content === 'string' &&
            w.kind === 'always_on' &&
            (w.harness === 'antigravity' || w.harness === 'universal' || w.harness === 'shared'),
        )
        .reduce((sum, w) => sum + estimateTokens(w.content as string, est), 0) + globalReserve
    : 0;

  const items = writes.map((w) => measureWrite(w, est));
  const ok = !diagnostics.some((d) => d.severity === 'error');
  return {
    writes,
    report: {
      ok,
      metrics: {
        rootAgentsBytes,
        rootAgentsLines,
        codexSubdirChainBytes: subdirChainBytes,
        codexTotalChainBytes: totalChainBytes,
        canonicalSkillCatalogChars,
        antigravityAggregateTokens: agyAggregateTokens,
        claudeAgentTokens,
      },
      limits: {
        agentsMdMaxLines: agentsMaxLines,
        agentsMdMaxBytes: agentsMaxBytes,
        codexSafeChainBytes: codexSafeChain,
        codexMaxChainBytes: codexMaxChain,
        codexMaxSkillChars,
        antigravityMaxFileBytes: agyMaxFileBytes,
        antigravityEffectiveTokens: agyEffectiveTokens,
        claudeEffectiveAgentTokens,
      },
      demoted,
      diagnostics,
      items,
    },
  };
}
