import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import YAML from 'yaml';
import { DEFAULT_CODEX_MAX_CHAIN_BYTES } from '../core/budget.js';
import { ownedKeys } from '../core/merge-ownership.js';
import { renderToml } from '../core/toml.js';
import type {
  AdapterContext,
  AdapterOutput,
  CanonicalIR,
  CanonicalAgent,
  Diagnostic,
  HarnessAdapter,
  McpServerSpec,
  PlannedWrite,
} from '../core/types.js';
import { hasEnvPlaceholder, soleEnvName } from './env-placeholders.js';
import { planNestedAgentsMd, planRuleSkills } from './rule-delivery.js';
import { appliesTo, mcpEntries, mergeHooks, ownedHooks, readMergeBase } from './shared.js';

function getCodexHome(homeDir: string): string {
  const envHome = process.env.CODEX_HOME?.trim();
  return envHome ? path.resolve(envHome) : path.join(homeDir, '.codex');
}

const MANUAL_ONLY_POLICY = { policy: { allow_implicit_invocation: false } };

function policyWrite(skillDir: string, policy: Record<string, unknown>): PlannedWrite {
  return {
    path: `${skillDir}/agents/openai.yaml`,
    scope: 'project',
    harness: 'codex',
    kind: 'other',
    content: `${YAML.stringify(policy, { lineWidth: 0 }).trimEnd()}\n`,
  };
}

function formatCodexAgent(agent: CanonicalAgent): string {
  const description = agent.description || `Subagent ${agent.name}`;
  return renderToml({
    name: agent.name,
    description,
    developer_instructions: agent.body.trim() || description,
    // Tier names and other vendors' models do not exist in Codex; leaving them out inherits the parent's.
    ...(agent.model.startsWith('gpt-') ? { model: agent.model } : {}),
    ...(agent.effort ? { model_reasoning_effort: agent.effort } : {}),
  });
}

/** Codex never expands `${VAR}` in values; it takes variable names through dedicated keys. */
function codexServer(
  spec: McpServerSpec,
  base: Record<string, unknown>,
): { entry: Record<string, unknown>; unsupported: string[] } {
  const entry: Record<string, unknown> = { ...base };
  delete entry.env;
  const unsupported: string[] = [];
  const env: Record<string, string> = {};
  const envVars: string[] = [];
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (soleEnvName(value) === key) envVars.push(key);
    else {
      env[key] = value;
      if (hasEnvPlaceholder(value)) unsupported.push(`env.${key}`);
    }
  }
  if (envVars.length > 0) entry.env_vars = envVars;
  if (Object.keys(env).length > 0) entry.env = env;

  if (spec.url) entry.url = spec.url;
  const literal: Record<string, string> = {};
  const fromEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.headers ?? {})) {
    const bearer = key.toLowerCase() === 'authorization' ? soleEnvName(value, 'Bearer ') : undefined;
    const name = soleEnvName(value);
    if (bearer) entry.bearer_token_env_var = bearer;
    else if (name) fromEnv[key] = name;
    else {
      literal[key] = value;
      if (hasEnvPlaceholder(value)) unsupported.push(`headers.${key}`);
    }
  }
  if (Object.keys(literal).length > 0) entry.http_headers = literal;
  if (Object.keys(fromEnv).length > 0) entry.env_http_headers = fromEnv;
  if ([spec.command, spec.url, ...(spec.args ?? [])].some((v) => v && hasEnvPlaceholder(v))) unsupported.push('command, args, or url');
  return { entry, unsupported };
}

/**
 * Tier-1 Full Adapter for OpenAI Codex (CLI, VS Code Extension, App).
 * - Never writes `AGENTS.override.md` (reserved for user-local overrides).
 * - Never duplicates root `AGENTS.md` or `.agents/skills/` (served by Layer 0).
 * - Emits nested `<subdir>/AGENTS.md` for subdir-scoped rules, `.codex/skills/rule-<id>` for the
 *   others, `agents/openai.yaml` sidecars, `.codex/agents/*.toml`, and merges TOML `[mcp_servers]` into `.codex/config.toml` / `$CODEX_HOME/config.toml`.
 */
