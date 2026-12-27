import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { normalizeLf } from './frontmatter.js';
import { atomicWriteFileSync } from './fs-atomic.js';
import { resolvePlaneAPaths, resolvePlaneBPaths, validateKebabSlug } from './paths.js';
import { assertNoSecrets } from './secrets.js';
import { assertValidSettings, HARNESS_IDS, readPath } from './settings.js';
import type {
  HarnessId,
  KorsaVaultConfig,
  MachineConfig,
  SyncProviderId,
} from './types.js';

/** Keys of an earlier format and what replaced them, so an old file fails with a way forward. */
const REPLACED_KEYS: Record<string, string> = {
  'storage.sync': 'storage.providers.gdrive.enabled and storage.providers.git.enabled',
  'storage.include': 'storage.folders',
  'storage.gdrive': 'storage.providers.gdrive',
  'storage.git': 'storage.providers.git',
};

export function generateVaultId(): string {
  return `vlt_${crypto.randomBytes(8).toString('hex')}`;
}

export function defaultVaultConfig(options?: {
  vaultName?: string;
  defaultProject?: string;
  sync?: readonly SyncProviderId[];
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
    targets: options?.targets ?? [...HARNESS_IDS],
    globalReserveTokens: 4000,
    agentsMd: { includeWorking: false },
    storage: {
      providers: {
        gdrive: { enabled: options?.sync?.includes('gdrive') ?? false, space: 'drive' },
        git: { enabled: options?.sync?.includes('git') ?? false, remote: 'origin', branch: 'main' },
      },
      folders: { core: 'gdrive', projects: 'gdrive', shared: 'git', skills: 'git' },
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
  try {
    return parseVaultConfig(raw);
  } catch (err) {
    // A saved default vault can be another one than the person has in mind.
    throw new Error(`${(err as Error).message.trimEnd()}\nFix it in "${vaultConfigFile}"`);
  }
}

/** Validates the text of a korsa.yaml and fills in the defaults. */
export function parseVaultConfig(raw: string): KorsaVaultConfig {
  let parsed: Partial<KorsaVaultConfig> | null;
  try {
    parsed = YAML.parse(raw) as Partial<KorsaVaultConfig> | null;
  } catch (err) {
    throw new Error(`Invalid korsa.yaml: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid korsa.yaml: root must be a YAML object');
  }

  for (const [key, replacement] of Object.entries(REPLACED_KEYS)) {
    if (readPath(parsed, key) !== undefined) {
      throw new Error(`korsa.yaml uses "${key}", which was replaced by ${replacement}`);
    }
  }
  assertValidSettings(parsed, 'vault', 'korsa.yaml');

  const defaults = defaultVaultConfig();
  const defaultProject = validateKebabSlug(
    typeof parsed.defaultProject === 'string' && parsed.defaultProject.trim()
      ? parsed.defaultProject.trim()
      : defaults.defaultProject,
    'korsa.yaml defaultProject',
  );


  const rootFolderId = parsed.storage?.providers?.gdrive?.rootFolderId;
  if (rootFolderId !== undefined && !/^[A-Za-z0-9_-]+$/.test(String(rootFolderId))) {
    throw new Error('Invalid storage.providers.gdrive.rootFolderId in korsa.yaml');
  }

  if (parsed.vault?.id !== undefined) {
    const rawId = typeof parsed.vault.id === 'string' ? parsed.vault.id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(rawId)) {
      throw new Error('Invalid vault.id in korsa.yaml: must match [A-Za-z0-9_-]{1,64}');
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
    targets: parsed.targets ?? defaults.targets,
    globalReserveTokens: parsed.globalReserveTokens ?? defaults.globalReserveTokens,
    agentsMd: {
      includeWorking: parsed.agentsMd?.includeWorking ?? defaults.agentsMd!.includeWorking,
    },
    storage: {
      providers: {
        gdrive: { ...defaults.storage.providers.gdrive, ...parsed.storage?.providers?.gdrive },
        git: { ...defaults.storage.providers.git, ...parsed.storage?.providers?.git },
      },
      folders: { ...defaults.storage.folders, ...parsed.storage?.folders },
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

