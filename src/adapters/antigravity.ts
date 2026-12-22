import path from 'node:path';
import { formatMarkdownWithFrontmatter } from '../core/frontmatter.js';
import { ownedKeys } from '../core/merge-ownership.js';
import { toPosixRelPath } from '../core/paths.js';
import type {
  AdapterContext,
  AdapterOutput,
  CanonicalAgent,
  CanonicalIR,
  Diagnostic,
  HarnessAdapter,
  PlannedWrite,
  RuleTrigger,
} from '../core/types.js';
import { isMcpTool, translateTools } from './agent-tools.js';
import { appliesTo, mcpEntries, readMergeBase } from './shared.js';

const RESERVED_AGENT_NAMES = new Set([
  'self',
  'browser',
  'research',
  'image-generator',
  'deepagent',
  'review-agent',
]);

const AGY_MODEL_TIERS: Record<string, string> = {
  fast: 'flash',
  reasoning: 'pro',
  flash_lite: 'flash_lite',
  flash: 'flash',
  pro: 'pro',
  inherit: 'inherit',
};

/** Extra native tools an agent file may name; a misspelled name can hang the subagent. */
const AGY_NATIVE_TOOLS = new Set([
  'send_message', 'call_mcp_tool', 'manage_task', 'schedule', 'define_subagent', 'manage_subagents',
  'ask_question', 'generate_image', 'list_resources', 'read_resource',
]);

const RETIRED_HOOK_MATCHERS = /\b(view_file|replace_file_content|multi_replace_file_content|write_to_file|Bash)\b/;
const FLAT_HOOK_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
const GROUPED_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

// Expands simple {a,b} brace lists and prefixes workspace-relative globs with double-star
// so Antigravity's absolute-path glob matcher never silently misses rules.
const MAX_EXPANDED_GLOBS_PER_INPUT = 256;

