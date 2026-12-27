// One schema for every setting a user can change. `korsa.yaml` validation, `korsa config`, and the
// dashboard all read this table, so a new setting is one new row.

import {
  DEFAULT_AGENTS_MD_MAX_BYTES,
  DEFAULT_AGENTS_MD_MAX_LINES,
  DEFAULT_AGENTS_MD_WARN_BYTES,
  DEFAULT_AGENTS_MD_WARN_LINES,
  DEFAULT_AGY_MAX_FILE_BYTES,
  DEFAULT_AGY_MAX_TOKENS,
  DEFAULT_CLAUDE_MAX_AGENT_TOKENS,
  DEFAULT_CLAUDE_MAX_MEMORY_BYTES,
  DEFAULT_CLAUDE_MAX_MEMORY_LINES,
  DEFAULT_CLAUDE_MAX_RULE_GLOBS,
  DEFAULT_CODEX_MAX_CHAIN_BYTES,
  DEFAULT_CODEX_MAX_SKILL_CATALOG_CHARS,
  DEFAULT_CODEX_SAFE_CHAIN_BYTES,
  DEFAULT_CURSOR_MAX_RULE_LINES,
  DEFAULT_LINT_LIMITS,
  DEFAULT_SKILL_BODY_MAX_LINES,
  DEFAULT_SKILL_BODY_MAX_TOKENS,
  DEFAULT_SKILL_DESC_MAX_CHARS,
} from './budget.js';
import { KEBAB_SLUG_RE } from './paths.js';
import { SYNC_PROVIDER_IDS, VAULT_TIERS } from './sync-plan.js';

export type SettingValue = string | number | boolean | string[];

/** `vault` settings live in korsa.yaml and sync with it. `device` settings stay on this computer. */
export type SettingScope = 'vault' | 'device';

export type SettingType =
  | { kind: 'text'; pattern?: RegExp; hint?: string }
  | { kind: 'boolean' }
  | { kind: 'integer'; min: number }
  | { kind: 'choice'; options: readonly string[] }
  | { kind: 'list'; options: readonly string[] };

export interface Setting {
  key: string;
  scope: SettingScope;
  type: SettingType;
  description: string;
  default?: SettingValue;
}

export const HARNESS_IDS = ['claude-code', 'antigravity', 'codex', 'opencode', 'cursor', 'copilot'] as const;

