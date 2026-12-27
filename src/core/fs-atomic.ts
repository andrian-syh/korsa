import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeLf } from './frontmatter.js';
import { assertNoSymlinkEscape, resolveInside, resolvePlaneBPaths, toPosixRelPath } from './paths.js';
import { compareAscii } from './sort.js';
import { losesTomlLayout } from './toml.js';
import type { CompileScope, DriftReport, KorsaLockFile, LockEntry, PlannedWrite, WriteResult } from './types.js';

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
let tempCounter = 0;

export function sha256(data: string | Buffer): string {
  const buf = typeof data === 'string' ? Buffer.from(normalizeLf(data), 'utf8') : data;
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function toWriteBuffer(content: string | Buffer): Buffer {
  return typeof content === 'string' ? Buffer.from(normalizeLf(content), 'utf8') : content;
}

function diskMatches(absPath: string, expectedSha: string): boolean {
  const bytes = fs.readFileSync(absPath);
  return sha256(bytes) === expectedSha || sha256(bytes.toString('utf8')) === expectedSha;
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Atomic same-directory temp + rename write with Windows EPERM/EBUSY exponential backoff,
 * SHA-256 skip-unchanged optimization, and strict zero-symlink refusal.
 * Replacing a file keeps its POSIX mode unless `mode` is given, so private configs stay private.
 */
export function atomicWriteFileSync(absPath: string, content: string | Buffer, mode?: number): 'written' | 'skipped' {
  const buf = toWriteBuffer(content);
  const nextHash = sha256(buf);

  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink at "${absPath}" (zero-symlink policy)`);
    }
    if (existingStat.isDirectory()) {
      throw new Error(`Refusing to overwrite directory at "${absPath}"`);
    }
    if (sha256(fs.readFileSync(absPath)) === nextHash) {
      return 'skipped';
    }
  }

  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = path.join(dir, `.${path.basename(absPath)}.${process.pid}.${++tempCounter}.tmp`);
  try {
    fs.writeFileSync(tmpPath, buf, { mode: mode ?? (existingStat ? existingStat.mode & 0o777 : 0o666) });
  } catch (err) {
    // A full disk leaves a part of the file behind.
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  let delayMs = 20;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, absPath);
      return 'written';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!RETRY_CODES.has(code) || attempt === 4) {
        if (fs.existsSync(tmpPath)) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // Best-effort temp cleanup.
          }
        }
        throw err;
      }
      sleepSync(delayMs);
      delayMs *= 2;
    }
  }
  return 'written';
}

export function getLockFilePath(workspaceDir: string, scope: CompileScope, homeDir = os.homedir()): string {
  if (scope === 'project') {
    return path.join(path.resolve(workspaceDir), 'korsa.lock.json');
  }
  const planeB = resolvePlaneBPaths({ homeDir });
  return path.join(planeB.stateDir, 'global.lock.json');
}

export function readLockFile(lockPath: string): KorsaLockFile {
  if (!fs.existsSync(lockPath)) {
    return { version: 1, entries: {} };
  }
  let parsed: Partial<KorsaLockFile>;
  try {
    parsed = JSON.parse(normalizeLf(fs.readFileSync(lockPath, 'utf8'))) as Partial<KorsaLockFile>;
  } catch (err) {
    throw new Error(`Cannot parse "${lockPath}" (${(err as Error).message}). Fix it or restore a valid copy.`);
  }
  return {
    version: 1,
    ...(typeof parsed.project === 'string' ? { project: parsed.project } : {}),
    entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
  };
}

export function lockKeyForWrite(write: PlannedWrite): string {
  if (write.scope === 'project') {
    return toPosixRelPath(write.path);
  }
  return path.resolve(write.path).split(path.sep).join('/');
}

/** The home folder, or the folder an agent was pointed at, that holds a global file. */
function globalRootOf(target: string, home: string): string | undefined {
  const envRoots = [process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.XDG_CONFIG_HOME]
    .filter((v): v is string => Boolean(v?.trim()))
    .map((r) => path.resolve(r));
  return [home, ...envRoots].find((root) => {
    const rel = path.relative(root, target);
    return !rel.startsWith('..') && !path.isAbsolute(rel) && (rel !== '' || root !== home);
  });
}

function assertGlobalTargetSafe(absTarget: string, homeDir = os.homedir(), label = 'Global target'): string {
  const resolvedTarget = path.resolve(absTarget);
  const resolvedHome = path.resolve(homeDir);
  const root = globalRootOf(resolvedTarget, resolvedHome);
  if (root === undefined) throw new Error(`${label} "${resolvedTarget}" resolves outside global configuration folders`);
  if (root !== resolvedHome && fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Symlink rejected at "${root}" (zero-symlink policy)`);
  }
  if (resolvedTarget !== root) assertNoSymlinkEscape(root, resolvedTarget, label);
  return resolvedTarget;
}

