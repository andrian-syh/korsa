import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { normalizeLf } from './frontmatter.js';
import { atomicWriteFileSync } from './fs-atomic.js';
import { resolvePlaneAPaths, resolvePlaneBPaths, validateKebabSlug } from './paths.js';
import { assertNoSecrets } from './secrets.js';
import type {
  DriveSpaceMode,
  HarnessId,
  KorsaVaultConfig,
  MachineConfig,
  SyncBackendMode,
} from './types.js';

const VALID_SYNC_MODES = new Set<SyncBackendMode>(['local', 'gdrive', 'git', 'hybrid']);
const VALID_DRIVE_SPACES = new Set<DriveSpaceMode>(['drive', 'appDataFolder']);
const VALID_TIERS = new Set(['core', 'projects', 'shared', 'skills']);

export function generateVaultId(): string {
  return `vlt_${crypto.randomBytes(8).toString('hex')}`;
}

export function defaultVaultConfig(options?: {
  vaultName?: string;
  defaultProject?: string;
  sync?: SyncBackendMode;
  targets?: HarnessId[];
}): KorsaVaultConfig {
  const project = validateKebabSlug(options?.defaultProject ?? 'default', 'defaultProject');
  return {
    version: 1,
    vault: {
      id: generateVaultId(),
      name: options?.vaultName?.trim() || 'korsa-vault',
    },
    defaultProject: project,
    targets: options?.targets ?? ['claude-code', 'antigravity', 'codex', 'opencode', 'cursor', 'copilot'],
    globalReserveTokens: 4000,
    storage: {
      sync: options?.sync ?? 'gdrive',
      include: ['core', 'projects', 'shared', 'skills'],
      gdrive: {
        space: 'drive',
        autoSyncSeconds: 300,
      },
      git: {
        enabled: false,
      },
    },
    tokenEstimator: {
      bytesDivisor: 3.5,
      charsDivisor: 3.0,
      safetyMargin: 0.9,
    },
  };
}

