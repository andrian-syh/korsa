import path from 'node:path';
import { resolvePlaneBPaths } from '../core/paths.js';
import { KORSA_VERSION } from '../core/version.js';
import { buildSessionContext, patchTargets, vaultWriteReason } from './hook-core.js';
import {
  createBundleWriter,
  mcpServerArgs,
  PLUGIN_META,
  renderHookRunner,
  renderMcpLauncher,
  renderMemorySkill,
  resolvePluginContext,
  type PluginContext,
  type PluginOptions,
  type PluginResult,
} from './shared.js';

export interface CodexHookPayload {
  cwd?: string;
  source?: string;
  tool_input?: { command?: unknown; file_path?: unknown; path?: unknown };
}

const deny = (reason: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});

/** Codex never honors `permissionDecision: "ask"` (the tool still runs), so this only denies or stays silent. */
export function evaluateCodexHook(
  event: string,
  payload: CodexHookPayload,
  ctx: PluginContext,
): Record<string, unknown> | null {
  if (event === 'SessionStart') {
    const additionalContext = buildSessionContext(ctx, payload.source === 'compact', payload.cwd);
    return additionalContext ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } } : null;
  }
  if (event === 'PreToolUse') {
    const input = payload.tool_input ?? {};
    const patch = typeof input.command === 'string' ? input.command : '';
    const directPaths = [input.file_path, input.path].filter((p): p is string => typeof p === 'string');
    const reason = vaultWriteReason([...patchTargets(patch), ...directPaths], ctx.vaultDir, payload.cwd);
    return reason ? deny(reason) : null;
  }
  return null;
}

/**
 * Generates an Agent Plugins bundle for Codex that doubles as its own local marketplace.
 * Hooks need Codex 0.175.0 or later and the user's trust through `/hooks`.
 */
export function buildCodexPlugin(options: PluginOptions): PluginResult {
  const ctx = resolvePluginContext(options);
  const pluginDir = path.resolve(options.outDir ?? path.join(resolvePlaneBPaths({ homeDir: ctx.homeDir }).stateDir, 'codex-plugin'));
  const { emit, emitJson, written, skipped } = createBundleWriter(pluginDir);

  emitJson('plugin.json', {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: 'korsa',
    version: KORSA_VERSION,
    ...PLUGIN_META,
    extensions: {
      'com.openai': {
        interface: {
          displayName: 'Korsa Context & Memory',
          shortDescription: 'Recall and record project memory',
          category: 'Developer Tools',
        },
        hooks: './hooks/codex-hooks.json',
      },
    },
  });
  emitJson('.agents/plugins/marketplace.json', {
    name: 'korsa-local',
    interface: { displayName: 'Korsa' },
    plugins: [
      {
        name: 'korsa',
        source: { source: 'local', path: './' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Developer Tools',
      },
    ],
  });
  emitJson('mcp.json', {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      korsa: { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/scripts/korsa-mcp.mjs', ...mcpServerArgs(ctx, 'codex')] },
    },
  });

  // Codex replaces ${PLUGIN_ROOT} itself on every OS. Never add commandWindows with %PLUGIN_ROOT%:
  // Windows hooks run in PowerShell, which leaves it unexpanded.
  const command = (event: string) => `node "\${PLUGIN_ROOT}/scripts/korsa-hook.mjs" ${event}`;
  emitJson('hooks/codex-hooks.json', {
    hooks: {
      SessionStart: [
        {
          matcher: 'startup|resume|clear|compact',
          hooks: [{ type: 'command', command: command('SessionStart'), timeout: 10, statusMessage: 'Checking Korsa handoff' }],
        },
      ],
      PreToolUse: [
        {
          matcher: '^(apply_patch|Edit|Write)$',
          hooks: [{ type: 'command', command: command('PreToolUse'), timeout: 10, onFailure: 'block' }],
        },
      ],
    },
  });
  emit('scripts/korsa-mcp.mjs', renderMcpLauncher());
  emit('scripts/korsa-hook.mjs', renderHookRunner({
    module: 'codex.js',
    evaluator: 'evaluateCodexHook',
    context: ctx,
    onError: { PreToolUse: deny('Korsa vault guard failed; retry, or ask the person to make the change.') },
  }));
  emit('skills/korsa-memory/SKILL.md', renderMemorySkill());

  return { pluginDir, written, skipped };
}
