import path from 'node:path';
import { formatMarkdownWithFrontmatter } from '../core/frontmatter.js';
import { ownedKeys } from '../core/merge-ownership.js';
import { toPosixRelPath } from '../core/paths.js';
import type { AdapterContext, AdapterOutput, CanonicalIR, Diagnostic, HarnessAdapter, PlannedWrite } from '../core/types.js';
import { withEditorEnv } from './env-placeholders.js';
import { appliesTo, mcpEntries, mergeHooks, ownedHooks, readMergeBase } from './shared.js';

/**
 * Tier-1 Full Adapter for Cursor (IDE, CLI, Cloud Agents).
 * - Never emits `alwaysApply: true` rules (root AGENTS.md already owns always-on invariants).
 * - Always emits `.mdc` extension inside `.cursor/rules/` (Cursor silently ignores plain `.md`).
 * - Never mirrors `.agents/skills/` (Cursor reads `.agents/skills/` natively).
 * - Emits `.cursor/mcp.json` preserving explicit `env` keys required by Cursor's stdio sandbox.
 */
export const cursorAdapter: HarnessAdapter = {
  id: 'cursor',
  capabilities: {
    tier: 1,
    supportsProject: true,
    supportsGlobal: false,
    supportsPathRules: true,
    supportsSkills: true,
    supportsAgents: true,
    supportsHooks: true,
    supportsMcp: true,
    nativeAgentsMd: true,
    nativeAgentsSkillsDir: true,
  },

  plan(ir: CanonicalIR, ctx: AdapterContext): AdapterOutput {
    const writes: PlannedWrite[] = [];
    const diagnostics: Diagnostic[] = [];

    // 1. Path-scoped & model-decision rules -> .cursor/rules/<id>.mdc (NEVER .md!)
    for (const rule of ir.rules) {
      if (!appliesTo('cursor', rule.harnesses)) continue;
      // lintVault warns about always_on rules, which this adapter does not emit.
      if (rule.trigger === 'always_on') continue;
      const fm: Record<string, unknown> = {
        description: rule.description || `Apply rule ${rule.id} when relevant`,
        alwaysApply: false,
      };
      if (rule.trigger === 'glob' && rule.globs.length > 0) {
        fm.globs = rule.globs;
      }
      writes.push({
        path: toPosixRelPath(path.posix.join('.cursor', 'rules', `${rule.id}.mdc`)),
        scope: ctx.scope,
        harness: 'cursor',
        kind: 'rule',
        priority: rule.priority,
        ruleId: rule.id,
        description: rule.description,
        content: formatMarkdownWithFrontmatter(fm, rule.body),
      });
    }

    // 2. Subagents -> .cursor/agents/<name>.md
    for (const agent of ir.agents) {
      if (!appliesTo('cursor', agent.harnesses)) continue;
      const fm: Record<string, unknown> = {
        name: agent.name,
        description: agent.description || `Subagent ${agent.name}`,
      };
      writes.push({
        path: toPosixRelPath(path.posix.join('.cursor', 'agents', `${agent.name}.md`)),
        scope: ctx.scope,
        harness: 'cursor',
        kind: 'agent',
        description: agent.description,
        content: formatMarkdownWithFrontmatter(fm, agent.body),
      });
    }

    // 3. Cursor MCP -> .cursor/mcp.json (explicit env kept for Cursor sandboxed stdio)
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const [id, spec, base] of mcpEntries(ir, 'cursor')) {
      const entry: Record<string, unknown> = { ...base };
      if (spec.url) entry.url = spec.url;
      if (spec.headers && Object.keys(spec.headers).length > 0) entry.headers = spec.headers;
      mcpServers[id] = withEditorEnv(entry);
    }
    if (Object.keys(mcpServers).length > 0) {
      const cursorMcpAbs = path.join(ctx.workspaceDir, '.cursor', 'mcp.json');
      const base = readMergeBase(
        cursorMcpAbs,
        JSON.parse,
        { code: 'CURSOR_MCP_PARSE', harness: 'cursor' },
        diagnostics,
      );
      if (base) {
        const prevMcp =
          base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
            ? (base.mcpServers as Record<string, unknown>)
            : {};
        writes.push({
          path: '.cursor/mcp.json',
          scope: 'project',
          harness: 'cursor',
          kind: 'mcp',
          mergeStrategy: 'json-merge',
          owned: ownedKeys(['mcpServers'], mcpServers),
          content: `${JSON.stringify({ ...base, mcpServers: { ...prevMcp, ...mcpServers } }, null, 2)}\n`,
        });
      }
    }

    // 4. Cursor hooks -> .cursor/hooks.json (non-destructive merge)
    if (ir.hooks.cursor && Object.keys(ir.hooks.cursor).length > 0) {
      const cursorHooksAbs = path.join(ctx.workspaceDir, '.cursor', 'hooks.json');
      const base = readMergeBase(
        cursorHooksAbs,
        JSON.parse,
        { code: 'CURSOR_HOOKS_PARSE', harness: 'cursor' },
        diagnostics,
      );
      if (base) {
        writes.push({
          path: '.cursor/hooks.json',
          scope: 'project',
          harness: 'cursor',
          kind: 'hooks',
          mergeStrategy: 'json-merge',
          owned: ownedHooks(ir.hooks.cursor),
          content: `${JSON.stringify({ version: 1, ...base, hooks: mergeHooks(base.hooks, ir.hooks.cursor) }, null, 2)}\n`,
        });
      }
    }

    return { writes, diagnostics };
  },
};
