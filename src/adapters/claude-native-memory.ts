import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeLf } from '../core/frontmatter.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { resolveClaudeConfigDir } from './claude-code.js';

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
