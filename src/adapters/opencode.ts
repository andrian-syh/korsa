import path from 'node:path';
import { formatMarkdownWithFrontmatter } from '../core/frontmatter.js';
import { ownedKeys } from '../core/merge-ownership.js';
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
import { isMcpTool, translateTools } from './agent-tools.js';
import { rewriteEnvPlaceholders, rewriteEnvRecord } from './env-placeholders.js';
import { joinPosix, planNestedAgentsMd, planRuleSkills } from './rule-delivery.js';
import { appliesTo, mcpEntries, readMergeBase } from './shared.js';

type PermissionRule = { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' };

const rule = (action: string, effect: PermissionRule['effect'], resource = '*'): PermissionRule => ({ action, resource, effect });

/** OpenCode asks before reading env files; an agent-level `read` allow would silently undo that. */
const READ_RULES: readonly PermissionRule[] = [
  rule('read', 'allow'),
  rule('read', 'ask', '*.env'),
  rule('read', 'ask', '*.env.*'),
  rule('read', 'allow', '*.env.example'),
];

/** Read-only rules in OpenCode order, where the last matching rule wins. */
export const READ_ONLY_PERMISSIONS: readonly PermissionRule[] = [
  rule('*', 'deny'),
  ...READ_RULES,
  rule('glob', 'allow'),
  rule('grep', 'allow'),
];

export function resolveOpenCodeConfigDir(homeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return path.join(xdg ? path.resolve(xdg) : path.join(homeDir, '.config'), 'opencode');
}

function toActions(tools: readonly string[]): { tools: string[]; dropped: string[] } {
  const { tools: actions, dropped } = translateTools(
    tools,
    {
      read: 'read', list: 'read', edit: 'edit', write: 'edit', shell: 'shell', grep: 'grep', glob: 'glob',
      webfetch: 'webfetch', websearch: 'websearch', agent: 'subagent', skill: 'skill',
    },
    isMcpTool,
  );
  // mcp__server__tool -> server_tool
  return { tools: actions.map((a) => (isMcpTool(a) ? a.slice('mcp__'.length).replace('__', '_') : a)), dropped };
}

function agentPermissions(agent: CanonicalAgent): { permissions: PermissionRule[]; dropped: string[] } {
  const allowed = toActions(agent.tools);
  const denied = toActions(agent.disallowedTools ?? []);
  const permissions: PermissionRule[] = [];
  if (agent.tools.length > 0) {
    permissions.push(rule('*', 'deny'));
    for (const action of allowed.tools) permissions.push(...(action === 'read' ? READ_RULES : [rule(action, 'allow')]));
    for (const skill of agent.skills ?? []) permissions.push(rule('skill', 'allow', skill));
  }
  permissions.push(...denied.tools.map((action) => rule(action, 'deny')));
  return { permissions, dropped: [...allowed.dropped, ...denied.dropped] };
}

/**
 * Tier-1 adapter for OpenCode V2 (CLI, TUI, Desktop).
 * - OpenCode reads root and nested `AGENTS.md` and `.agents/skills/` itself, so Layer 0 is not repeated.
 * - It has no path-scoped rules: `always_on` rules become `instructions`, all others `rule-<id>` skills.
 * - Everything merges into `.opencode/opencode.json`, which leaves a user's root `opencode.json(c)` alone.
 */
export const openCodeAdapter: HarnessAdapter = {
  id: 'opencode',
  capabilities: {
    tier: 1,
    supportsProject: true,
    supportsGlobal: true,
    supportsPathRules: false,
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
    const isGlobal = ctx.scope === 'global';
    const configDir = isGlobal ? resolveOpenCodeConfigDir(ctx.homeDir) : '.opencode';
    const target = (...parts: string[]) => (isGlobal ? path.join(configDir, ...parts) : joinPosix(configDir, ...parts));

    if (isGlobal) {
      const body = [ir.globalProfile, ir.globalInvariants].filter(Boolean).join('\n\n').trim();
      writes.push({
        path: target('AGENTS.md'),
        scope: 'global',
        harness: 'opencode',
        kind: 'always_on',
        priority: 0,
        content: `${body || '# Global OpenCode Instructions'}\n`,
      });
      for (const skill of ir.skills) {
        if (!appliesTo('opencode', skill.harnesses)) continue;
        writes.push({
          path: target('skills', skill.name, 'SKILL.md'),
          scope: 'global',
          harness: 'opencode',
          kind: 'skill',
          content: formatMarkdownWithFrontmatter(
            {
              name: skill.name,
              description: skill.description,
              ...(skill.disableModelInvocation ? { 'disable-model-invocation': true } : {}),
            },
            skill.body,
          ),
          metadata: {
            name: skill.name,
            description: skill.description,
            disableModelInvocation: skill.disableModelInvocation,
          },
        });
        for (const extra of skill.extraFiles) {
          writes.push({
            path: target('skills', skill.name, ...extra.relPath.split('/')),
            scope: 'global',
            harness: 'opencode',
            kind: 'other',
            content: extra.content,
          });
        }
      }
    } else {
      writes.push(...planNestedAgentsMd(ir, ctx, 'opencode'));
    }

    const ruleSkills = planRuleSkills(ir, ctx, {
      harness: 'opencode',
      diagnosticPrefix: 'OPENCODE',
      skillPath: (name) => target('skills', name, 'SKILL.md'),
      include: (r) => r.trigger !== 'always_on' && (isGlobal || !r.subdir),
    });
    writes.push(...ruleSkills.skills.map((s) => s.write));
    diagnostics.push(...ruleSkills.diagnostics);

    const instructions: string[] = [];
    for (const r of ir.rules) {
      if (r.trigger !== 'always_on' || !appliesTo('opencode', r.harnesses)) continue;
      if (isGlobal ? r.visibility === 'private' : r.subdir) continue;
      const file = target('rules', `${r.id}.md`);
      instructions.push(file.split(path.sep).join('/'));
      writes.push({
        path: file,
        scope: ctx.scope,
        harness: 'opencode',
        kind: 'rule',
        priority: r.priority,
        ruleId: r.id,
        content: `${r.body.trim()}\n`,
      });
    }

    for (const agent of ir.agents) {
      if (isGlobal && agent.visibility === 'private') continue;
      if (!appliesTo('opencode', agent.harnesses)) continue;
      const { permissions, dropped } = agentPermissions(agent);
      if (dropped.length > 0) {
        diagnostics.push({
          severity: 'warn',
          code: 'OPENCODE_AGENT_TOOL_DROPPED',
          harness: 'opencode',
          path: agent.sourcePath,
          message: `Agent "${agent.name}" lists tools OpenCode does not have: ${dropped.join(', ')}`,
        });
      }
      const description = agent.description || `Subagent ${agent.name}`;
      writes.push({
        path: target('agents', `${agent.name}.md`),
        scope: ctx.scope,
        harness: 'opencode',
        kind: 'agent',
        description,
        content: formatMarkdownWithFrontmatter(
          {
            description,
            mode: 'subagent',
            // Tier names and bare Claude aliases have no provider, so OpenCode would reject the agent.
            ...(agent.model.includes('/') ? { model: agent.model } : {}),
            ...(agent.maxTurns !== undefined ? { steps: agent.maxTurns } : {}),
            ...(permissions.length > 0 ? { permissions } : {}),
          },
          agent.body,
        ),
      });
    }

    const env = (name: string) => `{env:${name}}`;
    const servers: Record<string, Record<string, unknown>> = {};
    for (const [id, spec] of mcpEntries(ir, 'opencode')) {
      if (isGlobal && spec.visibility === 'private') continue;
      servers[id] = spec.transport === 'http'
        ? { type: 'remote', url: rewriteEnvPlaceholders(spec.url ?? '', env) }
        : { type: 'local', command: [spec.command ?? '', ...(spec.args ?? [])].map((a) => rewriteEnvPlaceholders(a, env)) };
      if (spec.headers) servers[id].headers = rewriteEnvRecord(spec.headers, env);
      if (spec.env) servers[id].environment = rewriteEnvRecord(spec.env, env);
      // Code Mode hides tool names behind `execute`; memory tools must stay directly callable.
      if (id === 'korsa') servers[id].codemode = false;
    }

    if (Object.keys(servers).length > 0 || instructions.length > 0) {
      const configPath = target('opencode.json');
      const base = readMergeBase(
        isGlobal ? configPath : path.join(ctx.workspaceDir, configPath),
        JSON.parse,
        { code: 'OPENCODE_CONFIG_PARSE', harness: 'opencode' },
        diagnostics,
      );
      if (base) {
        const mcp = (base.mcp && typeof base.mcp === 'object' ? base.mcp : {}) as Record<string, unknown>;
        const previousServers = (mcp.servers && typeof mcp.servers === 'object' ? mcp.servers : {}) as Record<string, unknown>;
        const previousInstructions = Array.isArray(base.instructions) ? (base.instructions as unknown[]) : [];
        const merged = {
          $schema: 'https://opencode.ai/config.json',
          ...base,
          ...(instructions.length > 0 ? { instructions: [...new Set([...previousInstructions, ...instructions])] } : {}),
          ...(Object.keys(servers).length > 0 ? { mcp: { ...mcp, servers: { ...previousServers, ...servers } } } : {}),
        };
        writes.push({
          path: configPath,
          scope: ctx.scope,
          harness: 'opencode',
          kind: 'config',
          mergeStrategy: 'json-merge',
          owned: [
            ...ownedKeys(['mcp', 'servers'], servers),
            ...instructions.map((value): OwnedValue => ({ at: ['instructions'], value, item: true })),
          ],
          content: `${JSON.stringify(merged, null, 2)}\n`,
        });
      }
    }

    return { writes, diagnostics };
  },
};
