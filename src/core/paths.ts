import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SLUG_LENGTH = 64;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export interface PlaneBPaths {
  configDir: string;
  cacheDir: string;
  stateDir: string;
  configFile: string;
  authFile: string;
  uiKeyFile: string;
  indexCacheDir: string;
  conflictsDir: string;
  historyDir: string;
  logsDir: string;
}

export interface PlaneAPaths {
  vaultDir: string;
  vaultConfigFile: string;
  coreDir: string;
  projectsDir: string;
  sharedDir: string;
  skillsDir: string;
}

export function toPosixRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Validates strictly ASCII lowercase kebab-case slugs (<= 64 chars, Windows-safe, zero NFD/NFC issues).
 * Enforces Plane A portable filename invariants across Google Drive, Windows NTFS, macOS APFS, and Linux.
 */
export function validateKebabSlug(slug: string, label = 'slug'): string {
  if (!slug || slug.length > MAX_SLUG_LENGTH || !KEBAB_SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid ${label} "${slug}": must be ASCII lowercase kebab-case [a-z0-9-] (1..${MAX_SLUG_LENGTH} chars, no leading/trailing/double hyphens)`,
    );
  }
  validatePortableSegment(slug, label);
  return slug;
}

export function validatePortableSegment(segment: string, contextPath = segment): void {
  if (!segment || segment === '.' || segment === '..') {
    throw new Error(`Invalid path segment "${segment}" in "${contextPath}"`);
  }
  if (segment !== segment.normalize('NFC')) {
    throw new Error(`Non-NFC Unicode path segment "${segment}" rejected for cross-OS sync safety in "${contextPath}"`);
  }
  if (segment.includes(':') || /[\x00-\x1f<>"|?*]/.test(segment)) {
    throw new Error(`Forbidden character in portable path "${contextPath}"`);
  }
  if (/[. ]$/.test(segment)) {
    throw new Error(`Trailing dot or space is forbidden on Windows in "${contextPath}"`);
  }
  const stem = segment.split('.')[0] ?? segment;
  if (WINDOWS_RESERVED_RE.test(stem)) {
    throw new Error(`Windows reserved device name "${segment}" is forbidden in "${contextPath}"`);
  }
}

export function validatePortableRelPath(relPath: string): string {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`Path must be relative to root: "${relPath}"`);
  }
  const posix = toPosixRelPath(relPath);
  if (!posix) throw new Error(`Empty relative path: "${relPath}"`);
  for (const seg of posix.split('/')) {
    validatePortableSegment(seg, relPath);
  }
  return posix;
}

export function detectCaseCollisions(relPaths: readonly string[]): void {
  const seen = new Map<string, string>();
  for (const raw of relPaths) {
    const posix = toPosixRelPath(raw);
    const key = posix.toLowerCase();
    const prev = seen.get(key);
    if (prev !== undefined && prev !== posix) {
      throw new Error(`Case-collision detected between "${prev}" and "${posix}"`);
    }
    seen.set(key, posix);
  }
}

/**
 * Resolves `relPath` strictly inside `rootDir` and rejects path escapes or empty targets.
 */
export function resolveInside(rootDir: string, relPath: string, label = 'Path'): string {
  const root = path.resolve(rootDir);
  const abs = path.resolve(root, relPath);
  const rel = path.relative(root, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label} "${relPath}" resolves outside "${root}"`);
  }
  return abs;
}

/**
 * Verifies no existing component along `baseDir -> absTarget` is a symbolic link and that the
 * resolved real path remains inside `baseDir` (R1 zero-symlink hard ban).
 */
export function assertNoSymlinkEscape(baseDir: string, absTarget: string, label = 'Path'): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(absTarget);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label} "${absTarget}" escapes "${resolvedBase}"`);
  }
  if (!fs.existsSync(resolvedBase)) return;
  const realBase = fs.realpathSync(resolvedBase);
  let cursor = resolvedBase;
  let existingAncestor = resolvedBase;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink rejected at "${cursor}" (zero-symlink policy)`);
    }
    existingAncestor = cursor;
  }
  const realAncestor = fs.realpathSync(existingAncestor);
  const realRel = path.relative(realBase, realAncestor);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`${label} "${absTarget}" escapes "${realBase}" through link`);
  }
}

