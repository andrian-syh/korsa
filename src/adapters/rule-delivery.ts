import path from 'node:path';
import { formatMarkdownWithFrontmatter, normalizeLf } from '../core/frontmatter.js';
import { toPosixRelPath } from '../core/paths.js';
import { compareAscii } from '../core/sort.js';
import type {
  AdapterContext,
  CanonicalIR,
  CanonicalRule,
  Diagnostic,
  HarnessId,
  PlannedWrite,
} from '../core/types.js';
import { appliesTo } from './shared.js';

/** Harnesses that read a nested `AGENTS.md` when they work inside its folder. */
const NESTED_AGENTS_MD_HARNESSES: readonly HarnessId[] = ['codex', 'opencode'];

/**
 * Plans `<subdir>/AGENTS.md` for subdir-scoped rules. Every harness that reads the file plans the
 * same content, so the registry merges the writes instead of reporting a conflict.
 */
export function planNestedAgentsMd(ir: CanonicalIR, ctx: AdapterContext, harness: HarnessId): PlannedWrite[] {
  const readers = NESTED_AGENTS_MD_HARNESSES.filter((h) => ctx.targets.includes(h));
  const bySubdir = new Map<string, CanonicalRule[]>();
  for (const rule of ir.rules) {
    if (!rule.subdir || !readers.some((h) => appliesTo(h, rule.harnesses))) continue;
    const dir = toPosixRelPath(rule.subdir).replace(/\/+$/, '');
    bySubdir.set(dir, [...(bySubdir.get(dir) ?? []), rule]);
  }
  return [...bySubdir.keys()].sort(compareAscii).map((subdir) => {
    const sections = [`# Subdirectory Instructions: ${subdir}`];
    for (const rule of bySubdir.get(subdir) ?? []) {
      sections.push('', `## ${rule.id}`, '', normalizeLf(rule.body).trim());
    }
    return {
      path: `${subdir}/AGENTS.md`,
      scope: 'project',
      harness,
      kind: 'rule',
      subdir,
      content: `${sections.join('\n')}\n`,
    };
  });
}

export interface RuleSkill {
  rule: CanonicalRule;
  name: string;
  description: string;
  write: PlannedWrite;
}

const MAX_DESCRIPTION_CHARS = 1_024;

function describe(rule: CanonicalRule): string {
  const base = rule.description || `Apply rule ${rule.id} when relevant`;
  if (rule.trigger !== 'glob') return base;
  return `${base.replace(/\.?$/, '.')} Use when working on files that match ${rule.globs.join(', ')}.`.slice(0, MAX_DESCRIPTION_CHARS);
}

/**
 * Renders rules as on-demand `rule-<id>` skills for harnesses without a native rule file of that kind.
 */
export function planRuleSkills(
  ir: CanonicalIR,
  ctx: AdapterContext,
  options: {
    harness: HarnessId;
    diagnosticPrefix: string;
    skillPath: (name: string) => string;
    include: (rule: CanonicalRule) => boolean;
    frontmatter?: (rule: CanonicalRule) => Record<string, unknown>;
  },
): { skills: RuleSkill[]; diagnostics: Diagnostic[] } {
  const skills: RuleSkill[] = [];
  const diagnostics: Diagnostic[] = [];
  const taken = new Set(ir.skills.map((s) => s.name));
  for (const rule of ir.rules) {
    if (!appliesTo(options.harness, rule.harnesses) || !options.include(rule)) continue;
    if (ctx.scope === 'global' && rule.visibility === 'private') continue;
    const name = `rule-${rule.id}`;
    const problem =
      name.length > 64 ? 'exceeds 64 chars' : taken.has(name) ? 'collides with an existing skill in skills/' : undefined;
    if (problem) {
      diagnostics.push({
        severity: 'error',
        code: `${options.diagnosticPrefix}_RULE_SKILL_INVALID`,
        harness: options.harness,
        path: rule.sourcePath,
        message: `Synthetic skill name "${name}" ${problem}`,
      });
      continue;
    }
    const description = describe(rule);
    const disableModelInvocation = rule.trigger === 'manual';
    skills.push({
      rule,
      name,
      description,
      write: {
        path: options.skillPath(name),
        scope: ctx.scope,
        harness: options.harness,
        kind: 'skill',
        priority: rule.priority,
        ruleId: rule.id,
        description,
        content: formatMarkdownWithFrontmatter(
          {
            name,
            description,
            ...(options.frontmatter?.(rule) ?? {}),
            ...(disableModelInvocation ? { 'disable-model-invocation': true } : {}),
          },
          rule.body,
        ),
        metadata: { name, description, disableModelInvocation },
      },
    });
  }
  return { skills, diagnostics };
}

export const joinPosix = (...parts: string[]): string => toPosixRelPath(path.posix.join(...parts));