export function absTargetPath(workspaceDir: string, write: PlannedWrite, homeDir = os.homedir()): string {
  if (write.scope === 'project') {
    const abs = resolveInside(workspaceDir, write.path, 'Planned write');
    assertNoSymlinkEscape(workspaceDir, abs, 'Planned write');
    return abs;
  }
  return assertGlobalTargetSafe(path.resolve(write.path), homeDir, 'Planned write');
}

function absPathForLockKey(workspaceDir: string, key: string, scope: CompileScope, homeDir = os.homedir()): string {
  if (scope === 'project') {
    const abs = resolveInside(workspaceDir, key, 'Lock entry');
    assertNoSymlinkEscape(workspaceDir, abs, 'Lock entry');
    return abs;
  }
  return assertGlobalTargetSafe(path.resolve(key), homeDir, 'Lock entry');
}

function isMergedWrite(write: PlannedWrite): boolean {
  return write.mergeStrategy !== undefined && write.mergeStrategy !== 'overwrite';
}

/**
 * Whether a recorded global file lies outside the folders korsa may write now, because a variable such as
 * CODEX_HOME changed since. Nothing may touch it, and it must not block the sync of the current folders.
 */
export function isOutOfReach(key: string, scope: CompileScope, homeDir = os.homedir()): boolean {
  return scope === 'global' && globalRootOf(path.resolve(key), path.resolve(homeDir)) === undefined;
}