/**
 * Resolves Plane B (machine-local ephemeral runtime, config, and rebuildable caches).
 * Honors XDG_* env overrides on all OSes, then falls back to OS-native directories.
 * Another home folder ignores the overrides of this process, or its state would mix with the real one.
 */
export function resolvePlaneBPaths(options?: {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): PlaneBPaths {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const home = path.resolve(options?.homeDir ?? os.homedir());
  const isRealHome = home === path.resolve(os.homedir());

  const xdg = isRealHome || options?.env ? env : {};
  const xdgConfig = xdg.XDG_CONFIG_HOME?.trim();
  const xdgCache = xdg.XDG_CACHE_HOME?.trim();
  const xdgState = xdg.XDG_STATE_HOME?.trim();

  let configDir: string;
  let cacheDir: string;
  let stateDir: string;

  if (xdgConfig) {
    configDir = path.join(path.resolve(xdgConfig), 'korsa');
  } else if (platform === 'win32') {
    const appData = isRealHome && env.APPDATA ? env.APPDATA : path.join(home, 'AppData', 'Roaming');
    configDir = path.join(appData, 'korsa');
  } else if (platform === 'darwin') {
    configDir = path.join(home, 'Library', 'Application Support', 'korsa');
  } else {
    configDir = path.join(home, '.config', 'korsa');
  }

  if (xdgCache) {
    cacheDir = path.join(path.resolve(xdgCache), 'korsa');
  } else if (platform === 'win32') {
    const localAppData = isRealHome && env.LOCALAPPDATA ? env.LOCALAPPDATA : path.join(home, 'AppData', 'Local');
    cacheDir = path.join(localAppData, 'korsa', 'cache');
  } else if (platform === 'darwin') {
    cacheDir = path.join(home, 'Library', 'Caches', 'korsa');
  } else {
    cacheDir = path.join(home, '.cache', 'korsa');
  }

  if (xdgState) {
    stateDir = path.join(path.resolve(xdgState), 'korsa');
  } else if (platform === 'win32') {
    const localAppData = isRealHome && env.LOCALAPPDATA ? env.LOCALAPPDATA : path.join(home, 'AppData', 'Local');
    stateDir = path.join(localAppData, 'korsa', 'state');
  } else if (platform === 'darwin') {
    stateDir = path.join(home, 'Library', 'Logs', 'korsa');
  } else {
    stateDir = path.join(home, '.local', 'state', 'korsa');
  }

  return {
    configDir,
    cacheDir,
    stateDir,
    configFile: path.join(configDir, 'config.yaml'),
    authFile: path.join(configDir, 'gdrive-auth.json'),
    uiKeyFile: path.join(configDir, 'ui-key'),
    indexCacheDir: path.join(cacheDir, 'indexes'),
    conflictsDir: path.join(stateDir, 'conflicts'),
    historyDir: path.join(stateDir, 'history'),
    logsDir: path.join(stateDir, 'logs'),
  };
}

export function resolvePlaneAPaths(vaultDir: string): PlaneAPaths {
  const root = path.resolve(vaultDir);
  return {
    vaultDir: root,
    vaultConfigFile: path.join(root, 'korsa.yaml'),
    coreDir: path.join(root, 'core'),
    projectsDir: path.join(root, 'projects'),
    sharedDir: path.join(root, 'shared'),
    skillsDir: path.join(root, 'skills'),
  };
}

export function defaultDeviceSlug(explicit?: string, machineDeviceId?: string): string {
  const raw = explicit?.trim() || process.env.KORSA_DEVICE?.trim() || machineDeviceId?.trim() || os.hostname();
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, 48)
    .replace(/-$/, '');
  return clean || 'local';
}