const SLUG: SettingType = { kind: 'text', pattern: KEBAB_SLUG_RE, hint: 'lowercase letters, digits, and hyphens' };
const SLUG_LIST = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\s*,\s*[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const REF: SettingType = { kind: 'text', pattern: /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/, hint: 'a Git name such as "main"' };

const vault = (key: string, type: SettingType, description: string, value?: SettingValue): Setting =>
  ({ key, scope: 'vault', type, description, ...(value === undefined ? {} : { default: value }) });
const device = (key: string, type: SettingType, description: string, value?: SettingValue): Setting =>
  ({ key, scope: 'device', type, description, ...(value === undefined ? {} : { default: value }) });
const limit = (key: string, value: number, description: string): Setting =>
  vault(key, { kind: 'integer', min: 1 }, description, value);

export const SETTINGS: readonly Setting[] = [
  vault('vault.name', { kind: 'text' }, 'Name shown in the dashboard and in Google Drive', 'korsa-vault'),
  vault('defaultProject', SLUG, 'Project used when a command names none', 'default'),
  vault('targets', { kind: 'list', options: HARNESS_IDS }, 'Agents to write files for', [...HARNESS_IDS]),
  vault('globalReserveTokens', { kind: 'integer', min: 0 }, 'Antigravity tokens set aside for your global rules', 4000),
  vault('agentsMd.includeWorking', { kind: 'boolean' }, 'Include active working handoffs in AGENTS.md', false),

  vault('storage.providers.gdrive.enabled', { kind: 'boolean' }, 'Sync through Google Drive', false),
  vault('storage.providers.gdrive.space', { kind: 'choice', options: ['drive', 'appDataFolder'] }, 'Visible Drive folder or hidden app storage', 'drive'),
  vault('storage.providers.git.enabled', { kind: 'boolean' }, 'Sync through a Git repository', false),
  vault('storage.providers.git.remote', REF, 'Git remote to sync with', 'origin'),
  vault('storage.providers.git.branch', REF, 'Git branch to sync with', 'main'),
  ...VAULT_TIERS.map((tier) =>
    vault(`storage.folders.${tier}`, { kind: 'choice', options: SYNC_PROVIDER_IDS }, `Owner of ${tier}/ when two or more sync providers are on`, tier === 'shared' || tier === 'skills' ? 'git' : 'gdrive')),

  limit('budgets.agentsMdWarnLines', DEFAULT_AGENTS_MD_WARN_LINES, 'Warn when AGENTS.md has more lines'),
  limit('budgets.agentsMdWarnBytes', DEFAULT_AGENTS_MD_WARN_BYTES, 'Warn when AGENTS.md is larger, in bytes'),
  limit('budgets.agentsMdMaxLines', DEFAULT_AGENTS_MD_MAX_LINES, 'Most lines allowed in AGENTS.md'),
  limit('budgets.agentsMdMaxBytes', DEFAULT_AGENTS_MD_MAX_BYTES, 'Largest AGENTS.md allowed, in bytes'),
  limit('budgets.codexSafeChainBytes', DEFAULT_CODEX_SAFE_CHAIN_BYTES, 'Warn when the Codex AGENTS.md chain is larger, in bytes'),
  limit('budgets.codexMaxChainBytes', DEFAULT_CODEX_MAX_CHAIN_BYTES, 'Largest Codex AGENTS.md chain allowed, in bytes'),
  limit('budgets.codexMaxSkillCatalogChars', DEFAULT_CODEX_MAX_SKILL_CATALOG_CHARS, 'Longest Codex skill list allowed, in characters'),
  limit('budgets.antigravityMaxFileBytes', DEFAULT_AGY_MAX_FILE_BYTES, 'Largest Antigravity rule file allowed, in bytes'),
  limit('budgets.antigravityMaxTokens', DEFAULT_AGY_MAX_TOKENS, 'Antigravity always-on limit before the safety margin, in tokens'),
  limit('budgets.claudeMaxMemoryLines', DEFAULT_CLAUDE_MAX_MEMORY_LINES, 'Most lines of always-on text for Claude Code'),
  limit('budgets.claudeMaxMemoryBytes', DEFAULT_CLAUDE_MAX_MEMORY_BYTES, 'Largest always-on text for Claude Code, in bytes'),
  limit('budgets.claudeMaxAgentTokens', DEFAULT_CLAUDE_MAX_AGENT_TOKENS, 'Claude Code agent descriptions before the safety margin, in tokens'),
  limit('budgets.claudeMaxRuleGlobs', DEFAULT_CLAUDE_MAX_RULE_GLOBS, 'Most file patterns allowed in Claude Code rules'),
  limit('budgets.cursorMaxRuleLines', DEFAULT_CURSOR_MAX_RULE_LINES, 'Longest Cursor rule before a warning, in lines'),
  limit('budgets.maxSkillDescriptionChars', DEFAULT_SKILL_DESC_MAX_CHARS, 'Longest skill description allowed, in characters'),
  limit('budgets.maxSkillBodyLines', DEFAULT_SKILL_BODY_MAX_LINES, 'Longest skill before a warning, in lines'),
  limit('budgets.maxSkillBodyTokens', DEFAULT_SKILL_BODY_MAX_TOKENS, 'Longest skill before a warning, in tokens'),

  limit('lint.topicMaxBytes', DEFAULT_LINT_LIMITS.topicMaxBytes, 'Warn when a memory topic is larger, in bytes'),
  limit('lint.topicMaxLiveEntries', DEFAULT_LINT_LIMITS.topicMaxLiveEntries, 'Warn when a memory topic has more facts'),
  limit('lint.workingStaleDays', DEFAULT_LINT_LIMITS.workingStaleDays, 'Warn when an active handoff is older, in days'),
  limit('lint.coreInvariantsMaxLines', DEFAULT_LINT_LIMITS.coreInvariantsMaxLines, 'Warn when core/invariants.md has more lines'),

  device('deviceId', SLUG, 'Name of this device in memory and sync'),
  device('author', { kind: 'text' }, 'Your name'),
  device('defaultVaultDir', { kind: 'text' }, 'Vault used when a command names none'),

  device('agentProjects', { kind: 'text', pattern: SLUG_LIST, hint: 'project names separated by commas' }, 'More projects that agents may use, besides the one they are connected to'),

  device('autoSyncMinutes', { kind: 'integer', min: 0 }, 'Minutes between syncs while the dashboard runs. 0 turns automatic sync off', 0),

  device('ui.theme', { kind: 'choice', options: ['system', 'light', 'dark'] }, 'Dashboard theme', 'system'),
  device('ui.accent', { kind: 'choice', options: ['cobalt', 'teal', 'green', 'plum', 'ember'] }, 'Dashboard accent color', 'cobalt'),
  device('ui.textSize', { kind: 'choice', options: ['normal', 'large', 'larger'] }, 'Dashboard text size', 'normal'),
  device('ui.density', { kind: 'choice', options: ['comfortable', 'compact'] }, 'Dashboard spacing', 'comfortable'),
  device('ui.guide', { kind: 'boolean' }, 'Show the setup guide on the Overview page', true),
];

export function findSetting(key: string): Setting {
  const setting = SETTINGS.find((s) => s.key === key);
  if (!setting) throw new Error(`Unknown setting "${key}". Run "korsa config list" to see every setting.`);
  return setting;
}

/** Returns why `value` does not fit the setting, or null when it does. */
export function settingProblem({ type }: Setting, value: unknown): string | null {
  switch (type.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'integer':
      return Number.isSafeInteger(value) && (value as number) >= type.min ? null : `must be a whole number, ${type.min} or more`;
    case 'choice':
      return type.options.includes(value as string) ? null : `must be one of: ${type.options.join(', ')}`;
    case 'list': {
      const valid = Array.isArray(value) && value.length > 0 && value.every((v) => type.options.includes(v as string));
      return valid ? null : `must list one or more of: ${type.options.join(', ')}`;
    }
    case 'text': {
      if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) return 'must be one line of text';
      return !type.pattern || type.pattern.test(value) ? null : `must be ${type.hint}`;
    }
  }
}