export function expandAntigravityGlobs(globs: readonly string[]): string[] {
  const expanded: string[] = [];
  const expandOne = (pattern: string, budget: { remaining: number }): string[] => {
    if (budget.remaining <= 0) return [];
    const brace = /\{([^{}]+)\}/.exec(pattern);
    if (!brace) {
      budget.remaining -= 1;
      return [pattern];
    }
    const parts = brace[1].split(',').map((p) => p.trim()).filter(Boolean);
    const out: string[] = [];
    for (const part of parts) {
      if (budget.remaining <= 0) break;
      out.push(
        ...expandOne(
          `${pattern.slice(0, brace.index)}${part}${pattern.slice(brace.index + brace[0].length)}`,
          budget,
        ),
      );
    }
    return out;
  };

  const seen = new Set<string>();
  for (const raw of globs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const budget = { remaining: MAX_EXPANDED_GLOBS_PER_INPUT };
    for (const item of expandOne(trimmed, budget)) {
      const normalized = item.startsWith('**/') || item.startsWith('/') || item.startsWith('*')
        ? item
        : `**/${item.replace(/^\.\//, '')}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        expanded.push(normalized);
      }
    }
  }
  return expanded;
}

function mapAntigravityTools(agent: CanonicalAgent): { tools: string[]; dropped: string[]; inheritMcp: boolean } {
  if (agent.tools.length === 0) return { tools: ['read_file', 'send_message'], dropped: [], inheritMcp: true };
  const inheritMcp = agent.tools.some((t) => isMcpTool(t) || t === 'call_mcp_tool');
  const { tools, dropped } = translateTools(
    agent.tools.filter((t) => !isMcpTool(t)),
    {
      read: 'read_file', edit: 'edit_file', write: 'write_file', shell: 'run_command', grep: 'grep_search',
      glob: 'find_by_name', list: 'list_dir', websearch: 'search_web', agent: 'invoke_subagent',
    },
    (name) => AGY_NATIVE_TOOLS.has(name),
  );
  const always = ['send_message', ...(inheritMcp ? ['call_mcp_tool'] : [])];
  return { tools: [...new Set([...tools, ...always])], dropped, inheritMcp };
}

function formatAntigravityRule(
  trigger: RuleTrigger,
  body: string,
  options?: { description?: string; globs?: string[] },
): string {
  const fm: Record<string, unknown> = { trigger };
  if (trigger === 'glob' && options?.globs && options.globs.length > 0) {
    fm.globs = expandAntigravityGlobs(options.globs).join(', ');
  }
  if (options?.description) fm.description = options.description;
  return formatMarkdownWithFrontmatter(fm, body);
}

function formatAntigravityAgent(agent: CanonicalAgent, tools: string[], inheritMcp: boolean): string {
  const hasShell = tools.includes('run_command');
  const fm: Record<string, unknown> = {
    name: agent.name,
    description: agent.description || `Subagent ${agent.name}`,
    mainAgent: false,
    subagent: true,
    tools,
    commandExecutionPolicy: hasShell ? 'sandbox' : 'off',
    ...(inheritMcp ? {} : { inheritMcp: false }),
  };
  if (agent.model && agent.model !== 'inherit') {
    fm.model = AGY_MODEL_TIERS[agent.model] ?? agent.model;
  }
  if (agent.omitBaseContext) {
    fm.excludeDefaultComponents = true;
  }
  return formatMarkdownWithFrontmatter(fm, agent.body);
}

function validateAntigravityHooks(hooksDoc: Record<string, unknown>, diagnostics: Diagnostic[]): void {
  for (const [groupName, groupVal] of Object.entries(hooksDoc)) {
    if (!groupVal || typeof groupVal !== 'object' || Array.isArray(groupVal)) {
      diagnostics.push({
        severity: 'warn',
        code: 'AGY_HOOK_GROUP_INVALID',
        harness: 'antigravity',
        message: `Antigravity hook group "${groupName}" should be a named object containing lifecycle event arrays.`,
      });
      continue;
    }
    for (const [eventKey, handlers] of Object.entries(groupVal as Record<string, unknown>)) {
      if (eventKey === 'enabled') continue;
      if (!FLAT_HOOK_EVENTS.has(eventKey) && !GROUPED_HOOK_EVENTS.has(eventKey)) {
        diagnostics.push({
          severity: 'warn',
          code: 'AGY_HOOK_EVENT_UNKNOWN',
          harness: 'antigravity',
          message: `Unknown Antigravity hook event "${eventKey}" in group "${groupName}".`,
        });
        continue;
      }
      if (!Array.isArray(handlers)) continue;
      if (GROUPED_HOOK_EVENTS.has(eventKey)) {
        for (const entry of handlers) {
          const matcher = typeof (entry as { matcher?: unknown })?.matcher === 'string'
            ? (entry as { matcher: string }).matcher
            : '';
          if (matcher && RETIRED_HOOK_MATCHERS.test(matcher)) {
            diagnostics.push({
              severity: 'warn',
              code: 'AGY_HOOK_RETIRED_MATCHER',
              harness: 'antigravity',
              message: `Hook matcher "${matcher}" in "${groupName}.${eventKey}" references a retired or non-Antigravity tool name; use active names like read_file, edit_file, write_file, run_command.`,
            });
          }
        }
      }
    }
  }
}

// Tier-1 Full Adapter for Google Antigravity (App 2.0, CLI `agy`, IDE, ACP Extensions).
// - Never duplicates always-on invariants (served by Layer 0 root AGENTS.md) or `.agents/skills/`.
// - Expands `{a,b}` braces and prefixes relative globs with double-star for absolute-path matching.
// - Emits compliant subagents (`mainAgent: false`, `subagent: true`, active tools, mapped model tiers).
// - Emits per-tool `tools.<name>.eager: true` (never server-level `eager`) and canonical `url`.
// - Never touches LS-owned `~/.gemini/config/config.json`.
export const antigravityAdapter: HarnessAdapter = {
  id: 'antigravity',
  capabilities: {
    tier: 1,
    supportsProject: true,
    supportsGlobal: true,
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
    const isGlobal = ctx.scope === 'global';
    const baseRulesDir = isGlobal ? path.join(ctx.homeDir, '.gemini', 'config', 'rules') : '.agents/rules';
    const baseAgentsDir = isGlobal ? path.join(ctx.homeDir, '.gemini', 'config', 'agents') : '.agents/agents';
    const joinTarget = (base: string, ...parts: string[]) =>
      isGlobal ? path.join(base, ...parts) : toPosixRelPath(path.posix.join(base, ...parts));

    if (isGlobal) {
      const globalBody = [ir.globalProfile, ir.globalInvariants].filter(Boolean).join('\n\n').trim();
      writes.push({
        path: path.join(ctx.homeDir, '.gemini', 'config', 'AGENTS.md'),
        scope: 'global',
        harness: 'antigravity',
        kind: 'always_on',
        priority: 0,
        content: `${globalBody || '# Global Antigravity Instructions'}\n`,
        metadata: { demotable: false },
      });

      // Emit global skills to ~/.gemini/config/skills/<name>/SKILL.md
      for (const skill of ir.skills) {
        if (!appliesTo('antigravity', skill.harnesses)) continue;
        const skillFm: Record<string, unknown> = {
          name: skill.name,
          description: skill.description,
          ...(skill.license ? { license: skill.license } : {}),
          ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
          ...(skill.disableModelInvocation ? { 'disable-model-invocation': true } : {}),
        };
        writes.push({
          path: path.join(ctx.homeDir, '.gemini', 'config', 'skills', skill.name, 'SKILL.md'),
          scope: 'global',
          harness: 'antigravity',
          kind: 'skill',
          content: formatMarkdownWithFrontmatter(skillFm, skill.body),
          metadata: {
            name: skill.name,
            description: skill.description,
            disableModelInvocation: skill.disableModelInvocation,
          },
        });
        for (const extra of skill.extraFiles) {
          writes.push({
            path: path.join(ctx.homeDir, '.gemini', 'config', 'skills', skill.name, ...extra.relPath.split('/')),
            scope: 'global',
            harness: 'antigravity',
            kind: 'other',
            content: extra.content,
          });
        }
      }
    }

    // 1. Modular rules -> .agents/rules/<id>.md (or <subdir>/.agents/rules/<id>.md when subdir-scoped)
    for (const rule of ir.rules) {
      if (isGlobal && rule.visibility === 'private') continue;
      if (!appliesTo('antigravity', rule.harnesses)) continue;
      if (rule.trigger === 'manual') {
        diagnostics.push({
          severity: 'info',
          code: 'AGY_MANUAL_RULE_CLI_NOTICE',
          harness: 'antigravity',
          path: rule.sourcePath,
          message: `Rule "${rule.id}" uses trigger: manual (not auto-loaded in Antigravity CLI; prefer model_decision for CLI parity).`,
        });
      }
      const isAlwaysOn = rule.trigger === 'always_on';
      const rulePath = !isGlobal && rule.subdir
        ? toPosixRelPath(path.posix.join(rule.subdir, '.agents', 'rules', `${rule.id}.md`))
        : joinTarget(baseRulesDir, `${rule.id}.md`);

      writes.push({
        path: rulePath,
        scope: ctx.scope,
        harness: 'antigravity',
        kind: isAlwaysOn ? 'always_on' : 'rule',
        priority: rule.priority,
        ruleId: rule.id,
        description: rule.description,
        subdir: rule.subdir,
        content: formatAntigravityRule(rule.trigger, rule.body, {
          description: rule.description,
          globs: rule.globs,
        }),
        metadata: {
          description: rule.description,
          demotable: isAlwaysOn && rule.priority >= 1,
        },
      });
    }

    // 2. Native subagents -> .agents/agents/<name>.md (or ~/.gemini/config/agents/<name>.md)
    for (const agent of ir.agents) {
      if (isGlobal && agent.visibility === 'private') continue;
      if (!appliesTo('antigravity', agent.harnesses)) continue;
      if (RESERVED_AGENT_NAMES.has(agent.name)) {
        diagnostics.push({
          severity: 'error',
          code: 'AGY_RESERVED_AGENT_NAME',
          harness: 'antigravity',
          path: agent.sourcePath,
          message: `Agent name "${agent.name}" collides with a reserved Antigravity built-in agent; rename it.`,
        });
        continue;
      }
      const { tools, dropped, inheritMcp } = mapAntigravityTools(agent);
      if (dropped.length > 0) {
        diagnostics.push({
          severity: 'warn',
          code: 'AGY_AGENT_TOOL_DROPPED',
          harness: 'antigravity',
          path: agent.sourcePath,
          message: `Agent "${agent.name}" lists tools Antigravity does not have: ${dropped.join(', ')}`,
        });
      }
      const desc = agent.description || `Subagent ${agent.name}`;
      writes.push({
        path: joinTarget(baseAgentsDir, `${agent.name}.md`),
        scope: ctx.scope,
        harness: 'antigravity',
        kind: 'agent',
        description: desc,
        content: formatAntigravityAgent(agent, tools, inheritMcp),
        metadata: {
          name: agent.name,
          description: desc,
          agentDescriptionTokens: ctx.estimateTokens(`${agent.name}\n${desc}`),
        },
      });
    }

    // 3. Antigravity hooks (workspace .agents/hooks.json or global ~/.gemini/config/hooks.json, non-destructive merge)
    const rawHooks = isGlobal ? ir.sharedHooks?.antigravity : ir.hooks.antigravity;
    if (rawHooks && Object.keys(rawHooks).length > 0) {
      validateAntigravityHooks(rawHooks, diagnostics);
      const hooksRelOrAbs = isGlobal ? path.join(ctx.homeDir, '.gemini', 'config', 'hooks.json') : '.agents/hooks.json';
      const hooksReadAbs = isGlobal ? hooksRelOrAbs : path.join(ctx.workspaceDir, '.agents', 'hooks.json');
      const base = readMergeBase(
        hooksReadAbs,
        JSON.parse,
        { code: 'AGY_HOOKS_PARSE', harness: 'antigravity' },
        diagnostics,
      );
      if (base) {
        writes.push({
          path: hooksRelOrAbs,
          scope: ctx.scope,
          harness: 'antigravity',
          kind: 'hooks',
          mergeStrategy: 'json-merge',
          owned: ownedKeys([], rawHooks),
          content: `${JSON.stringify({ ...base, ...rawHooks }, null, 2)}\n`,
        });
      }
    }

    // 4. MCP config (canonical `url`, per-tool `tools.<name>.eager: true`, non-destructive merge)
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const [id, spec, base] of mcpEntries(ir, 'antigravity')) {
      if (isGlobal && spec.visibility === 'private') continue;
      const entry: Record<string, unknown> = { ...base };
      if (spec.url) entry.url = spec.url;
      if (spec.headers && Object.keys(spec.headers).length > 0) entry.headers = spec.headers;
      const eagerTools = spec.alwaysLoadTools && spec.alwaysLoadTools.length > 0
        ? spec.alwaysLoadTools
        : id === 'korsa'
          ? ['korsa_recall']
          : [];
      if (eagerTools.length > 0) {
        const toolsMap: Record<string, { eager: true }> = {};
        for (const toolName of eagerTools) toolsMap[toolName] = { eager: true };
        entry.tools = toolsMap;
      }
      mcpServers[id] = entry;
    }

    if (Object.keys(mcpServers).length > 0) {
      if (isGlobal) {
        const targetPath = path.join(ctx.homeDir, '.gemini', 'config', 'mcp_config.json');
        const base = readMergeBase(
          targetPath,
          JSON.parse,
          { code: 'AGY_GLOBAL_MCP_PARSE', harness: 'antigravity' },
          diagnostics,
        );
        if (base) {
          const prevMcp =
            base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
              ? (base.mcpServers as Record<string, unknown>)
              : {};
          writes.push({
            path: targetPath,
            scope: 'global',
            harness: 'antigravity',
            kind: 'mcp',
            mergeStrategy: 'json-merge',
            owned: ownedKeys(['mcpServers'], mcpServers),
            content: `${JSON.stringify({ ...base, mcpServers: { ...prevMcp, ...mcpServers } }, null, 2)}\n`,
          });
        }
      } else {
        diagnostics.push({
          severity: 'info',
          code: 'AGY_GLOBAL_MCP_RECOMMENDED',
          harness: 'antigravity',
          message: 'Run `korsa connect antigravity` (or `--plugin`) once per device to register MCP servers in ~/.gemini/config/.',
        });
      }
    }

    return { writes, diagnostics };
  },
};