export async function applyPlannedWrites(
  workspaceDir: string,
  writes: readonly PlannedWrite[],
  options?: {
    scope?: CompileScope;
    homeDir?: string;
    outDir?: string;
    pruneOrphans?: boolean;
    force?: boolean;
    activeHarnesses?: readonly string[];
    /** Recorded, so that nothing later writes the files of another project over these by mistake. */
    project?: string;
  },
): Promise<WriteResult> {
  const scope: CompileScope = options?.scope ?? 'project';
  const pruneOrphans = options?.pruneOrphans ?? true;
  const force = options?.force ?? false;
  const activeSet = options?.activeHarnesses ? new Set(options.activeHarnesses) : null;
  const targetRoot = options?.outDir
    ? resolveInside(workspaceDir, options.outDir, 'Output directory')
    : path.resolve(workspaceDir);
  const lockPath = getLockFilePath(targetRoot, scope, options?.homeDir);

  const prevLock = readLockFile(lockPath);
  const nextEntries: Record<string, LockEntry> = {};
  const written: string[] = [];
  const skipped: string[] = [];
  const pruned: string[] = [];
  const backups: string[] = [];

  const scopedWrites = writes.filter((w) => w.scope === scope);
  const targets = scopedWrites.map((w) => ({
    write: w,
    key: lockKeyForWrite(w),
    abs: absTargetPath(targetRoot, w, options?.homeDir),
  }));
  const plannedKeys = new Set(targets.map((t) => t.key));

  // Verify every overwrite and prune before writing so a refusal leaves disk untouched.
  const unmanaged = force
    ? []
    : targets.filter(
        ({ write, key, abs }) =>
          !isMergedWrite(write) &&
          !prevLock.entries[key] &&
          fs.existsSync(abs) &&
          !diskMatches(abs, sha256(toWriteBuffer(write.content))),
      );
  if (unmanaged.length > 0) {
    throw new Error(
      `Refusing to overwrite file(s) Korsa did not generate: ${unmanaged.map((t) => t.key).join(', ')}. ` +
        'Move their content into the vault, then re-run with --force to replace them.',
    );
  }

  const toPrune: Array<{ key: string; abs: string }> = [];
  for (const [oldKey, oldEntry] of Object.entries(prevLock.entries)) {
    if (plannedKeys.has(oldKey)) continue;
    if (activeSet && !activeSet.has(oldEntry.harness)) {
      nextEntries[oldKey] = oldEntry;
      continue;
    }
    if (isOutOfReach(oldKey, scope, options?.homeDir)) {
      // Kept while the file exists, so that korsa still knows it as its own when the folder is set again.
      if (fs.existsSync(oldKey)) nextEntries[oldKey] = oldEntry;
      continue;
    }
    if (!pruneOrphans) nextEntries[oldKey] = oldEntry;
    if (!pruneOrphans || oldEntry.merged) continue;
    const absOld = absPathForLockKey(targetRoot, oldKey, scope, options?.homeDir);
    if (!fs.existsSync(absOld)) continue;
    if (!force && !diskMatches(absOld, oldEntry.sha256)) {
      throw new Error(`Refusing to prune hand-modified orphan "${oldKey}" without --force`);
    }
    toPrune.push({ key: oldKey, abs: absOld });
  }

  const saveLock = (entries: Record<string, LockEntry>) => {
    const sorted = Object.fromEntries(Object.keys(entries).sort(compareAscii).map((key) => [key, entries[key]]));
    atomicWriteFileSync(lockPath, `${JSON.stringify({ version: 1, ...(options?.project ? { project: options.project } : {}), entries: sorted }, null, 2)}\n`);
  };

  try {
    // Before the writes: where case does not matter, an old name can be the file that is about to be written.
    for (const { key, abs } of toPrune) {
      fs.unlinkSync(abs);
      pruned.push(key);
    }

    for (const { write, key, abs } of targets) {
      const buf = toWriteBuffer(write.content);
      if (write.mergeStrategy === 'toml-merge' && fs.existsSync(abs) && !diskMatches(abs, sha256(buf))) {
        const existing = fs.readFileSync(abs);
        // Skipping files Korsa rendered keeps an earlier backup that still has the user's comments.
        if (losesTomlLayout(existing.toString('utf8'))) {
          atomicWriteFileSync(`${abs}.bak`, existing, fs.statSync(abs).mode & 0o777);
          backups.push(`${key}.bak`);
        }
      }
      const status = atomicWriteFileSync(abs, buf);
      if (status === 'written') written.push(key);
      else skipped.push(key);
      nextEntries[key] = isMergedWrite(write)
        ? { sha256: sha256(buf), harness: write.harness, merged: true, managed: write.managed ?? [] }
        : { sha256: sha256(buf), harness: write.harness };
    }
  } catch (err) {
    // The next run must still know the files that this one wrote, or it would refuse to replace them.
    const kept = Object.fromEntries(Object.entries(prevLock.entries).filter(([key]) => !pruned.includes(key)));
    try {
      saveLock({ ...kept, ...nextEntries });
    } catch {
      // The first error says what went wrong.
    }
    throw err;
  }
  saveLock(nextEntries);

  return { written, skipped, pruned, backups, lockPath };
}

