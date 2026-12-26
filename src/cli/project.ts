import fs from 'node:fs';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import { defaultDeviceSlug, resolvePlaneAPaths, validateKebabSlug } from '../core/paths.js';
import { listProjects } from '../core/plane-a.js';
import { stringFlag } from './args.js';

/** Throws when the vault has no such project, because a typo would start a new one and hide what is saved there. */
export function assertProjects(vaultDir: string, names: readonly string[]): void {
  for (const name of names) validateKebabSlug(name, 'project');
  // Without a vault, the command itself says what is missing.
  if (names.length === 0 || !fs.existsSync(resolvePlaneAPaths(vaultDir).vaultConfigFile)) return;
  const known = listProjects(vaultDir);
  let missing = names.filter((name) => !known.includes(name));
  if (missing.length === 0) return;
  // The default project may have no files yet.
  const { defaultProject } = loadVaultConfig(vaultDir);
  missing = missing.filter((name) => name !== defaultProject);
  if (missing.length === 0) return;
  throw new Error(`The vault has no project ${missing.join(', ')}. It has: ${known.join(', ') || 'none'}. Create one with: korsa init "${vaultDir}" --project ${missing[0]}`);
}

/** The name under which a command changes files, as the list of changes shows it. */
export const commandAuthor = (flags: Record<string, string | boolean>, homeDir: string): string =>
  `cli:${defaultDeviceSlug(stringFlag(flags, 'device-id'), loadMachineConfig(homeDir).deviceId)}`;

/** The project named by --project, or undefined when the flag is not there. */
export function projectFlag(flags: Record<string, string | boolean>, vaultDir: string): string | undefined {
  const name = stringFlag(flags, 'project');
  if (name !== undefined) assertProjects(vaultDir, [name]);
  return name;
}
