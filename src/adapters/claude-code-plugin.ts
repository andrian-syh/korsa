import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadVaultConfig } from '../core/config.js';
import { formatMarkdownWithFrontmatter, normalizeLf } from '../core/frontmatter.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { loadProjectMemory } from '../core/memory.js';
import { resolvePlaneBPaths } from '../core/paths.js';
import { isPlaneATarget } from '../core/plane-a.js';
import { findSecrets } from '../core/secrets.js';
import { KORSA_VERSION } from '../core/version.js';
import { loadConflicts } from '../sync/gdrive-engine.js';
import { resolveClaudeConfigDir } from './claude-code.js';

export interface ClaudePluginOptions {
  vaultDir: string;
  project?: string;
  homeDir?: string;
  outDir?: string;
  cliEntryPath?: string;
  version?: string;
}

export interface ClaudePluginResult {
  pluginDir: string;
  written: string[];
  skipped: string[];
}

export interface ClaudeHookPayload {
  session_id?: string;
  source?: string;
  stop_hook_active?: boolean;
  transcript_path?: string;
  tool_name?: string;
  tool_input?: {
    file_path?: string;
    path?: string;
    content?: string;
    new_string?: string;
    edits?: Array<{ new_string?: string }>;
  };
}

const SESSION_MARKER_TTL_MS = 24 * 60 * 60 * 1000;

function collectToolInputText(toolInput: ClaudeHookPayload['tool_input']): string {
  if (!toolInput) return '';
  const parts: string[] = [];
  if (typeof toolInput.content === 'string') parts.push(toolInput.content);
  if (typeof toolInput.new_string === 'string') parts.push(toolInput.new_string);
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (edit && typeof edit.new_string === 'string') parts.push(edit.new_string);
    }
  }
  return parts.join('\n');
}

function shouldSuppressSessionStart(vaultDir: string, handoffs: Array<{ summary: string }>, source?: string): boolean {
  if (source === 'compact') return false;
  const agentsMd = path.join(vaultDir, 'AGENTS.md');
  if (!fs.existsSync(agentsMd)) return false;
  try {
    const content = normalizeLf(fs.readFileSync(agentsMd, 'utf8'));
    return handoffs.every((h) => content.includes(h.summary));
  } catch {
    return false;
  }
}

/**
 * Pure evaluator for Korsa's native Claude Code hooks:
 * - `SessionStart` (`startup|resume|clear|compact`): dedupes against root AGENTS.md so clean sessions emit null (0 tokens).
 * - `PreToolUse` (`Write|Edit|MultiEdit`): scans only Plane A writes; emits `permissionDecision: "deny"` on literal secrets.
 * - `Stop` (opt-in via `stopNudge`): respects `stop_hook_active` and 24h per-session marker in `pluginDataDir`.
 */
