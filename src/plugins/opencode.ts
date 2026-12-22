import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { READ_ONLY_PERMISSIONS, resolveOpenCodeConfigDir } from '../adapters/opencode.js';
import { buildSessionContext, patchTargets, secretWriteReason } from './hook-core.js';
import {
  CLI_ENTRY,
  createBundleWriter,
  CURATOR,
  mcpServerArgs,
  MEMORY_SKILL,
  resolvePluginContext,
  type PluginContext,
  type PluginOptions,
  type PluginResult,
} from './shared.js';

interface Editor<T> {
  get(id: string): unknown;
  add(value: T): void;
  set(id: string, value: T): void;
  update(id: string, change: (value: Record<string, unknown>) => void): void;
}

interface Domain {
  transform(change: (editor: Editor<Record<string, unknown>>) => void): Promise<unknown>;
}

interface Hooks<E> {
  hook(name: string, handler: (event: E) => void): Promise<unknown>;
}

/** The parts of the OpenCode V2 plugin context Korsa uses. */
export interface OpenCodeContext {
  location: { directory: string };
  skill: Domain;
  agent: Domain;
  mcp: Domain;
  tool: Hooks<{ tool: string; input?: Record<string, unknown> }>;
  session: Hooks<{ system: unknown[] }>;
}

export interface OpenCodePlugin {
  id: string;
  setup(ctx: OpenCodeContext): Promise<void>;
}

/**
 * OpenCode V2 server plugin: registers the MCP server, memory skill, and read-only curator, blocks
 * secrets in vault writes, and restores the handoff after compaction. IDs the user defined are kept.
 */
export function createOpenCodePlugin(context: PluginContext & { nodePath: string }): OpenCodePlugin {
  return {
    id: 'korsa',
    async setup(ctx) {
      await ctx.mcp.transform((editor) => {
        if (editor.get('korsa')) return;
        editor.set('korsa', {
          type: 'local',
          command: [context.nodePath, CLI_ENTRY, 'mcp', ...mcpServerArgs(context, 'opencode')],
          codemode: false,
        });
      });
      await ctx.skill.transform((editor) => {
        if (editor.get(MEMORY_SKILL.name)) return;
        editor.add({
          id: MEMORY_SKILL.name,
          name: MEMORY_SKILL.name,
          description: MEMORY_SKILL.description,
          path: path.join(context.vaultDir, 'skills', MEMORY_SKILL.name, 'SKILL.md'),
          content: MEMORY_SKILL.body,
        });
      });
      await ctx.agent.transform((editor) => {
        if (editor.get(CURATOR.name)) return;
        editor.update(CURATOR.name, (agent) => {
          agent.description = CURATOR.description;
          agent.mode = 'subagent';
          agent.system = CURATOR.body(context.vaultDir);
          // The vault usually lies outside the open project.
          agent.permissions = [...READ_ONLY_PERMISSIONS, { action: 'external_directory', resource: '*', effect: 'allow' }];
        });
      });

      await ctx.tool.hook('execute.before', ({ tool, input = {} }) => {
        if (tool !== 'write' && tool !== 'edit' && tool !== 'patch') return;
        const patch = typeof input.patchText === 'string' ? input.patchText : '';
        const paths = tool === 'patch' ? patchTargets(patch) : [String(input.path ?? '')];
        const texts = [patch, input.content, input.newString];
        const reason = secretWriteReason({ paths, texts, cwd: ctx.location.directory }, context.vaultDir);
        if (reason) throw new Error(reason);
      });
      await ctx.session.hook('compaction', (event) => {
        event.system.push({ type: 'text', text: buildSessionContext(context, true) });
      });
    },
  };
}

/** Writes the auto-loaded global plugin file. OpenCode ignores `.mjs` there, so the name must end in `.js`. */
export function buildOpenCodePlugin(options: PluginOptions): PluginResult {
  const ctx = resolvePluginContext(options);
  const pluginDir = path.resolve(options.outDir ?? path.join(resolveOpenCodeConfigDir(ctx.homeDir), 'plugins'));
  const { emit, written, skipped } = createBundleWriter(pluginDir);
  const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, 'opencode.js')).href;
  emit('korsa.js', [
    `import { createOpenCodePlugin } from ${JSON.stringify(moduleUrl)};`,
    '',
    `export default createOpenCodePlugin(${JSON.stringify({ ...ctx, nodePath: process.execPath }, null, 2)});`,
    '',
  ].join('\n'));
  return { pluginDir, written, skipped };
}