/** Converts command-line or form text to the type of the setting. */
export function parseSettingText(setting: Setting, text: string): SettingValue {
  const raw = text.trim();
  const { kind } = setting.type;
  const value: unknown =
    kind === 'boolean' ? ({ true: true, on: true, false: false, off: false } as Record<string, boolean>)[raw.toLowerCase()]
    : kind === 'integer' ? (raw === '' ? NaN : Number(raw))
    : kind === 'list' ? [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))]
    : raw;
  const problem = settingProblem(setting, value);
  if (problem) throw new Error(`${setting.key} ${problem}`);
  return value as SettingValue;
}

export function readPath(root: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    root,
  );
}

/** Keys of korsa.yaml that are no settings, because a person has no reason to change them. */
const OTHER_KEYS = [
  'version', 'vault.id', 'storage.providers.gdrive.rootFolderId',
  'tokenEstimator.bytesDivisor', 'tokenEstimator.charsDivisor', 'tokenEstimator.safetyMargin',
];

/** Keys of a parsed korsa.yaml that nothing reads, such as a misspelled one. */
export function unknownKeys(root: unknown, prefix = ''): string[] {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
  const known = [...SETTINGS.filter((s) => s.scope === 'vault').map((s) => s.key), ...OTHER_KEYS];
  return Object.entries(root).flatMap(([name, value]) => {
    const key = `${prefix}${name}`;
    if (known.includes(key)) return [];
    return known.some((k) => k.startsWith(`${key}.`)) ? unknownKeys(value, `${key}.`) : [key];
  });
}

/** Throws on the first setting in a parsed file that has a wrong value. Missing settings are fine. */
export function assertValidSettings(root: unknown, scope: SettingScope, fileName: string): void {
  for (const setting of SETTINGS) {
    if (setting.scope !== scope) continue;
    const value = readPath(root, setting.key);
    if (value === undefined || value === null) continue;
    const problem = settingProblem(setting, value);
    if (problem) throw new Error(`Invalid ${setting.key} in ${fileName}: ${problem}`);
  }
}