export function loadVaultConfig(vaultDir: string): KorsaVaultConfig {
  const { vaultConfigFile } = resolvePlaneAPaths(vaultDir);
  if (!fs.existsSync(vaultConfigFile)) {
    throw new Error(`No korsa.yaml at "${path.resolve(vaultDir)}". Pass --vault <dir> or run "korsa init" first.`);
  }

  const raw = normalizeLf(fs.readFileSync(vaultConfigFile, 'utf8'));
  assertNoSecrets(raw, 'korsa.yaml');
  let parsed: Partial<KorsaVaultConfig> | null;
  try {
    parsed = YAML.parse(raw) as Partial<KorsaVaultConfig> | null;
  } catch (err) {
    throw new Error(`Invalid korsa.yaml: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid korsa.yaml: root must be a YAML object');
  }

  const defaults = defaultVaultConfig();
  const defaultProject = validateKebabSlug(
    typeof parsed.defaultProject === 'string' && parsed.defaultProject.trim()
      ? parsed.defaultProject.trim()
      : defaults.defaultProject,
    'korsa.yaml defaultProject',
  );

  const syncMode = parsed.storage?.sync ?? defaults.storage.sync;
  if (!VALID_SYNC_MODES.has(syncMode)) {
    throw new Error(`Invalid storage.sync "${String(syncMode)}" in korsa.yaml: expected local | gdrive | git | hybrid`);
  }

  const driveSpace = parsed.storage?.gdrive?.space ?? 'drive';
  if (!VALID_DRIVE_SPACES.has(driveSpace)) {
    throw new Error(`Invalid storage.gdrive.space "${String(driveSpace)}" in korsa.yaml: expected drive | appDataFolder`);
  }

  if (
    parsed.storage?.gdrive?.rootFolderId !== undefined &&
    !/^[A-Za-z0-9_-]+$/.test(String(parsed.storage.gdrive.rootFolderId))
  ) {
    throw new Error('Invalid storage.gdrive.rootFolderId in korsa.yaml');
  }

  if (parsed.vault?.id !== undefined) {
    const rawId = typeof parsed.vault.id === 'string' ? parsed.vault.id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(rawId)) {
      throw new Error('Invalid vault.id in korsa.yaml: must match [A-Za-z0-9_-]{1,64}');
    }
  }

  if (parsed.globalReserveTokens !== undefined) {
    if (typeof parsed.globalReserveTokens !== 'number' || !Number.isFinite(parsed.globalReserveTokens) || parsed.globalReserveTokens < 0) {
      throw new Error('Invalid globalReserveTokens in korsa.yaml: must be a finite number >= 0');
    }
  }

  if (parsed.tokenEstimator !== undefined) {
    if (!parsed.tokenEstimator || typeof parsed.tokenEstimator !== 'object' || Array.isArray(parsed.tokenEstimator)) {
      throw new Error('Invalid tokenEstimator in korsa.yaml: must be an object');
    }
    const { bytesDivisor, charsDivisor, safetyMargin } = parsed.tokenEstimator;
    if (bytesDivisor !== undefined && (typeof bytesDivisor !== 'number' || !Number.isFinite(bytesDivisor) || bytesDivisor <= 0)) {
      throw new Error('Invalid tokenEstimator.bytesDivisor in korsa.yaml: must be a finite number > 0');
    }
    if (charsDivisor !== undefined && (typeof charsDivisor !== 'number' || !Number.isFinite(charsDivisor) || charsDivisor <= 0)) {
      throw new Error('Invalid tokenEstimator.charsDivisor in korsa.yaml: must be a finite number > 0');
    }
    if (safetyMargin !== undefined && (typeof safetyMargin !== 'number' || !Number.isFinite(safetyMargin) || safetyMargin <= 0 || safetyMargin > 1)) {
      throw new Error('Invalid tokenEstimator.safetyMargin in korsa.yaml: must be a finite number in (0, 1]');
    }
  }

  const include = Array.isArray(parsed.storage?.include)
    ? parsed.storage.include.filter((t): t is 'core' | 'projects' | 'shared' | 'skills' => VALID_TIERS.has(String(t)))
    : defaults.storage.include;

  const targets = Array.isArray(parsed.targets) && parsed.targets.length > 0
    ? parsed.targets.map((t) => String(t).trim()).filter(Boolean)
    : defaults.targets;

  return {
    ...defaults,
    ...parsed,
    version: 1,
    vault: {
      // Never invent an id here: a new one per load would orphan every Drive and Plane B record.
      id: parsed.vault?.id?.trim() ?? '',
      name: typeof parsed.vault?.name === 'string' && parsed.vault.name.trim() ? parsed.vault.name.trim() : defaults.vault.name,
    },
    defaultProject,
    targets,
    storage: {
      sync: syncMode,
      include: include.length > 0 ? include : defaults.storage.include,
      gdrive: {
        ...defaults.storage.gdrive,
        ...(parsed.storage?.gdrive ?? {}),
        space: driveSpace,
      },
      git: {
        enabled: parsed.storage?.git?.enabled ?? (syncMode === 'git' || syncMode === 'hybrid'),
        ...(parsed.storage?.git?.manageTiers ? { manageTiers: parsed.storage.git.manageTiers } : {}),
      },
    },
    tokenEstimator: {
      ...defaults.tokenEstimator,
      ...(parsed.tokenEstimator ?? {}),
    },
  };
}

export function saveVaultConfig(vaultDir: string, config: KorsaVaultConfig): void {
  const { vaultConfigFile } = resolvePlaneAPaths(vaultDir);
  const rendered = `${YAML.stringify(config, { lineWidth: 0 }).trimEnd()}\n`;
  assertNoSecrets(rendered, 'korsa.yaml');
  atomicWriteFileSync(vaultConfigFile, rendered);
}

export function loadMachineConfig(homeDir?: string): MachineConfig {
  const { configFile } = resolvePlaneBPaths({ homeDir });
  if (!fs.existsSync(configFile)) {
    return { version: 1 };
  }
  try {
    const raw = normalizeLf(fs.readFileSync(configFile, 'utf8'));
    const parsed = YAML.parse(raw) as Partial<MachineConfig> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { version: 1 };
    return {
      version: 1,
      ...(typeof parsed.deviceId === 'string' && parsed.deviceId.trim() ? { deviceId: parsed.deviceId.trim() } : {}),
      ...(typeof parsed.author === 'string' && parsed.author.trim() ? { author: parsed.author.trim() } : {}),
      ...(typeof parsed.defaultVaultDir === 'string' && parsed.defaultVaultDir.trim()
        ? { defaultVaultDir: parsed.defaultVaultDir.trim() }
        : {}),
    };
  } catch {
    return { version: 1 };
  }
}

export function saveMachineConfig(config: MachineConfig, homeDir?: string): void {
  const { configFile } = resolvePlaneBPaths({ homeDir });
  const rendered = `${YAML.stringify({ ...config, version: 1 }, { lineWidth: 0 }).trimEnd()}\n`;
  assertNoSecrets(rendered, 'config.yaml');
  atomicWriteFileSync(configFile, rendered);
}
