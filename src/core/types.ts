export type Tier1HarnessId =
  | 'claude-code'
  | 'antigravity'
  | 'codex'
  | 'opencode'
  | 'cursor'
  | 'copilot';

export type HarnessId = Tier1HarnessId | (string & {});

export type CompileScope = 'project' | 'global';
export type VaultTier = 'core' | 'projects' | 'shared' | 'skills';
export type SyncProviderId = 'gdrive' | 'git';
export type DriveSpaceMode = 'drive' | 'appDataFolder';
export type Visibility = 'private' | 'shared' | 'global';
export type RuleTrigger = 'glob' | 'model_decision' | 'always_on' | 'manual';
export type RulePriority = 0 | 1 | 2 | 3;
export type AgentModelTier = 'inherit' | 'fast' | 'reasoning' | (string & {});
export type AgentMemoryScope = 'none' | 'user' | 'project' | 'local';
export type MergeStrategy = 'overwrite' | 'json-merge' | 'toml-merge';

export interface TokenEstimatorConfig {
  bytesDivisor: number;
  charsDivisor: number;
  safetyMargin: number;
}

export interface BudgetLimitsConfig {
  agentsMdWarnLines?: number;
  agentsMdWarnBytes?: number;
  agentsMdMaxLines?: number;
  agentsMdMaxBytes?: number;
  codexMaxChainBytes?: number;
  codexSafeChainBytes?: number;
  codexMaxSkillCatalogChars?: number;
  antigravityMaxFileBytes?: number;
  antigravityMaxTokens?: number;
  claudeMaxMemoryLines?: number;
  claudeMaxMemoryBytes?: number;
  claudeMaxAgentTokens?: number;
  claudeMaxRuleGlobs?: number;
  cursorMaxRuleLines?: number;
  maxSkillDescriptionChars?: number;
  maxSkillBodyLines?: number;
  maxSkillBodyTokens?: number;
}

export interface LintLimitsConfig {
  topicMaxBytes?: number;
  topicMaxLiveEntries?: number;
  workingStaleDays?: number;
  coreInvariantsMaxLines?: number;
}

export interface VaultStorageConfig {
  providers: {
    gdrive: { enabled: boolean; space: DriveSpaceMode; rootFolderId?: string };
    git: { enabled: boolean; remote: string; branch: string };
  };
  /** Owner of each folder while two or more providers are on. */
  folders: Record<VaultTier, SyncProviderId>;
}

export interface KorsaVaultConfig {
  version: 1;
  vault: {
    id: string;
    name: string;
  };
  defaultProject: string;
  targets: HarnessId[];
  globalReserveTokens: number;
  agentsMd?: {
    includeWorking?: boolean;
  };
  storage: VaultStorageConfig;
  tokenEstimator: TokenEstimatorConfig;
  budgets?: BudgetLimitsConfig;
  lint?: LintLimitsConfig;
}

export interface MachineConfig {
  version: 1;
  deviceId?: string;
  author?: string;
  defaultVaultDir?: string;
}

