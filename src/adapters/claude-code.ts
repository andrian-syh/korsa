import path from 'node:path';
import { formatMarkdownWithFrontmatter, normalizeLf } from '../core/frontmatter.js';
import { ownedKeys } from '../core/merge-ownership.js';
import { toPosixRelPath } from '../core/paths.js';
import type {
  AdapterContext,
  AdapterOutput,
  CanonicalAgent,
  CanonicalIR,
  Diagnostic,
  HarnessAdapter,
  OwnedValue,
  PlannedWrite,
} from '../core/types.js';
import { appliesTo, mcpEntries, readMergeBase } from './shared.js';

const CLAUDE_MODEL_TIERS: Record<string, string> = {
  fast: 'haiku',
  balanced: 'sonnet',
  reasoning: 'opus',
  flash_lite: 'haiku',
  flash: 'haiku',
  pro: 'opus',
};

const AGY_TO_CLAUDE_TOOLS: Record<string, string> = {
  read_file: 'Read',
  view_file: 'Read',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  run_command: 'Bash',
  search_web: 'WebSearch',
  list_dir: 'Glob',
  grep_search: 'Grep',
};

const CLAUDE_RESERVED_AGENT_NAMES = new Set([
  'explore',
  'plan',
  'general-purpose',
  'claude',
  'statusline-setup',
  'claude-code-guide',
  'web-fetch',
]);

export function resolveClaudeConfigDir(homeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CLAUDE_CONFIG_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(homeDir, '.claude');
}

/**
 * Counts brace-expanded glob patterns per rule (ignoring patterns without `{...}`),
 * matching Claude Code's 1,000-pattern brace-expansion budget.
 */
export function countExpandedGlobs(globs: readonly string[]): number {
  const countOne = (pattern: string): number => {
    const brace = /\{([^{}]+)\}/.exec(pattern);
    if (!brace) return 1;
    const alts = brace[1].split(',').length;
    const rest = countOne(`${pattern.slice(0, brace.index)}${pattern.slice(brace.index + brace[0].length)}`);
    return Math.min(10_001, alts * rest);
  };
  let total = 0;
  for (const g of globs) {
    if (!g.includes('{')) continue;
    total = Math.min(10_001, total + countOne(g));
  }
  return total;
}

