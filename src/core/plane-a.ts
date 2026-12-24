import fs from 'node:fs';
import path from 'node:path';
import { KEBAB_SLUG_RE, toPosixRelPath } from './paths.js';
import { compareAscii } from './sort.js';
import { VAULT_TIERS } from './sync-plan.js';

/** Files that the file managers of macOS and Windows leave behind. */
const IGNORED = new Set(['.git', '.gitkeep', '.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** Whether a file or folder is no content of the vault, such as a temporary file that a crash of korsa left behind. */
export const isIgnoredName = (name: string) => IGNORED.has(name) || /^\..+\.\d+\.\d+\.tmp$/.test(name);

const PLANE_A_TIERS: readonly string[] = VAULT_TIERS;

const TEXT_EXTENSIONS = new Set([
  '.md', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ts', '.js', '.mjs', '.cjs',
  '.sh', '.py', '.css', '.html', '.xml', '.svg', '.luau',
]);

/** Files that are LF-normalized before hashing, compiling, and uploading. */
export function isTextFile(relPath: string, content?: Buffer): boolean {
  return TEXT_EXTENSIONS.has(path.extname(relPath).toLowerCase()) && !content?.includes(0);
}

export function isPlaneARelPath(relPath: string): boolean {
  return relPath === 'korsa.yaml' || PLANE_A_TIERS.includes(relPath.split('/')[0]);
}

export function isDerivedCatalogRelPath(relPath: string): boolean {
  return /^projects\/[^/]+\/catalog\.yaml$/.test(relPath);
}

/** Facts, decisions, handoffs, and logs. */
export function isMemoryRelPath(relPath: string): boolean {
  return /^(?:projects\/[^/]+\/(?:topics|decisions|working|recall)|shared\/(?:topics|decisions))\//.test(relPath);
}

/** Files that can start a program on this device. */
export function runsCommands(relPath: string): boolean {
  return /^(?:shared|projects\/[^/]+)\/(?:hooks|mcp)\.(?:yaml|yml|json)$/.test(relPath);
}

/** The name the file system itself uses. Windows opens one file by a short name, a device path, a stream, or with dots at the end. */
function trueName(file: string): string {
  let existing = process.platform === 'win32' ? file.replace(/^\\\\[?.]\\/, '').replace(/(?<=[^\\/]{2}):.*$/, '').replace(/[. ]+(?=[\\/]|$)/g, '') : file;
  let rest = '';
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    rest = path.join(path.basename(existing), rest);
    existing = path.dirname(existing);
  }
  return fs.existsSync(existing) ? path.join(fs.realpathSync.native(existing), rest) : file;
}

/** Whether a harness tool call that names `filePath` would write inside Plane A of `vaultDir`. */
export function isPlaneATarget(filePath: string, vaultDir: string): boolean {
  const root = path.resolve(vaultDir);
  const target = path.resolve(root, filePath);
  return [path.relative(root, target), path.relative(trueName(root), trueName(target))].some((rel) => {
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const posix = toPosixRelPath(rel);
    return isPlaneARelPath(process.platform !== 'linux' ? posix.toLowerCase() : posix);
  });
}

/** Whether an existing file or folder is reached by another name than its own, such as `HOOKS~1.YAM` on Windows. */
export function isAlias(vaultDir: string, abs: string): boolean {
  if (process.platform !== 'win32') return false;
  const root = path.resolve(vaultDir);
  return path.relative(root, abs).toLowerCase() !== path.relative(trueName(root), trueName(abs)).toLowerCase();
}

/** The projects that have a folder in the vault. */
export function listProjects(vaultDir: string): string[] {
  const dir = path.join(vaultDir, 'projects');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && KEBAB_SLUG_RE.test(e.name)).map((e) => e.name).sort(compareAscii);
}

export function listPlaneAFiles(vaultDir: string): Array<{ relPath: string; bytes: number; updatedAt: string }> {
  const out: Array<{ relPath: string; bytes: number; updatedAt: string }> = [];
  const push = (abs: string) => {
    const stat = fs.statSync(abs);
    out.push({
      relPath: toPosixRelPath(path.relative(vaultDir, abs)),
      bytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
    });
  };
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || isIgnoredName(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) push(full);
    }
  };
  const configFile = path.join(vaultDir, 'korsa.yaml');
  if (fs.existsSync(configFile)) push(configFile);
  for (const tier of PLANE_A_TIERS) walk(path.join(vaultDir, tier));
  return out.sort((a, b) => compareAscii(a.relPath, b.relPath));
}
