import path from 'node:path';
import { formatMarkdownWithFrontmatter } from '../core/frontmatter.js';
import { ownedKeys } from '../core/merge-ownership.js';
import { toPosixRelPath } from '../core/paths.js';
import type { AdapterContext, AdapterOutput, CanonicalIR, Diagnostic, HarnessAdapter, PlannedWrite } from '../core/types.js';
import { rewriteEnvRecord } from './env-placeholders.js';
import { appliesTo, mcpEntries, readMergeBase } from './shared.js';

/**
 * Tier-1 Full Adapter for GitHub Copilot (VS Code, CLI, Coding Agent).
 * - Never emits `.github/copilot-instructions.md` (Copilot loads both AGENTS.md and copilot-instructions.md,
 *   so omitting it guarantees zero double-injection).
 * - Emits path-scoped `.github/instructions/<id>.instructions.md` (`applyTo:`).
 * - Emits `.github/agents/<name>.agent.md` for subagents.
 * - Merges `.vscode/mcp.json` using VS Code's `"servers"` root key without clobbering user entries.
 */
export const copilotAdapter: HarnessAdapter = {
  id: 'copilot',
  capabilities: {
    tier: 1,
    supportsProject: true,
    supportsGlobal: false,
    supportsPathRules: true,
    supportsSkills: true,
    supportsAgents: true,
    supportsHooks: false,
    supportsMcp: true,
    nativeAgentsMd: true,
    nativeAgentsSkillsDir: true,
  },

  plan(ir: CanonicalIR, ctx: AdapterContext): AdapterOutput {
    const writes: PlannedWrite[] = [];
    const diagnostics: Diagnostic[] = [];

    // 1. Path-scoped rules -> .github/instructions/<id>.instructions.md (`applyTo:`)
    for (const rule of ir.rules) {
      if (!appliesTo('copilot', rule.harnesses)) continue;
      if (rule.trigger !== 'glob' || rule.globs.length === 0) continue;
      const fm: Record<string, unknown> = {
        applyTo: rule.globs.join(','),
      };
      if (rule.description) fm.description = rule.description;
      if (rule.excludeAgent) fm.excludeAgent = rule.excludeAgent;
      writes.push({
        path: toPosixRelPath(path.posix.join('.github', 'instructions', `${rule.id}.instructions.md`)),
        scope: ctx.scope,
        harness: 'copilot',
        kind: 'rule',
        priority: rule.priority,
        ruleId: rule.id,
        description: rule.description,
        content: formatMarkdownWithFrontmatter(fm, rule.body),
      });
    }

    // 2. Custom agents -> .github/agents/<name>.agent.md
    for (const agent of ir.agents) {
      if (!appliesTo('copilot', agent.harnesses)) continue;
      const fm: Record<string, unknown> = {
        name: agent.name,
        description: agent.description || `Custom agent ${agent.name}`,
      };
      if (agent.tools.length > 0) fm.tools = agent.tools;
      writes.push({
        path: toPosixRelPath(path.posix.join('.github', 'agents', `${agent.name}.agent.md`)),
        scope: ctx.scope,
        harness: 'copilot',
        kind: 'agent',
        description: agent.description,
        content: formatMarkdownWithFrontmatter(fm, agent.body),
      });
    }

    // 3. VS Code MCP -> .vscode/mcp.json (uses `"servers"`, NOT `"mcpServers"`)
    const servers: Record<string, Record<string, unknown>> = {};
    const env = (name: string) => `\${env:${name}}`;
    for (const [id, spec, base] of mcpEntries(ir, 'copilot')) {
      const entry: Record<string, unknown> = { type: spec.transport, ...base };
      if (spec.url) entry.url = spec.url;
      if (spec.env && Object.keys(spec.env).length > 0) entry.env = rewriteEnvRecord(spec.env, env);
      if (spec.headers && Object.keys(spec.headers).length > 0) entry.headers = rewriteEnvRecord(spec.headers, env);
      servers[id] = entry;
    }
    if (Object.keys(servers).length > 0) {
      const vscodeMcpAbs = path.join(ctx.workspaceDir, '.vscode', 'mcp.json');
      const existing = readMergeBase(
        vscodeMcpAbs,
        JSON.parse,
        { code: 'VSCODE_MCP_PARSE', harness: 'copilot' },
        diagnostics,
      );
      if (existing) {
        const prevServers =
          existing.servers && typeof existing.servers === 'object' && !Array.isArray(existing.servers)
            ? (existing.servers as Record<string, unknown>)
            : {};
        writes.push({
          path: '.vscode/mcp.json',
          scope: 'project',
          harness: 'copilot',
          kind: 'mcp',
          mergeStrategy: 'json-merge',
          owned: ownedKeys(['servers'], servers),
          content: `${JSON.stringify({ ...existing, servers: { ...prevServers, ...servers } }, null, 2)}\n`,
        });
      }
    }

    return { writes, diagnostics };
  },
};