export function evaluateClaudeHook(
  event: 'SessionStart' | 'PreToolUse' | 'Stop',
  payload: ClaudeHookPayload,
  ctx: {
    vaultDir: string;
    project: string;
    homeDir?: string;
    pluginDataDir?: string;
    stopNudge?: boolean;
  },
): Record<string, unknown> | null {
  const vaultDir = path.resolve(ctx.vaultDir);

  if (event === 'SessionStart') {
    const config = loadVaultConfig(vaultDir);
    const memory = loadProjectMemory(vaultDir, ctx.project);
    const conflicts = loadConflicts(config.vault.id, ctx.homeDir);
    const active = memory.working.filter((w) => w.status !== 'completed').slice(0, 2);
    const noConflicts = conflicts.length === 0;
    const noNewHandoff = active.length === 0 || shouldSuppressSessionStart(vaultDir, active, payload.source);
    if (noConflicts && noNewHandoff) {
      return null;
    }

    const lines: string[] = [];
    if (active.length > 0 && (payload.source === 'compact' || !noNewHandoff)) {
      lines.push(`Korsa active handoff (${ctx.project}):`);
      for (const w of active) {
        lines.push(`- [${w.device} | ${w.branch}] ${w.summary}`);
      }
    }
    if (conflicts.length > 0) {
      lines.push(`Korsa Drive conflicts (${conflicts.length}): run "korsa cloud conflicts" or korsa_recall.`);
    }
    if (payload.source === 'compact') {
      lines.push(`Use korsa_recall (project "${ctx.project}") if details were compacted.`);
    }
    const additionalContext = lines.join('\n').slice(0, 1000);
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext,
      },
    };
  }

  if (event === 'PreToolUse') {
    const input = payload.tool_input;
    const targetPath = String(input?.file_path ?? input?.path ?? '');
    if (!targetPath || !isPlaneATarget(targetPath, vaultDir)) {
      return null;
    }
    const text = collectToolInputText(input);
    const hits = findSecrets(text);
    if (hits.length > 0) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            `Korsa blocked literal secret in Plane A write (${hits.join(', ')}). Use \${ENV_VAR} placeholders instead of raw credentials.`,
        },
      };
    }
    return null;
  }

  if (event === 'Stop') {
    const optIn = ctx.stopNudge === true || process.env.CLAUDE_PLUGIN_OPTION_STOPNUDGE === 'true';
    if (!optIn || payload.stop_hook_active === true) {
      return null;
    }
    const sessionId = (payload.session_id || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
    const dataDir = ctx.pluginDataDir
      ? path.resolve(ctx.pluginDataDir)
      : path.join(resolvePlaneBPaths({ homeDir: ctx.homeDir }).cacheDir, 'claude-sessions');
    const sessionsDir = path.join(dataDir, 'sessions');
    const markerPath = path.join(sessionsDir, `${sessionId}.json`);
    const now = Date.now();
    if (fs.existsSync(markerPath)) {
      try {
        const stat = fs.statSync(markerPath);
        if (now - stat.mtimeMs < SESSION_MARKER_TTL_MS) {
          return null;
        }
      } catch {
        // Proceed cleanly on stat errors.
      }
    }
    atomicWriteFileSync(markerPath, `${JSON.stringify({ sessionId, nudgedAt: new Date(now).toISOString() })}\n`);
    return {
      decision: 'block',
      reason: 'If durable facts or decisions emerged in this session, save them with korsa_memory_add or korsa_handoff_set before stopping.',
    };
  }

  return null;
}

/**
 * Generates a self-contained Claude Code plugin bundle (zero top-level `bin/` so claude.ai & Cowork accept it,
 * strict `userConfig.options`, `.mcp.json` using `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}`,
 * non-blocking sync `SessionStart`, fail-closed `PreToolUse` secret guard, and forked `korsa-audit` skill).
 */