export function checkDrift(
  workspaceDir: string,
  writes: readonly PlannedWrite[],
  options?: { scope?: CompileScope; homeDir?: string; outDir?: string; activeHarnesses?: readonly string[] },
): DriftReport {
  const scope: CompileScope = options?.scope ?? 'project';
  const activeSet = options?.activeHarnesses ? new Set(options.activeHarnesses) : null;
  const targetRoot = options?.outDir
    ? resolveInside(workspaceDir, options.outDir, 'Output directory')
    : path.resolve(workspaceDir);
  const lockPath = getLockFilePath(targetRoot, scope, options?.homeDir);
  const lock = readLockFile(lockPath);
  const modified: string[] = [];
  const missing: string[] = [];
  const plannedKeys = new Set<string>();

  for (const w of writes.filter((item) => item.scope === scope)) {
    const key = lockKeyForWrite(w);
    plannedKeys.add(key);
    const abs = absTargetPath(targetRoot, w, options?.homeDir);
    if (!fs.existsSync(abs)) {
      missing.push(key);
      continue;
    }
    if (!diskMatches(abs, sha256(toWriteBuffer(w.content)))) {
      modified.push(key);
    }
  }

  for (const [oldKey, oldEntry] of Object.entries(lock.entries)) {
    if (!plannedKeys.has(oldKey) && !oldEntry.merged && (!activeSet || activeSet.has(oldEntry.harness)) && !isOutOfReach(oldKey, scope, options?.homeDir)) {
      const absOld = absPathForLockKey(targetRoot, oldKey, scope, options?.homeDir);
      if (fs.existsSync(absOld)) {
        modified.push(oldKey);
      }
    }
  }

  return {
    ok: modified.length === 0 && missing.length === 0,
    modified: modified.sort(compareAscii),
    missing: missing.sort(compareAscii),
  };
}

const GITIGNORE_START_RE = /^# korsa:start\b[^\n]*$/gm;
const GITIGNORE_END_RE = /^# korsa:end[ \t]*$/gm;

/** Updates the `# korsa:start` .. `# korsa:end` block in `<workspaceDir>/.gitignore` with non-merged generated files. */
export function updateManagedGitignore(
  workspaceDir: string,
  lockPath: string,
): { path: string; status: 'written' | 'skipped'; count: number } {
  const gitignoreAbs = resolveInside(workspaceDir, '.gitignore', '.gitignore');
  assertNoSymlinkEscape(workspaceDir, gitignoreAbs, '.gitignore');

  const lock = readLockFile(lockPath);
  const paths = [
    '/korsa.lock.json',
    ...Object.entries(lock.entries)
      .filter(([, entry]) => !entry.merged)
      // A folder such as `[slug]` is a pattern to Git unless its brackets are escaped.
      .map(([key]) => `/${toPosixRelPath(key).replace(/[[\]*?]/g, '\\$&')}`),
  ];
  const uniquePaths = [...new Set(paths)].sort(compareAscii);
  const block = [
    '# korsa:start - generated files (do not edit between markers)',
    ...uniquePaths,
    '# korsa:end',
  ].join('\n');

  const stat = fs.lstatSync(gitignoreAbs, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink at "${gitignoreAbs}" (zero-symlink policy)`);
  }
  const existing = stat ? normalizeLf(fs.readFileSync(gitignoreAbs, 'utf8')) : '';
  const starts = [...existing.matchAll(GITIGNORE_START_RE)];
  const ends = [...existing.matchAll(GITIGNORE_END_RE)];
  if (starts.length > 1 || ends.length > 1 || starts.length !== ends.length) {
    throw new Error('Cannot update .gitignore: malformed # korsa:start / # korsa:end markers');
  }

  let next: string;
  if (starts.length === 1) {
    const startIdx = starts[0].index;
    const endMatch = ends[0];
    if (endMatch.index < startIdx) {
      throw new Error('Cannot update .gitignore: malformed # korsa:start / # korsa:end markers');
    }
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endMatch.index + endMatch[0].length);
    next = `${before}${block}${after}`;
    if (!next.endsWith('\n')) next += '\n';
  } else if (!existing.trim()) {
    next = `${block}\n`;
  } else {
    const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    next = `${existing}${sep}${block}\n`;
  }

  const status = atomicWriteFileSync(gitignoreAbs, next);
  return { path: gitignoreAbs, status, count: uniquePaths.length };
}
