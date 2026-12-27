import path from 'node:path';
import { formatMarkdownWithFrontmatter, normalizeLf } from '../core/frontmatter.js';
import { ownedKeys } from '../core/merge-ownership.js';
import { toPosixRelPath } from '../core/paths.js';
import { spotlightWrap } from '../core/recall.js';
import type { AdapterContext, AdapterOutput, CanonicalIR, Diagnostic, HarnessAdapter, PlannedWrite } from '../core/types.js';
import { mcpEntries, readMergeBase } from './shared.js';

/** Claude Code is absent on purpose: `.mcp.json` is its only project-level MCP file. */
const HARNESSES_WITH_OWN_MCP_FILE = new Set(['antigravity', 'codex', 'cursor', 'copilot', 'opencode']);

/**
 * Layer 0 AAIF Universal Floor:
 * Works natively on ANY AI coding harness (23+ AGENTS.md agents, agentskills.io, MCP 2026-07-28)
 * without requiring a vendor-specific adapter.
 */
export const universalAdapter: HarnessAdapter = {
  id: 'universal',
  capabilities: {
    tier: 0,
    supportsProject: true,
    supportsGlobal: false,
    supportsPathRules: false,
    supportsSkills: true,
    supportsAgents: false,
    supportsHooks: false,
    supportsMcp: true,
    nativeAgentsMd: true,
    nativeAgentsSkillsDir: true,
  },

  plan(ir: CanonicalIR, ctx: AdapterContext): AdapterOutput {
    const writes: PlannedWrite[] = [];
    const diagnostics: Diagnostic[] = [];

    // 1. Position-aware root AGENTS.md (Primacy: invariants -> Middle: JIT pointer -> Recency: working plan)
    // Strictly plain Markdown with NO YAML frontmatter (AAIF AGENTS.md spec).
    const sections: string[] = [];
    if (ir.globalInvariants) {
      sections.push(normalizeLf(ir.globalInvariants).trim());
    }
    if (ir.projectInvariants) {
      sections.push(normalizeLf(ir.projectInvariants).trim());
    }
    if (sections.length === 0) {
      sections.push(`# ${ir.project}\n\n- Edit canonical context in Korsa vault and run \`korsa sync\`.`);
    }

    const catalogPointer = ctx.renderCatalogPointer().trim();
    if (catalogPointer) {
      sections.push(catalogPointer);
    }

    if (ir.config.agentsMd?.includeWorking) {
      const workingSummary = ctx.renderWorkingSummary().trim();
      if (workingSummary) {
        sections.push(spotlightWrap(ir.project, workingSummary));
      }
    }

    writes.push({
      path: 'AGENTS.md',
      scope: 'project',
      harness: 'universal',
      kind: 'always_on',
      priority: 0,
      content: `${sections.join('\n\n')}\n`,
      metadata: { isAgentsMd: true, demotable: false },
    });

    // 2. Canonical Agent Skills -> .agents/skills/<name>/SKILL.md + extra assets (zero symlinks)
    // Re-emits resolved body & guaranteed `name:` frontmatter (so {{include}} resolves and Antigravity/AAIF never drops it).
    for (const skill of ir.skills) {
      // Claude Code has a skills folder of its own, and every other agent reads this one.
      if (skill.harnesses?.length && skill.harnesses.every((h) => h === 'claude-code')) continue;
      const skillMdPath = toPosixRelPath(path.posix.join('.agents', 'skills', skill.name, 'SKILL.md'));
      const skillFm: Record<string, unknown> = {
        name: skill.name,
        description: skill.description,
        ...(skill.license ? { license: skill.license } : {}),
        ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
        ...(skill.allowedTools ? { 'allowed-tools': skill.allowedTools } : {}),
        ...(skill.whenToUse ? { when_to_use: skill.whenToUse } : {}),
        ...(skill.disableModelInvocation ? { 'disable-model-invocation': true } : {}),
        ...(skill.metadata ? { metadata: skill.metadata } : {}),
      };
      writes.push({
        path: skillMdPath,
        scope: 'project',
        harness: 'universal',
        kind: 'skill',
        content: formatMarkdownWithFrontmatter(skillFm, skill.body),
        metadata: {
          name: skill.name,
          description: skill.description,
          whenToUse: skill.whenToUse,
          disableModelInvocation: skill.disableModelInvocation,
          catalogEntryChars: skill.name.length + skill.description.length + skillMdPath.length,
        },
      });

      for (const extra of skill.extraFiles) {
        writes.push({
          path: toPosixRelPath(path.posix.join('.agents', 'skills', skill.name, extra.relPath)),
          scope: 'project',
          harness: 'universal',
          kind: 'other',
          content: extra.content,
        });
      }
    }

    // 3. Portable .mcp.json (mcpServers standard JSON; non-destructive merge)
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const [id, spec, base] of mcpEntries(ir)) {
      if (spec.harnesses?.length && spec.harnesses.every((h) => HARNESSES_WITH_OWN_MCP_FILE.has(h))) continue;
      const entry: Record<string, unknown> = { type: spec.transport, ...base };
      if (spec.url) entry.url = spec.url;
      if (spec.headers && Object.keys(spec.headers).length > 0) entry.headers = spec.headers;
      mcpServers[id] = entry;
    }
    if (Object.keys(mcpServers).length > 0) {
      const mcpAbs = path.join(ctx.workspaceDir, '.mcp.json');
      const existing = readMergeBase(
        mcpAbs,
        JSON.parse,
        { code: 'UNIVERSAL_MCP_PARSE', harness: 'universal' },
        diagnostics,
      );
      if (existing) {
        const prevMcp =
          existing.mcpServers && typeof existing.mcpServers === 'object' && !Array.isArray(existing.mcpServers)
            ? (existing.mcpServers as Record<string, unknown>)
            : {};
        writes.push({
          path: '.mcp.json',
          scope: 'project',
          harness: 'universal',
          kind: 'mcp',
          mergeStrategy: 'json-merge',
          owned: ownedKeys(['mcpServers'], mcpServers),
          content: `${JSON.stringify({ ...existing, mcpServers: { ...prevMcp, ...mcpServers } }, null, 2)}\n`,
        });
      }
    }

    return { writes, diagnostics };
  },
};
