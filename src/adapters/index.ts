import { AdapterRegistry, createAdapterRegistry } from '../core/registry.js';
import type { HarnessAdapter } from '../core/types.js';
import { antigravityAdapter } from './antigravity.js';
import { claudeCodeAdapter } from './claude-code.js';
import { codexAdapter } from './codex.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { openCodeAdapter } from './opencode.js';
import { universalAdapter } from './universal.js';

export const builtinAdapters: readonly HarnessAdapter[] = [
  universalAdapter,
  claudeCodeAdapter,
  antigravityAdapter,
  codexAdapter,
  openCodeAdapter,
  cursorAdapter,
  copilotAdapter,
];

export function createBuiltinRegistry(extraAdapters: readonly HarnessAdapter[] = []): AdapterRegistry {
  return createAdapterRegistry([...builtinAdapters, ...extraAdapters]);
}