export const codexAdapter: HarnessAdapter = {
  id: 'codex',
  capabilities: {
    tier: 1,
    supportsProject: true,
    supportsGlobal: true,
    supportsPathRules: false,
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
      // 1. Subdir-scoped rules -> <subdir>/AGENTS.md; every other rule -> on-demand .codex/skills/rule-<id>
      writes.push(...planNestedAgentsMd(ir, ctx, 'codex'));
      const ruleSkills = planRuleSkills(ir, ctx, {
        harness: 'codex',
        diagnosticPrefix: 'CODEX',
        skillPath: (name) => `.codex/skills/${name}/SKILL.md`,
        include: (rule) => rule.trigger !== 'always_on' && !rule.subdir,
      });
      diagnostics.push(...ruleSkills.diagnostics);
      for (const { rule, name, write } of ruleSkills.skills) {
        writes.push(write);
        if (rule.trigger === 'manual') writes.push(policyWrite(`.codex/skills/${name}`, MANUAL_ONLY_POLICY));
      }

      // 2. `agents/openai.yaml` sidecars; Codex ignores `disable-model-invocation` in SKILL.md
      for (const skill of ir.skills) {
        if (!appliesTo('codex', skill.harnesses)) continue;
        const policy = {
          ...(skill.disableModelInvocation ? MANUAL_ONLY_POLICY : {}),
          ...skill.codexPolicy,
        };
        if (Object.keys(policy).length > 0) writes.push(policyWrite(`.agents/skills/${skill.name}`, policy));
      }
    }

    for (const agent of ir.agents) {
      if (isGlobal && agent.visibility === 'private') continue;
      if (!appliesTo('codex', agent.harnesses)) continue;
      const file = `${agent.name}.toml`;
      writes.push({
        path: isGlobal ? path.join(getCodexHome(ctx.homeDir), 'agents', file) : `.codex/agents/${file}`,
        scope: ctx.scope,
        harness: 'codex',
        kind: 'agent',
        description: agent.description,
        content: formatCodexAgent(agent),
      });
      if (agent.tools.length > 0 || agent.disallowedTools?.length) {
        diagnostics.push({
          severity: 'info',
          code: 'CODEX_AGENT_TOOLS_UNENFORCED',
          harness: 'codex',
          path: agent.sourcePath,
          message: `Codex cannot limit the tools of agent "${agent.name}"; it runs with the parent session's sandbox.`,
        });
      }
    }

    // 3. TOML config & MCP serializer (.codex/config.toml in project, $CODEX_HOME/config.toml in global)
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const [id, spec, base] of mcpEntries(ir, 'codex')) {
      if (isGlobal && spec.visibility === 'private') continue;
      const { entry, unsupported } = codexServer(spec, base);
      mcpServers[id] = entry;
      if (unsupported.length > 0) {
        diagnostics.push({
          severity: 'warn',
          code: 'CODEX_ENV_UNEXPANDED',
          harness: 'codex',
          message: `Codex passes \${VAR} literally in MCP server "${id}": ${unsupported.join(', ')}`,
        });
      }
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
        if (codexHooks && Object.keys(codexHooks).length > 0) merged.hooks = mergeHooks(existing.hooks, codexHooks);

        writes.push({
          path: targetRelOrAbs,
          scope: ctx.scope,
          harness: 'codex',
          kind: 'config',
          mergeStrategy: 'toml-merge',
          owned: [...ownedKeys(['mcp_servers'], mcpServers), ...ownedHooks(codexHooks ?? {})],
          content: renderToml(merged),
        });
      }
    }

    return { writes, diagnostics };
  },
};