export interface ProvenanceMeta {
  createdAt?: string;
  createdBy?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface CanonicalRule {
  id: string;
  description: string;
  trigger: RuleTrigger;
  globs: string[];
  priority: RulePriority;
  harnesses?: HarnessId[];
  subdir?: string;
  excludeAgent?: string;
  visibility: Visibility;
  project?: string;
  provenance: ProvenanceMeta;
  body: string;
  sourcePath: string;
}

export interface SkillAssetFile {
  relPath: string;
  content: Buffer;
  isBinary: boolean;
}

export interface CanonicalSkill {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
  whenToUse?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  context?: 'fork';
  agent?: string;
  model?: string;
  effort?: string;
  argumentHint?: string;
  paths?: string[];
  harnesses?: HarnessId[];
  codexPolicy?: Record<string, unknown>;
  body: string;
  rawContent: string;
  extraFiles: SkillAssetFile[];
  sourcePath: string;
}

export interface CanonicalAgent {
  name: string;
  description: string;
  tools: string[];
  model: AgentModelTier;
  memoryScope: AgentMemoryScope;
  omitBaseContext: boolean;
  visibility?: Visibility;
  disallowedTools?: string[];
  effort?: string;
  permissionMode?: string;
  maxTurns?: number;
  isolation?: string;
  skills?: string[];
  background?: boolean;
  harnesses?: HarnessId[];
  body: string;
  sourcePath: string;
}

export interface McpServerSpec {
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  eager?: boolean;
  harnesses?: HarnessId[];
  alwaysLoadTools?: string[];
  visibility?: Visibility;
}

export interface CanonicalHooks {
  claudeCode?: Record<string, unknown>;
  antigravity?: Record<string, unknown>;
  cursor?: Record<string, unknown>;
  codex?: Record<string, unknown>;
}

export interface CanonicalIR {
  vaultDir: string;
  workspaceDir: string;
  project: string;
  config: KorsaVaultConfig;
  globalProfile: string;
  globalInvariants: string;
  projectInvariants: string;
  rules: CanonicalRule[];
  skills: CanonicalSkill[];
  agents: CanonicalAgent[];
  mcpServers: Record<string, McpServerSpec>;
  hooks: CanonicalHooks;
  sharedHooks?: CanonicalHooks;
}

export type PlannedWriteKind =
  | 'always_on'
  | 'rule'
  | 'memory'
  | 'skill'
  | 'agent'
  | 'mcp'
  | 'hooks'
  | 'config'
  | 'catalog'
  | 'other';

/** A value Korsa merges into a user-owned file: the key at `at`, or one item of the list there. */
export interface OwnedValue {
  at: string[];
  value: unknown;
  item?: true;
}

/** Lock record of an owned value, so a later sync can remove exactly what Korsa added. */
export interface ManagedEntry {
  at: string[];
  sha256: string;
  item?: true;
}

export interface PlannedWrite {
  path: string;
  scope: CompileScope;
  harness: HarnessId | 'universal' | 'shared';
  kind: PlannedWriteKind;
  content: string | Buffer;
  mergeStrategy?: MergeStrategy;
  owned?: OwnedValue[];
  managed?: ManagedEntry[];
  priority?: RulePriority;
  ruleId?: string;
  description?: string;
  subdir?: string;
  metadata?: {
    name?: string;
    description?: string;
    whenToUse?: string;
    disableModelInvocation?: boolean;
    demotable?: boolean;
    catalogEntryChars?: number;
    agentDescriptionTokens?: number;
    globsCount?: number;
    expandedGlobsCount?: number;
    isAgentsMd?: boolean;
    isMemorySnapshot?: boolean;
    isUnconditionalClaudeRule?: boolean;
  };
}

export type DiagnosticSeverity = 'info' | 'warn' | 'error';

export interface Diagnostic {
  severity: DiagnosticSeverity;
  code: string;
  harness?: HarnessId | 'core' | 'universal';
  message: string;
  path?: string;
}

export interface AdapterCapabilities {
  tier: 0 | 1 | 2;
  supportsProject: boolean;
  supportsGlobal: boolean;
  supportsPathRules: boolean;
  supportsSkills: boolean;
  supportsAgents: boolean;
  supportsHooks: boolean;
  supportsMcp: boolean;
  nativeAgentsMd: boolean;
  nativeAgentsSkillsDir: boolean;
}

export interface AdapterContext {
  vaultDir: string;
  workspaceDir: string;
  project: string;
  scope: CompileScope;
  targets: HarnessId[];
  strict: boolean;
  homeDir: string;
  config: KorsaVaultConfig;
  estimateTokens: (text: string) => number;
  renderWorkingSummary: () => string;
  renderCatalogPointer: () => string;
}

export interface AdapterOutput {
  writes: PlannedWrite[];
  diagnostics: Diagnostic[];
}

export interface HarnessAdapter {
  id: HarnessId | 'universal';
  capabilities: AdapterCapabilities;
  plan(ir: CanonicalIR, ctx: AdapterContext): AdapterOutput | Promise<AdapterOutput>;
}

export interface BudgetItemReport {
  path: string;
  bytes: number;
  lines: number;
  tokens: number;
  chars: number;
}

export interface BudgetReport {
  ok: boolean;
  metrics: Record<string, number>;
  limits: Record<string, number>;
  demoted: string[];
  diagnostics: Diagnostic[];
  items: BudgetItemReport[];
}

export interface LockEntry {
  sha256: string;
  harness: HarnessId | 'universal' | 'shared';
  merged?: true;
  managed?: ManagedEntry[];
}

export interface KorsaLockFile {
  version: 1;
  /** Project the files were built from. Missing in a file from before 1.0.0-beta.5. */
  project?: string;
  entries: Record<string, LockEntry>;
}

export interface WriteResult {
  written: string[];
  skipped: string[];
  pruned: string[];
  backups: string[];
  lockPath: string;
}

export interface DriftReport {
  ok: boolean;
  modified: string[];
  missing: string[];
}
