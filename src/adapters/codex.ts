import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import YAML from 'yaml';
import { DEFAULT_CODEX_MAX_CHAIN_BYTES } from '../core/budget.js';
import { normalizeLf } from '../core/frontmatter.js';
import { ownedKeys } from '../core/merge-ownership.js';
import { toPosixRelPath } from '../core/paths.js';
import { compareAscii } from '../core/sort.js';
import { renderToml } from '../core/toml.js';
import type {
  AdapterContext,
  AdapterOutput,
  CanonicalIR,
  CanonicalRule,
  Diagnostic,
  HarnessAdapter,
  PlannedWrite,
} from '../core/types.js';
import { appliesTo, mcpEntries, readMergeBase } from './shared.js';

function getCodexHome(homeDir: string): string {
  const envHome = process.env.CODEX_HOME?.trim();
  return envHome ? path.resolve(envHome) : path.join(homeDir, '.codex');
}

/**
 * Tier-1 Full Adapter for OpenAI Codex (CLI, VS Code Extension, App).
 * - Never writes `AGENTS.override.md` (reserved for user-local overrides).
 * - Never duplicates root `AGENTS.md` or `.agents/skills/` (served by Layer 0).
 * - Emits nested `<subdir>/AGENTS.md` for subdir-scoped rules, optional `agents/openai.yaml`
 *   skill sidecars, and merges TOML `[mcp_servers]` into `.codex/config.toml` / `$CODEX_HOME/config.toml`.
 */
export const codexAdapter: HarnessAdapter = {
  id: 'codex',
  capabilities: {
    tier: 1,
    supportsProject: true,
    supportsGlobal: true,
    supportsPathRules: false,
    supportsSkills: true,
    supportsAgents: false,
    supportsHooks: true,
    supportsMcp: true,
    nativeAgentsMd: true,
    nativeAgentsSkillsDir: true,
  },

  plan(ir: CanonicalIR, ctx: AdapterContext): AdapterOutput {
    const writes: PlannedWrite[] = [];
    const diagnostics: Diagnostic[] = [];
    const isGlobal = ctx.scope === 'global';
    const maxChainBytes = ir.config.budgets?.codexMaxChainBytes ?? DEFAULT_CODEX_MAX_CHAIN_BYTES;

    if (isGlobal) {
      const globalBody = [ir.globalProfile, ir.globalInvariants].filter(Boolean).join('\n\n').trim();
      writes.push({
        path: path.join(getCodexHome(ctx.homeDir), 'AGENTS.md'),
        scope: 'global',
        harness: 'codex',
        kind: 'always_on',
        priority: 0,
        content: `${globalBody || '# Global Codex Instructions'}\n`,
      });
    } else {
      // 1. Subdir-scoped rules -> <subdir>/AGENTS.md (deterministic order by priority, id)
      const bySubdir = new Map<string, CanonicalRule[]>();
      for (const rule of ir.rules) {
        if (!appliesTo('codex', rule.harnesses) || !rule.subdir) continue;
        const dir = toPosixRelPath(rule.subdir).replace(/\/+$/, '');
        const list = bySubdir.get(dir) ?? [];
        list.push(rule);
        bySubdir.set(dir, list);
      }

      for (const subdir of [...bySubdir.keys()].sort(compareAscii)) {
        const rules = [...(bySubdir.get(subdir) ?? [])].sort(
          (a, b) => (a.priority - b.priority) || compareAscii(a.id, b.id),
        );
        const sections = [`# Subdirectory Instructions: ${subdir}`];
        for (const r of rules) {
          sections.push('', `## ${r.id}`, '', normalizeLf(r.body).trim());
        }
        writes.push({
          path: toPosixRelPath(path.posix.join(subdir, 'AGENTS.md')),
          scope: 'project',
          harness: 'codex',
          kind: 'rule',
          subdir,
          content: `${sections.join('\n')}\n`,
        });
      }

      // 2. Optional `agents/openai.yaml` sidecars inside canonical `.agents/skills/<name>/`
      for (const skill of ir.skills) {
        if (!appliesTo('codex', skill.harnesses) || !skill.codexPolicy) continue;
        writes.push({
          path: toPosixRelPath(path.posix.join('.agents', 'skills', skill.name, 'agents', 'openai.yaml')),
          scope: 'project',
          harness: 'codex',
          kind: 'other',
          content: `${YAML.stringify(skill.codexPolicy, { lineWidth: 0 }).trimEnd()}\n`,
        });
      }
    }

    // 3. TOML config & MCP serializer (.codex/config.toml in project, $CODEX_HOME/config.toml in global)
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const [id, spec, base] of mcpEntries(ir, 'codex')) {
      if (isGlobal && spec.visibility === 'private') continue;
      const entry: Record<string, unknown> = { ...base };
      if (spec.url) entry.url = spec.url;
      mcpServers[id] = entry;
    }

    const codexHooks = isGlobal ? ir.sharedHooks?.codex : ir.hooks.codex;
    if (isGlobal || Object.keys(mcpServers).length > 0 || codexHooks) {
      const targetRelOrAbs = isGlobal
        ? path.join(getCodexHome(ctx.homeDir), 'config.toml')
        : '.codex/config.toml';
      const absRead = isGlobal ? targetRelOrAbs : path.join(ctx.workspaceDir, '.codex', 'config.toml');
      const existing = readMergeBase(
        absRead,
        parseToml,
        { code: 'CODEX_TOML_PARSE', harness: 'codex' },
        diagnostics,
      );
      if (existing) {
        const prevMcp =
          existing.mcp_servers && typeof existing.mcp_servers === 'object' && !Array.isArray(existing.mcp_servers)
            ? { ...(existing.mcp_servers as Record<string, unknown>) }
            : {};
        for (const [id, entry] of Object.entries(mcpServers)) {
          prevMcp[id] = entry;
        }
        const merged: Record<string, unknown> = {
          ...existing,
          // Never lower a larger cap the user chose.
          project_doc_max_bytes: Math.max(Number(existing.project_doc_max_bytes) || 0, maxChainBytes),
        };
        if (Object.keys(prevMcp).length > 0) merged.mcp_servers = prevMcp;
        if (codexHooks && Object.keys(codexHooks).length > 0) merged.hooks = codexHooks;

        writes.push({
          path: targetRelOrAbs,
          scope: ctx.scope,
          harness: 'codex',
          kind: 'config',
          mergeStrategy: 'toml-merge',
          owned: [...ownedKeys(['mcp_servers'], mcpServers), ...ownedKeys(['hooks'], codexHooks ?? {})],
          content: renderToml(merged),
        });
      }
    }

    return { writes, diagnostics };
  },
};