export function buildClaudeCodePlugin(options: ClaudePluginOptions): ClaudePluginResult {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const vaultDir = path.resolve(options.vaultDir);
  const config = loadVaultConfig(vaultDir);
  const project = options.project ?? config.defaultProject;
  const planeB = resolvePlaneBPaths({ homeDir });
  const pluginDir = path.resolve(options.outDir ?? path.join(planeB.stateDir, 'claude-plugin'));
  const cliEntryAbs = path.resolve(options.cliEntryPath ?? path.resolve(import.meta.dirname, '..', 'cli.js'));
  const hookEvaluatorAbs = path.resolve(import.meta.dirname, 'claude-code-plugin.js');
  const version = options.version ?? KORSA_VERSION;

  const written: string[] = [];
  const skipped: string[] = [];
  const emit = (rel: string, content: string | Buffer) => {
    const abs = path.join(pluginDir, ...rel.split('/'));
    const status = atomicWriteFileSync(abs, content);
    if (status === 'written') written.push(rel);
    else skipped.push(rel);
  };

  // 1. .claude-plugin/plugin.json (never puts mcpServers inside plugin.json; uses userConfig safely)
  const pluginJson = {
    name: 'korsa',
    displayName: 'Korsa Context & Memory',
    version,
    description: 'Plain-text cross-harness context compiler, BM25 memory recall, and Google Drive vault sync.',
    author: { name: 'korsa' },
    homepage: 'https://github.com/andrian-syh/korsa',
    repository: 'https://github.com/andrian-syh/korsa',
    license: 'MIT',
    userConfig: {
      stopNudge: {
        type: 'boolean',
        title: 'Remind to capture memory before stopping',
        description: 'Run a once-per-session Stop check reminding to persist durable facts or handoffs.',
        default: false,
      },
    },
  };
  emit('.claude-plugin/plugin.json', `${JSON.stringify(pluginJson, null, 2)}\n`);

  // 2. .claude-plugin/marketplace.json (no duplicate version on source "./")
  const marketplaceJson = {
    name: 'korsa-local',
    owner: { name: 'korsa' },
    plugins: [
      {
        name: 'korsa',
        source: './',
        description: 'Plain-text cross-harness context compiler and BM25 memory server.',
      },
    ],
  };
  emit('.claude-plugin/marketplace.json', `${JSON.stringify(marketplaceJson, null, 2)}\n`);

  // 3. .mcp.json using ${CLAUDE_PLUGIN_ROOT}/scripts/ (zero top-level bin/) and ${CLAUDE_PLUGIN_DATA}
  const mcpJson = {
    mcpServers: {
      korsa: {
        type: 'stdio',
        command: process.execPath,
        args: [
          '${CLAUDE_PLUGIN_ROOT}/scripts/korsa-mcp.mjs',
          '--data-dir=${CLAUDE_PLUGIN_DATA}',
          '--vault',
          vaultDir,
          '--project',
          project,
          '--harness',
          'claude-code',
        ],
      },
    },
  };
  emit('.mcp.json', `${JSON.stringify(mcpJson, null, 2)}\n`);

  // 4. Launcher & hook scripts under scripts/ (never bin/)
  const mcpLauncher = [
    '#!/usr/bin/env node',
    `const cliUrl = ${JSON.stringify(pathToFileURL(cliEntryAbs).href)};`,
    'const args = process.argv.slice(2).filter((a) => !a.startsWith("--data-dir="));',
    'const mod = await import(cliUrl);',
    'const code = await mod.runCli(["mcp", ...args]);',
    'process.exitCode = code;',
    '',
  ].join('\n');
  emit('scripts/korsa-mcp.mjs', mcpLauncher);

  const hookRunner = [
    '#!/usr/bin/env node',
    `const evalUrl = ${JSON.stringify(pathToFileURL(hookEvaluatorAbs).href)};`,
    'const event = process.argv[2];',
    `const vaultDir = ${JSON.stringify(vaultDir)};`,
    `const project = ${JSON.stringify(project)};`,
    `const homeDir = ${JSON.stringify(homeDir)};`,
    'try {',
    "  let raw = '';",
    '  for await (const chunk of process.stdin) raw += chunk;',
    '  raw = raw.trim();',
    '  const payload = raw ? JSON.parse(raw) : {};',
    '  const { evaluateClaudeHook } = await import(evalUrl);',
    '  const out = evaluateClaudeHook(event, payload, {',
    '    vaultDir,',
    '    project,',
    '    homeDir,',
    '    pluginDataDir: process.env.CLAUDE_PLUGIN_DATA,',
    '  });',
    '  if (out) process.stdout.write(JSON.stringify(out) + "\\n");',
    '} catch (err) {',
    "  if (event === 'PreToolUse') {",
    '    process.stdout.write(JSON.stringify({',
    '      hookSpecificOutput: {',
    "        hookEventName: 'PreToolUse',",
    "        permissionDecision: 'ask',",
    "        permissionDecisionReason: 'Korsa secret scanner encountered an unexpected error; verify Plane A write manually.',",
    '      },',
    '    }) + "\\n");',
    '  }',
    '}',
    '',
  ].join('\n');
  emit('scripts/korsa-hook.mjs', hookRunner);

  // 5. hooks/hooks.json (top-level "hooks" wrapper per Claude Code plugin contract)
  const hooksJson = {
    hooks: {
      SessionStart: [
        {
          matcher: 'startup|resume|clear|compact',
          hooks: [
            {
              type: 'command',
              command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/korsa-hook.mjs" SessionStart',
              timeout: 10,
              statusMessage: 'Checking Korsa handoff and vault state',
            },
          ],
        },
      ],
      PreToolUse: [
        {
          matcher: 'Write|Edit|MultiEdit',
          hooks: [
            {
              type: 'command',
              command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/korsa-hook.mjs" PreToolUse',
              timeout: 10,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/korsa-hook.mjs" Stop',
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  emit('hooks/hooks.json', `${JSON.stringify(hooksJson, null, 2)}\n`);

  // 6. Skills (inline memory workflow + forked curator audit)
  emit(
    'skills/korsa-memory/SKILL.md',
    formatMarkdownWithFrontmatter(
      {
        name: 'korsa-memory',
        description:
          'Recalls, records, supersedes, and audits durable project memory in Korsa. Use when checking past decisions, recording facts, or updating session handoffs.',
      },
      [
        '# Korsa Memory Workflow',
        '',
        '1. Search first with `korsa_recall` and fetch truncated hits via `korsa_get`.',
        '2. Append durable facts with `korsa_memory_add` or correct prior facts via `korsa_memory_patch`.',
        '3. Record architectural decisions via `korsa_decision_add` and active progress via `korsa_handoff_set`.',
      ].join('\n'),
    ),
  );

  emit(
    'skills/korsa-audit/SKILL.md',
    formatMarkdownWithFrontmatter(
      {
        name: 'korsa-audit',
        description:
          'Audits Korsa vault memory health, unresolved links, and harness token budgets in an isolated subagent context.',
        'disable-model-invocation': true,
        context: 'fork',
        agent: 'korsa:korsa-curator',
        effort: 'low',
      },
      [
        '# Korsa Vault Audit',
        '',
        'Inspect `projects/` topics, decisions, and handoffs alongside root `AGENTS.md`. Report bloat, stale handoffs, or unresolved references without modifying source files.',
      ].join('\n'),
    ),
  );

  // 7. Read-only korsa-curator subagent (no memory: project split-brain; no hooks/mcpServers/permissionMode)
  emit(
    'agents/korsa-curator.md',
    formatMarkdownWithFrontmatter(
      {
        name: 'korsa-curator',
        description: 'Audits Korsa vault memory, budgets, and cross-session continuity read-only.',
        model: 'haiku',
        effort: 'low',
        maxTurns: 15,
        omitClaudeMd: true,
        tools: 'Read, Grep, Glob',
      },
      'Inspect Korsa vault topics, ADRs, and rules read-only using Read, Grep, and Glob. Return concise findings with exact file paths and entry IDs.',
    ),
  );

  return { pluginDir, written, skipped };
}

/**
 * Non-destructively maintains a 3-line Korsa pointer block inside Claude Code's native Auto Memory
 * (`<CLAUDE_CONFIG_DIR>/projects/<encoded>/memory/MEMORY.md`) without overwriting user-written notes.
 */
export function syncClaudeNativeMemoryPointer(options: {
  workspaceDir: string;
  vaultDir: string;
  project: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): { status: 'written' | 'skipped' | 'disabled'; path?: string; reason?: string } {
  const env = options.env ?? process.env;
  if (env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1' || env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === 'true') {
    return { status: 'disabled', reason: 'CLAUDE_CODE_DISABLE_AUTO_MEMORY is set' };
  }

  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const claudeDir = resolveClaudeConfigDir(homeDir, env);
  const resolvedWorkspace = path.resolve(options.workspaceDir);
  const overrideProjectDir = env.CLAUDE_CODE_PROJECT_DIR_NAME?.trim();
  const rawEncoded = overrideProjectDir || resolvedWorkspace.replace(/[^A-Za-z0-9]/g, '-');
  const encoded = rawEncoded.length > 200 ? `${rawEncoded.slice(0, 190)}-${sha256(rawEncoded).slice(0, 8)}` : rawEncoded;

  const memoryMd = path.join(claudeDir, 'projects', encoded, 'memory', 'MEMORY.md');
  const relPointer = `korsa recall --project ${options.project} (MCP: korsa_recall) | vault=${path.resolve(options.vaultDir).replace(/\\/g, '/')}`;
  const blockBody = `- Korsa Memory Pointer: query durable facts via \`${relPointer}\`. Do not duplicate facts here.`;
  const blockHash = sha256(blockBody).slice(0, 12);
  const startMarker = `<!-- korsa:memory-pointer:start sha256:${blockHash} -->`;
  const endMarker = '<!-- korsa:memory-pointer:end -->';
  const managedBlock = `${startMarker}\n${blockBody}\n${endMarker}`;

  let nextContent: string;
  if (!fs.existsSync(memoryMd)) {
    nextContent = `# Project Memory\n\n${managedBlock}\n`;
  } else {
    const existing = normalizeLf(fs.readFileSync(memoryMd, 'utf8'));
    const re = /<!-- korsa:memory-pointer:start[^>]*-->[\s\S]*?<!-- korsa:memory-pointer:end -->/;
    if (re.test(existing)) {
      nextContent = existing.replace(re, () => managedBlock);
      if (!nextContent.endsWith('\n')) nextContent += '\n';
    } else {
      const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
      nextContent = `${existing}${sep}${managedBlock}\n`;
    }
  }

  const lines = nextContent.slice(0, -1).split('\n').length;
  const bytes = Buffer.byteLength(nextContent, 'utf8');
  if (lines > 195 || bytes > 24_000) {
    return {
      status: 'skipped',
      path: memoryMd,
      reason: `MEMORY.md (${lines} lines, ${bytes} B) leaves insufficient room for Korsa pointer under 200L/25KB cap`,
    };
  }

  const writeStatus = atomicWriteFileSync(memoryMd, nextContent);
  return { status: writeStatus, path: memoryMd };
}