function translateClaudeTools(tools: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tools) {
    const mapped = AGY_TO_CLAUDE_TOOLS[t] ?? t;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

function formatClaudeRule(body: string, globs?: string[]): string {
  const cleanBody = normalizeLf(body).trim();
  if (!globs || globs.length === 0) return `${cleanBody}\n`;
  // Claude Code .claude/rules/ reads ONLY `paths:`; strips all other keys so malformed fields never leak.
  return formatMarkdownWithFrontmatter({ paths: globs }, cleanBody);
}

function formatClaudeAgent(agent: CanonicalAgent): string {
  const fm: Record<string, unknown> = {
    name: agent.name,
    description: agent.description || `Subagent ${agent.name}`,
  };
  const tools = translateClaudeTools(agent.tools);
  if (tools.length > 0) fm.tools = tools.join(', ');
  if (agent.disallowedTools && agent.disallowedTools.length > 0) {
    fm.disallowedTools = translateClaudeTools(agent.disallowedTools).join(', ');
  }
  if (agent.model && agent.model !== 'inherit') {
    fm.model = CLAUDE_MODEL_TIERS[agent.model] ?? agent.model;
  }
  if (agent.effort) fm.effort = agent.effort;
  if (agent.permissionMode) fm.permissionMode = agent.permissionMode;
  if (agent.maxTurns !== undefined) fm.maxTurns = agent.maxTurns;
  if (agent.isolation) fm.isolation = agent.isolation;
  if (agent.skills && agent.skills.length > 0) fm.skills = agent.skills;
  if (agent.background !== undefined) fm.background = agent.background;
  if (agent.memoryScope && agent.memoryScope !== 'none') fm.memory = agent.memoryScope;
  if (agent.omitBaseContext) fm.omitClaudeMd = true;
  return formatMarkdownWithFrontmatter(fm, agent.body);
}

function unwrapClaudeHooksBlock(raw: Record<string, unknown>): Record<string, unknown> {
  if (
    Object.keys(raw).length === 1 &&
    raw.hooks &&
    typeof raw.hooks === 'object' &&
    !Array.isArray(raw.hooks)
  ) {
    return raw.hooks as Record<string, unknown>;
  }
  return raw;
}

function mergeClaudeHooksNonDestructively(
  baseHooksRaw: unknown,
  incomingRaw: Record<string, unknown>,
): Record<string, unknown> {
  const baseHooks =
    baseHooksRaw && typeof baseHooksRaw === 'object' && !Array.isArray(baseHooksRaw)
      ? { ...(baseHooksRaw as Record<string, unknown>) }
      : {};
  const incoming = unwrapClaudeHooksBlock(incomingRaw);

  for (const [eventKey, eventVal] of Object.entries(incoming)) {
    if (!Array.isArray(eventVal)) {
      baseHooks[eventKey] = eventVal;
      continue;
    }
    const existingList = Array.isArray(baseHooks[eventKey]) ? [...(baseHooks[eventKey] as unknown[])] : [];
    const seen = new Set(existingList.map((item) => JSON.stringify(item)));
    for (const item of eventVal) {
      const sig = JSON.stringify(item);
      if (!seen.has(sig)) {
        seen.add(sig);
        existingList.push(item);
      }
    }
    baseHooks[eventKey] = existingList;
  }
  return baseHooks;
}

/**
 * Tier-1 Full Adapter for Anthropic Claude Code (CLI, Desktop, VS Code, JetBrains).
 * - Emits a strict 1-line CLAUDE.md (`@AGENTS.md`) shim so Claude loads AGENTS.md even alongside CLAUDE.local.md
 *   with zero duplicated prose.
 * - Emits path-scoped rules with ONLY `paths:`, resolved copies of skills to `.claude/skills/`,
 *   subagents to `.claude/agents/`, and non-destructively merges `hooks` per event into `.claude/settings.json`.
 */
export const claudeCodeAdapter: HarnessAdapter = {
  id: 'claude-code',
  capabilities: {
    tier: 1,
    supportsProject: true,
    supportsGlobal: true,
    supportsPathRules: true,
    supportsSkills: true,
    supportsAgents: true,
    supportsHooks: true,
    supportsMcp: true,
    nativeAgentsMd: false,
    nativeAgentsSkillsDir: false,
  },

  plan(ir: CanonicalIR, ctx: AdapterContext): AdapterOutput {
    const writes: PlannedWrite[] = [];
    const diagnostics: Diagnostic[] = [];
    const isGlobal = ctx.scope === 'global';
    const claudeDir = isGlobal ? resolveClaudeConfigDir(ctx.homeDir) : '.claude';
    const joinTarget = (...parts: string[]) =>
      isGlobal ? path.join(claudeDir, ...parts) : toPosixRelPath(path.posix.join(claudeDir, ...parts));

    // 1. Strict 1-line CLAUDE.md shim (project) or global <CLAUDE_CONFIG_DIR>/CLAUDE.md
    if (isGlobal) {
      const globalBody = [ir.globalProfile, ir.globalInvariants].filter(Boolean).join('\n\n').trim();
      writes.push({
        path: path.join(claudeDir, 'CLAUDE.md'),
        scope: 'global',
        harness: 'claude-code',
        kind: 'always_on',
        priority: 0,
        content: `${globalBody || '# Global Instructions'}\n`,
        metadata: { isMemorySnapshot: true },
      });
    } else {
      writes.push({
        path: 'CLAUDE.md',
        scope: 'project',
        harness: 'claude-code',
        kind: 'always_on',
        priority: 0,
        content: '@AGENTS.md\n',
      });
    }

    // 2. Path-scoped & on-demand rules (exclude project-private items when compiling --global)
    const canonicalSkillNames = new Set(ir.skills.map((s) => s.name));
    for (const rule of ir.rules) {
      if (isGlobal && rule.visibility === 'private') continue;
      if (!appliesTo('claude-code', rule.harnesses)) continue;

      if (rule.trigger === 'glob') {
        writes.push({
          path: joinTarget('rules', `${rule.id}.md`),
          scope: ctx.scope,
          harness: 'claude-code',
          kind: 'rule',
          priority: rule.priority,
          ruleId: rule.id,
          description: rule.description,
          content: formatClaudeRule(rule.body, rule.globs),
          metadata: {
            globsCount: rule.globs.length,
            expandedGlobsCount: countExpandedGlobs(rule.globs),
          },
        });
      } else if (rule.trigger === 'model_decision' || rule.trigger === 'manual') {
        const skillName = `rule-${rule.id}`;
        if (skillName.length > 64 || canonicalSkillNames.has(skillName)) {
          diagnostics.push({
            severity: 'error',
            code: 'CLAUDE_RULE_SKILL_INVALID',
            harness: 'claude-code',
            path: rule.sourcePath,
            message:
              skillName.length > 64
                ? `Synthetic skill name "${skillName}" exceeds 64 chars`
                : `Synthetic skill name "${skillName}" collides with an existing skill in skills/`,
          });
          continue;
        }
        const desc = rule.description || `Apply rule ${rule.id} when relevant`;
        const fm: Record<string, unknown> = { name: skillName, description: desc };
        if (rule.trigger === 'model_decision') fm['user-invocable'] = false;
        if (rule.trigger === 'manual') fm['disable-model-invocation'] = true;
        writes.push({
          path: joinTarget('skills', skillName, 'SKILL.md'),
          scope: ctx.scope,
          harness: 'claude-code',
          kind: 'skill',
          priority: rule.priority,
          ruleId: rule.id,
          description: desc,
          content: formatMarkdownWithFrontmatter(fm, rule.body),
          metadata: {
            name: skillName,
            description: desc,
            disableModelInvocation: rule.trigger === 'manual',
          },
        });
      } else if (rule.trigger === 'always_on') {
        writes.push({
          path: joinTarget('rules', `${rule.id}.md`),
          scope: ctx.scope,
          harness: 'claude-code',
          kind: 'always_on',
          priority: rule.priority,
          ruleId: rule.id,
          content: formatClaudeRule(rule.body),
          metadata: { isUnconditionalClaudeRule: true },
        });
      }
    }

    // 3. Resolved deterministic copies of canonical skills to .claude/skills/ (zero symlinks)
    for (const skill of ir.skills) {
      if (!appliesTo('claude-code', skill.harnesses)) continue;
      const skillFm: Record<string, unknown> = {
        name: skill.name,
        description: skill.description,
        ...(skill.whenToUse ? { when_to_use: skill.whenToUse } : {}),
        ...(skill.allowedTools ? { 'allowed-tools': skill.allowedTools } : {}),
        ...(skill.disableModelInvocation ? { 'disable-model-invocation': true } : {}),
        ...(skill.userInvocable !== undefined ? { 'user-invocable': skill.userInvocable } : {}),
        ...(skill.context ? { context: skill.context } : {}),
        ...(skill.agent ? { agent: skill.agent } : {}),
        ...(skill.model ? { model: CLAUDE_MODEL_TIERS[skill.model] ?? skill.model } : {}),
        ...(skill.effort ? { effort: skill.effort } : {}),
        ...(skill.argumentHint ? { 'argument-hint': skill.argumentHint } : {}),
        ...(skill.paths && skill.paths.length > 0 ? { paths: skill.paths } : {}),
        ...(skill.license ? { license: skill.license } : {}),
        ...(skill.compatibility ? { compatibility: skill.compatibility } : {}),
        ...(skill.metadata ? { metadata: skill.metadata } : {}),
      };
      writes.push({
        path: joinTarget('skills', skill.name, 'SKILL.md'),
        scope: ctx.scope,
        harness: 'claude-code',
        kind: 'skill',
        content: formatMarkdownWithFrontmatter(skillFm, skill.body),
        metadata: {
          name: skill.name,
          description: skill.description,
          whenToUse: skill.whenToUse,
          disableModelInvocation: skill.disableModelInvocation,
        },
      });
      for (const extra of skill.extraFiles) {
        writes.push({
          path: joinTarget('skills', skill.name, extra.relPath),
          scope: ctx.scope,
          harness: 'claude-code',
          kind: 'other',
          content: extra.content,
        });
      }
    }

    // 4. Subagents -> .claude/agents/<name>.md (exclude private in --global; guard reserved names)
    for (const agent of ir.agents) {
      if (isGlobal && agent.visibility === 'private') continue;
      if (!appliesTo('claude-code', agent.harnesses)) continue;
      if (CLAUDE_RESERVED_AGENT_NAMES.has(agent.name)) {
        diagnostics.push({
          severity: 'error',
          code: 'CLAUDE_RESERVED_AGENT_NAME',
          harness: 'claude-code',
          path: agent.sourcePath,
          message: `Agent name "${agent.name}" collides with a built-in Claude Code agent; rename it.`,
        });
        continue;
      }
      const desc = agent.description || `Subagent ${agent.name}`;
      writes.push({
        path: joinTarget('agents', `${agent.name}.md`),
        scope: ctx.scope,
        harness: 'claude-code',
        kind: 'agent',
        description: desc,
        content: formatClaudeAgent(agent),
        metadata: {
          name: agent.name,
          description: desc,
          agentDescriptionTokens: ctx.estimateTokens(`${agent.name}\n${desc}`),
        },
      });
    }

    // 5. Non-destructive hooks merge per event into .claude/settings.json
    const rawHooks = isGlobal ? ir.sharedHooks?.claudeCode : ir.hooks.claudeCode;
    if (rawHooks && Object.keys(rawHooks).length > 0) {
      const settingsAbs = isGlobal
        ? path.join(claudeDir, 'settings.json')
        : path.join(ctx.workspaceDir, '.claude', 'settings.json');
      const base = readMergeBase(
        settingsAbs,
        JSON.parse,
        { code: 'CLAUDE_SETTINGS_PARSE', harness: 'claude-code' },
        diagnostics,
      );
      if (base) {
        const mergedHooks = mergeClaudeHooksNonDestructively(base.hooks, rawHooks);
        const merged = { ...base, hooks: mergedHooks };
        writes.push({
          path: isGlobal ? settingsAbs : joinTarget('settings.json'),
          scope: ctx.scope,
          harness: 'claude-code',
          kind: 'hooks',
          mergeStrategy: 'json-merge',
          owned: Object.entries(unwrapClaudeHooksBlock(rawHooks)).flatMap(([event, value]): OwnedValue[] =>
            Array.isArray(value)
              ? value.map((item) => ({ at: ['hooks', event], value: item, item: true }))
              : [{ at: ['hooks', event], value }],
          ),
          content: `${JSON.stringify(merged, null, 2)}\n`,
        });
      }
    }

    // 6. Global MCP merge into ~/.claude.json (shared/global servers only; project .mcp.json handled by Layer 0)
    if (isGlobal) {
      const mcpServers: Record<string, Record<string, unknown>> = {};
      for (const [id, spec, base] of mcpEntries(ir, 'claude-code')) {
        if (spec.visibility === 'private') continue;
        const entry: Record<string, unknown> = { type: spec.transport, ...base };
        if (spec.url) entry.url = spec.url;
        if (spec.headers && Object.keys(spec.headers).length > 0) entry.headers = spec.headers;
        mcpServers[id] = entry;
      }
      if (Object.keys(mcpServers).length > 0) {
        const claudeJson = path.join(ctx.homeDir, '.claude.json');
        const base = readMergeBase(
          claudeJson,
          JSON.parse,
          { code: 'CLAUDE_GLOBAL_JSON_PARSE', harness: 'claude-code' },
          diagnostics,
        );
        if (base) {
          const prevMcp =
            base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
              ? (base.mcpServers as Record<string, unknown>)
              : {};
          writes.push({
            path: claudeJson,
            scope: 'global',
            harness: 'claude-code',
            kind: 'mcp',
            mergeStrategy: 'json-merge',
            owned: ownedKeys(['mcpServers'], mcpServers),
            content: `${JSON.stringify({ ...base, mcpServers: { ...prevMcp, ...mcpServers } }, null, 2)}\n`,
          });
        }
      }
    }

    return { writes, diagnostics };
  },
};
