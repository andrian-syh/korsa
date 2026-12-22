import fs from 'node:fs';
import path from 'node:path';
import { loadVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { mergeTopicMarkdown, refreshProjectCatalog } from '../core/memory.js';
import {
  assertNoSymlinkEscape,
  detectCaseCollisions,
  resolveInside,
  resolvePlaneBPaths,
  toPosixRelPath,
  validatePortableRelPath,
} from '../core/paths.js';
import { isDerivedCatalogRelPath, isTextFile } from '../core/plane-a.js';
import { assertNoSecrets, assertNoSecretsInBytes } from '../core/secrets.js';
import { compareAscii } from '../core/sort.js';
import {
  ExpiredPageTokenError,
  GoogleDriveClient,
  runWithConcurrency,
  type DriveFileMeta,
} from './gdrive-api.js';
import { planHybridOwnership } from './git-layer.js';

export const DEFAULT_SYNC_CONCURRENCY = 4;

export interface SyncStateEntry {
  fileId: string;
  sha256: string;
  mtimeMs: number;
  size: number;
  remoteModifiedTime?: string;
  headRevisionId?: string;
}

export interface DriveSyncState {
  version: 1;
  vaultId: string;
  rootFolderId?: string;
  startPageToken?: string;
  lastSyncedAt?: string;
  files: Record<string, SyncStateEntry>;
}

export interface ConflictRecord {
  id: string;
  vaultId: string;
  relPath: string;
  detectedAt: string;
  reason: string;
  localSha256: string;
  remoteSha256: string;
  remoteFileId: string;
  remoteCopyPath: string;
  baseCopyPath?: string;
}

export interface DriveSyncSummary {
  vaultId: string;
  dryRun: boolean;
  fullRebootstrap: boolean;
  uploaded: string[];
  downloaded: string[];
  autoMerged: string[];
  trashedRemote: string[];
  trashedLocal: string[];
  conflicts: ConflictRecord[];
  unchangedCount: number;
}

interface LocalFileInfo {
  relPath: string;
  absPath: string;
  mtimeMs: number;
  size: number;
  sha256: string;
}

function mimeTypeForPath(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.md') return 'text/markdown';
  if (ext === '.json' || ext === '.jsonl') return 'application/json';
  if (ext === '.yaml' || ext === '.yml') return 'application/yaml';
  if (ext === '.txt') return 'text/plain';
  return 'application/octet-stream';
}

function isTopicRelPath(relPath: string): boolean {
  return /^(?:projects\/[^/]+\/topics|shared\/topics)\/[a-z0-9-]+\.md$/.test(relPath);
}

function isRecallJsonlRelPath(relPath: string): boolean {
  return /^projects\/[^/]+\/recall\/[a-z0-9-]+\.jsonl$/.test(relPath);
}

/** Lossless deduplicated line-union merge for append-only recall JSONL logs. */
export function mergeRecallJsonl(localRaw: string, remoteRaw: string): string {
  const seen = new Set<string>();
  const rows: Array<{ ts: string; id: string; line: string }> = [];
  for (const raw of [normalizeLf(localRaw), normalizeLf(remoteRaw)]) {
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { id?: string; timestamp?: string };
        const key = parsed.id ? `id:${parsed.id}` : `raw:${trimmed}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({ ts: String(parsed.timestamp ?? ''), id: String(parsed.id ?? ''), line: trimmed });
      } catch {
        if (!seen.has(`raw:${trimmed}`)) {
          seen.add(`raw:${trimmed}`);
          rows.push({ ts: '', id: '', line: trimmed });
        }
      }
    }
  }
  rows.sort((a, b) => compareAscii(a.ts, b.ts) || compareAscii(a.id, b.id));
  return rows.length > 0 ? `${rows.map((r) => r.line).join('\n')}\n` : '';
}

function stateFilePath(vaultId: string, homeDir?: string): string {
  const planeB = resolvePlaneBPaths({ homeDir });
  return path.join(planeB.indexCacheDir, `gdrive-state-${vaultId}.json`);
}

function baseSnapshotPath(vaultId: string, relPath: string, homeDir?: string): string {
  const planeB = resolvePlaneBPaths({ homeDir });
  return resolveInside(path.join(planeB.baseSnapshotsDir, vaultId), relPath, 'Base snapshot');
}

function conflictsIndexPath(vaultId: string, homeDir?: string): string {
  const planeB = resolvePlaneBPaths({ homeDir });
  return path.join(planeB.conflictsDir, vaultId, 'index.json');
}

function syncLockPath(vaultId: string, homeDir?: string): string {
  const planeB = resolvePlaneBPaths({ homeDir });
  return path.join(planeB.stateDir, `sync-${vaultId}.lock`);
}

export function loadDriveSyncState(vaultId: string, homeDir?: string): DriveSyncState {
  const p = stateFilePath(vaultId, homeDir);
  if (!fs.existsSync(p)) {
    return { version: 1, vaultId, files: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<DriveSyncState>;
    return {
      version: 1,
      vaultId,
      rootFolderId: typeof parsed.rootFolderId === 'string' ? parsed.rootFolderId : undefined,
      startPageToken: typeof parsed.startPageToken === 'string' ? parsed.startPageToken : undefined,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : undefined,
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
    };
  } catch {
    return { version: 1, vaultId, files: {} };
  }
}

export function saveDriveSyncState(state: DriveSyncState, homeDir?: string): void {
  atomicWriteFileSync(stateFilePath(state.vaultId, homeDir), `${JSON.stringify(state, null, 2)}\n`);
}

export function loadConflicts(vaultId: string, homeDir?: string): ConflictRecord[] {
  const p = conflictsIndexPath(vaultId, homeDir);
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as ConflictRecord[]) : [];
  } catch {
    return [];
  }
}

function saveConflicts(vaultId: string, conflicts: readonly ConflictRecord[], homeDir?: string): void {
  atomicWriteFileSync(conflictsIndexPath(vaultId, homeDir), `${JSON.stringify(conflicts, null, 2)}\n`);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function acquireSyncLock(vaultId: string, homeDir?: string): () => void {
  const lockPath = syncLockPath(vaultId, homeDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeSync(fd, payload);
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryCreate();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    let stale = false;
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number };
      if (!existing.pid || !isProcessAlive(existing.pid)) stale = true;
    } catch {
      stale = true;
    }
    if (!stale) {
      throw new Error(`Another Korsa sync process is already running for vault "${vaultId}" (${lockPath})`);
    }
    fs.unlinkSync(lockPath);
    tryCreate();
  }

  return () => {
    if (fs.existsSync(lockPath)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Best-effort unlock.
      }
    }
  };
}

/**
 * Scans ONLY configured Plane A tiers (core/, projects/, shared/, skills/, plus korsa.yaml)
 * using the local stat-cache (mtimeMs + size) to avoid re-hashing unchanged files.
 */
function scanLocalPlaneAFiles(
  vaultDir: string,
  includeTiers: readonly string[],
  prevState: DriveSyncState,
): Map<string, LocalFileInfo> {
  const resolvedVault = path.resolve(vaultDir);
  const found = new Map<string, LocalFileInfo>();
  const allRelPaths: string[] = [];

  const recordFile = (absPath: string, relPath: string) => {
    const validRel = validatePortableRelPath(relPath);
    assertNoSymlinkEscape(resolvedVault, absPath, validRel);
    allRelPaths.push(validRel);

    const stat = fs.statSync(absPath);
    const cached = prevState.files[validRel];
    const mtimeMs = Math.floor(stat.mtimeMs);

    if (cached && cached.mtimeMs === mtimeMs && cached.size === stat.size && Date.now() - stat.mtimeMs > 2000) {
      found.set(validRel, {
        relPath: validRel,
        absPath,
        mtimeMs,
        size: stat.size,
        sha256: cached.sha256,
      });
      return;
    }

    found.set(validRel, {
      relPath: validRel,
      absPath,
      mtimeMs,
      size: stat.size,
      sha256: sha256(normalizeContent(fs.readFileSync(absPath), validRel)),
    });
  };

  const configAbs = path.join(resolvedVault, 'korsa.yaml');
  if (fs.existsSync(configAbs)) {
    recordFile(configAbs, 'korsa.yaml');
  }

  const walk = (dirAbs: string) => {
    if (!fs.existsSync(dirAbs)) return;
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name))) {
      const full = path.join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlink rejected in Plane A vault: "${full}" (zero-symlink policy)`);
      }
      if (entry.name === '.git' || entry.name === '.DS_Store' || entry.name === 'Thumbs.db' || entry.name === '.gitkeep') {
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = toPosixRelPath(path.relative(resolvedVault, full));
        if (isDerivedCatalogRelPath(rel)) continue;
        recordFile(full, rel);
      }
    }
  };

  for (const tier of includeTiers) {
    if (!['core', 'projects', 'shared', 'skills'].includes(tier)) continue;
    walk(path.join(resolvedVault, tier));
  }

  detectCaseCollisions(allRelPaths);
  return found;
}

function normalizeContent(raw: Buffer, relPath: string): Buffer {
  return isTextFile(relPath, raw) ? Buffer.from(normalizeLf(raw.toString('utf8')), 'utf8') : raw;
}

/** Stats before reading, so an edit made after the read never hides behind the stat-cache. */
function readForUpload(absPath: string, relPath: string): { buf: Buffer; hash: string; stat: fs.Stats } {
  const stat = fs.statSync(absPath);
  const buf = normalizeContent(fs.readFileSync(absPath), relPath);
  assertNoSecretsInBytes(buf, relPath);
  return { buf, hash: sha256(buf), stat };
}

async function downloadScanned(client: GoogleDriveClient, fileId: string, relPath: string): Promise<Buffer> {
  const buf = normalizeContent(await client.downloadFile(fileId), relPath);
  assertNoSecretsInBytes(buf, `remote:${relPath}`);
  return buf;
}

function assertUnchangedSinceScan(absPath: string, relPath: string, scannedSha: string | undefined): void {
  const currentSha = fs.existsSync(absPath) ? sha256(normalizeContent(fs.readFileSync(absPath), relPath)) : undefined;
  if (currentSha !== scannedSha) {
    throw new Error(`"${relPath}" changed locally during sync; run sync again`);
  }
}

function toStateEntry(
  sha: string,
  stat: Pick<fs.Stats, 'mtimeMs' | 'size'>,
  remote: Pick<DriveFileMeta, 'id' | 'modifiedTime' | 'headRevisionId'>,
): SyncStateEntry {
  return {
    fileId: remote.id,
    sha256: sha,
    mtimeMs: Math.floor(stat.mtimeMs),
    size: stat.size,
    remoteModifiedTime: remote.modifiedTime,
    headRevisionId: remote.headRevisionId,
  };
}

function driveAppProperties(vaultId: string, relPath: string, sha: string, device?: string): Record<string, string> {
  return {
    korsaVault: vaultId,
    korsaPath: relPath,
    korsaSha256: sha,
    ...(device ? { korsaDevice: device } : {}),
  };
}

function softTrashLocalFile(vaultId: string, relPath: string, absPath: string, homeDir?: string): void {
  const planeB = resolvePlaneBPaths({ homeDir });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const trashDest = resolveInside(path.join(planeB.trashDir, vaultId, stamp), relPath, 'Trash path');
  fs.mkdirSync(path.dirname(trashDest), { recursive: true });
  fs.copyFileSync(absPath, trashDest);
  fs.unlinkSync(absPath);
}

function writeBaseSnapshot(vaultId: string, relPath: string, content: Buffer, homeDir?: string): void {
  atomicWriteFileSync(baseSnapshotPath(vaultId, relPath, homeDir), content);
}

function recordConflict(options: {
  existingId?: string;
  vaultId: string;
  relPath: string;
  reason: string;
  localSha256: string;
  remoteSha256: string;
  remoteFileId: string;
  remoteBuf: Buffer;
  homeDir?: string;
}): ConflictRecord {
  const planeB = resolvePlaneBPaths({ homeDir: options.homeDir });
  const id = options.existingId ?? `${Date.now().toString(36)}-${sha256(options.relPath).slice(0, 6)}`;
  const remoteCopyPath = resolveInside(
    path.join(planeB.conflictsDir, options.vaultId, id),
    options.relPath,
    'Conflict remote copy',
  );
  atomicWriteFileSync(remoteCopyPath, options.remoteBuf);

  const basePath = baseSnapshotPath(options.vaultId, options.relPath, options.homeDir);
  return {
    id,
    vaultId: options.vaultId,
    relPath: options.relPath,
    detectedAt: new Date().toISOString(),
    reason: options.reason,
    localSha256: options.localSha256,
    remoteSha256: options.remoteSha256,
    remoteFileId: options.remoteFileId,
    remoteCopyPath,
    ...(fs.existsSync(basePath) ? { baseCopyPath: basePath } : {}),
  };
}

function isIncludedInTiers(relPath: string, includeTiers: readonly string[]): boolean {
  if (isDerivedCatalogRelPath(relPath)) return false;
  if (relPath === 'korsa.yaml') return true;
  const top = relPath.split('/')[0];
  return includeTiers.includes(top);
}

/**
 * Bidirectional Google Drive Sync Engine v2 for Plane A.
 * Uses flat vaultId listing, delta startPageToken with auto-rebootstrap on expiry,
 * pre-generated IDs, 4x bounded concurrency, local stat-cache, CRDT topic/recall auto-merge,
 * secret-scan gating, and zero-data-loss conflict quarantine.
 */
export async function syncVaultWithGoogleDrive(options: {
  vaultDir: string;
  client: GoogleDriveClient;
  device: string;
  homeDir?: string;
  dryRun?: boolean;
  concurrency?: number;
}): Promise<DriveSyncSummary> {
  const resolvedVault = path.resolve(options.vaultDir);
  const config = loadVaultConfig(resolvedVault);
  const vaultId = config.vault.id;
  if (!vaultId) throw new Error('Google Drive sync requires a stable vault.id in korsa.yaml');
  if (config.storage.sync === 'local' || config.storage.sync === 'git') {
    throw new Error(
      `Google Drive sync is disabled for storage.sync="${config.storage.sync}". Set storage.sync to "gdrive" or "hybrid" in korsa.yaml.`,
    );
  }
  const ownership = planHybridOwnership(config);
  const includeTiers = ownership.gdriveTiers;
  const dryRun = options.dryRun ?? false;
  const concurrency = options.concurrency ?? DEFAULT_SYNC_CONCURRENCY;

  const unlock = acquireSyncLock(vaultId, options.homeDir);
  const prevState = loadDriveSyncState(vaultId, options.homeDir);
  const nextState: DriveSyncState = {
    version: 1,
    vaultId,
    rootFolderId: prevState.rootFolderId ?? config.storage.gdrive?.rootFolderId,
    startPageToken: prevState.startPageToken,
    files: { ...prevState.files },
  };
  let stateDirty = false;
  let completedCleanly = false;
  const touchedProjects = new Set<string>();
  const noteTouchedProject = (relPath: string) => {
    const m = /^projects\/([^/]+)\//.exec(relPath);
    if (m) touchedProjects.add(m[1]);
  };
  try {

    const summary: DriveSyncSummary = {
      vaultId,
      dryRun,
      fullRebootstrap: false,
      uploaded: [],
      downloaded: [],
      autoMerged: [],
      trashedRemote: [],
      trashedLocal: [],
      conflicts: [],
      unchangedCount: 0,
    };

    // Only uploads need the folder, and ensuring it may create it.
    const rootFolderId = dryRun
      ? ''
      : await options.client.ensureRootFolder(vaultId, `Korsa - ${config.vault.name}`, nextState.rootFolderId);
    if (!dryRun) nextState.rootFolderId = rootFolderId;
    const conflictsByPath = new Map(loadConflicts(vaultId, options.homeDir).map((c) => [c.relPath, c]));

    // Step 1: Build remote view (delta Changes API when token exists; flat files.list on first sync or expired token).
    const remoteByPath = new Map<string, DriveFileMeta>();
    const remoteRemovedPaths = new Set<string>();

    const bootstrapFullRemote = async () => {
      summary.fullRebootstrap = true;
      const startToken = await options.client.getStartPageToken();
      const files = await options.client.listVaultFiles(vaultId);
      for (const f of files) {
        const rp = f.appProperties?.korsaPath;
        if (!rp || f.trashed) continue;
        const cleanRel = validatePortableRelPath(rp);
        if (!isIncludedInTiers(cleanRel, includeTiers)) continue;
        const prev = remoteByPath.get(cleanRel);
        if (!prev || compareAscii(f.modifiedTime ?? '', prev.modifiedTime ?? '') >= 0) {
          remoteByPath.set(cleanRel, f);
        }
      }
      nextState.startPageToken = startToken;
    };

    if (!nextState.startPageToken) {
      await bootstrapFullRemote();
    } else {
      // Seed known remote metadata from prevState so unchanged remote files stay visible.
      const pathByFileId = new Map<string, string>();
      const seedRemote = (relPath: string, fileId: string, sha: string, entry?: SyncStateEntry) => {
        pathByFileId.set(fileId, relPath);
        remoteByPath.set(relPath, {
          id: fileId,
          name: path.posix.basename(relPath),
          mimeType: mimeTypeForPath(relPath),
          modifiedTime: entry?.remoteModifiedTime,
          headRevisionId: entry?.headRevisionId,
          appProperties: driveAppProperties(vaultId, relPath, sha),
        });
      };
      for (const [relPath, entry] of Object.entries(prevState.files)) {
        seedRemote(relPath, entry.fileId, entry.sha256, entry);
      }
      // An unresolved conflict still has the other device's version on Drive, not our last base.
      for (const c of conflictsByPath.values()) seedRemote(c.relPath, c.remoteFileId, c.remoteSha256);

      try {
        const delta = await options.client.listChanges(nextState.startPageToken);
        nextState.startPageToken = delta.newStartPageToken;
        for (const ch of delta.changes) {
          const file = ch.file;
          if (ch.removed || file?.trashed) {
            const knownPath = file?.appProperties?.korsaPath ?? pathByFileId.get(ch.fileId);
            if (knownPath && remoteByPath.get(knownPath)?.id === ch.fileId) {
              remoteByPath.delete(knownPath);
              remoteRemovedPaths.add(knownPath);
            }
            continue;
          }
          if (!file || file.appProperties?.korsaVault !== vaultId || !file.appProperties?.korsaPath) continue;
          const cleanRel = validatePortableRelPath(file.appProperties.korsaPath);
          if (!isIncludedInTiers(cleanRel, includeTiers)) continue;
          remoteRemovedPaths.delete(cleanRel);
          remoteByPath.set(cleanRel, file);
        }
      } catch (e) {
        if (e instanceof ExpiredPageTokenError) {
          remoteByPath.clear();
          remoteRemovedPaths.clear();
          await bootstrapFullRemote();
        } else {
          throw e;
        }
      }
    }

    // Step 2: Scan local Plane A files using stat-cache.
    const localFiles = scanLocalPlaneAFiles(resolvedVault, includeTiers, prevState);

    // A side that lost every tracked file is a new folder, a wiped disk, or another account, never a
    // request to delete the whole vault: forget the base so the surviving side restores it.
    const tracked = Object.keys(prevState.files).filter((p) => p !== 'korsa.yaml' && isIncludedInTiers(p, includeTiers));
    const lostOneSide =
      tracked.length > 0 && (!tracked.some((p) => localFiles.has(p)) || !tracked.some((p) => remoteByPath.has(p)));
    const baseFiles: Record<string, SyncStateEntry> = lostOneSide ? {} : prevState.files;

    // Step 3: Classify actions across union of local, remote, and previously synced paths.
    const allPaths = [...new Set([...localFiles.keys(), ...remoteByPath.keys(), ...Object.keys(prevState.files)])].sort(
      compareAscii,
    );

    type PlannedAction =
      | { kind: 'upload'; relPath: string; existingFileId?: string }
      | { kind: 'download'; relPath: string; remote: DriveFileMeta }
      | { kind: 'both-changed'; relPath: string; remote: DriveFileMeta }
      | { kind: 'trash-remote'; relPath: string; fileId: string }
      | { kind: 'trash-local'; relPath: string };

    const actions: PlannedAction[] = [];

    for (const relPath of allPaths) {
      if (!isIncludedInTiers(relPath, includeTiers)) continue;
      const local = localFiles.get(relPath);
      const remote = remoteByPath.get(relPath);
      const prev = baseFiles[relPath];

      if (local && remote) {
        const remoteSha = remote.appProperties?.korsaSha256;
        const localChanged = !prev || local.sha256 !== prev.sha256;
        const remoteChanged =
          !prev ||
          (remoteSha !== undefined ? remoteSha !== prev.sha256 : remote.headRevisionId !== prev.headRevisionId);

        if (remoteSha && local.sha256 === remoteSha) {
          summary.unchangedCount += 1;
          nextState.files[relPath] = toStateEntry(local.sha256, local, remote);
          conflictsByPath.delete(relPath);
          continue;
        }

        if (localChanged && !remoteChanged) {
          actions.push({ kind: 'upload', relPath, existingFileId: remote.id });
        } else if (!localChanged && remoteChanged) {
          actions.push({ kind: 'download', relPath, remote });
        } else if (localChanged && remoteChanged) {
          actions.push({ kind: 'both-changed', relPath, remote });
        } else {
          summary.unchangedCount += 1;
        }
        continue;
      }

      if (local && !remote) {
        if (prev && remoteRemovedPaths.has(relPath) && local.sha256 === prev.sha256) {
          actions.push({ kind: 'trash-local', relPath });
        } else if (prev && !remoteRemovedPaths.has(relPath) && summary.fullRebootstrap && local.sha256 === prev.sha256) {
          actions.push({ kind: 'trash-local', relPath });
        } else {
          actions.push({ kind: 'upload', relPath });
        }
        continue;
      }

      if (!local && remote) {
        const remoteSha = remote.appProperties?.korsaSha256;
        const remoteUnchanged = prev && (remoteSha ? remoteSha === prev.sha256 : remote.headRevisionId === prev.headRevisionId);
        if (prev && remoteUnchanged) {
          actions.push({ kind: 'trash-remote', relPath, fileId: remote.id });
        } else {
          actions.push({ kind: 'download', relPath, remote });
        }
        continue;
      }

      // Neither local nor remote exists anymore -> drop stale state entry.
      delete nextState.files[relPath];
    }

    // Step 4: Pre-allocate Drive file IDs for all brand-new uploads (idempotency on retry).
    const newUploads = actions.filter((a): a is { kind: 'upload'; relPath: string; existingFileId?: string } =>
      a.kind === 'upload' && !a.existingFileId,
    );
    const preIds = !dryRun && newUploads.length > 0 ? await options.client.generateIds(newUploads.length) : [];
    const preIdByPath = new Map<string, string>();
    newUploads.forEach((u, idx) => {
      if (preIds[idx]) preIdByPath.set(u.relPath, preIds[idx]);
    });

    // Step 5: Execute actions with bounded concurrency (default 4).
    await runWithConcurrency(actions, concurrency, async (action) => {
      const absPath = resolveInside(resolvedVault, action.relPath, 'Vault sync file');

      if (action.kind === 'upload') {
        const { buf, hash, stat } = readForUpload(absPath, action.relPath);
        if (dryRun) {
          summary.uploaded.push(action.relPath);
          return;
        }
        const meta = await options.client.upsertFile({
          fileId: action.existingFileId,
          preGeneratedId: preIdByPath.get(action.relPath),
          parentId: rootFolderId,
          name: action.relPath,
          mimeType: mimeTypeForPath(action.relPath),
          content: buf,
          appProperties: driveAppProperties(vaultId, action.relPath, hash, options.device),
        });
        writeBaseSnapshot(vaultId, action.relPath, buf, options.homeDir);
        nextState.files[action.relPath] = toStateEntry(hash, stat, meta);
        conflictsByPath.delete(action.relPath);
        stateDirty = true;
        summary.uploaded.push(action.relPath);
        return;
      }

      if (action.kind === 'download') {
        if (dryRun) {
          summary.downloaded.push(action.relPath);
          return;
        }
        const buf = await downloadScanned(options.client, action.remote.id, action.relPath);
        const hash = sha256(buf);
        assertUnchangedSinceScan(absPath, action.relPath, localFiles.get(action.relPath)?.sha256);
        atomicWriteFileSync(absPath, buf);
        writeBaseSnapshot(vaultId, action.relPath, buf, options.homeDir);
        const stat = fs.statSync(absPath);
        nextState.files[action.relPath] = toStateEntry(hash, stat, action.remote);
        conflictsByPath.delete(action.relPath);
        stateDirty = true;
        noteTouchedProject(action.relPath);
        summary.downloaded.push(action.relPath);
        return;
      }

      if (action.kind === 'both-changed') {
        const remoteBuf = await downloadScanned(options.client, action.remote.id, action.relPath);
        const localData = readForUpload(absPath, action.relPath);
        const remoteHash = sha256(remoteBuf);

        if (localData.hash === remoteHash) {
          summary.unchangedCount += 1;
          if (!dryRun) {
            nextState.files[action.relPath] = toStateEntry(localData.hash, localData.stat, action.remote);
            conflictsByPath.delete(action.relPath);
          }
          return;
        }

        // Attempt lossless CRDT auto-merge for ACE topics and append-only recall logs.
        let mergedText: string | undefined;
        const bothText = isTextFile(action.relPath, localData.buf) && isTextFile(action.relPath, remoteBuf);
        if (bothText && isTopicRelPath(action.relPath)) {
          const merged = mergeTopicMarkdown(localData.buf.toString('utf8'), remoteBuf.toString('utf8'), action.relPath);
          if (merged.ok) mergedText = merged.content;
        } else if (bothText && isRecallJsonlRelPath(action.relPath)) {
          mergedText = mergeRecallJsonl(localData.buf.toString('utf8'), remoteBuf.toString('utf8'));
        }

        if (mergedText !== undefined) {
          if (dryRun) {
            summary.autoMerged.push(action.relPath);
            return;
          }
          assertNoSecrets(mergedText, action.relPath);
          const mergedBuf = Buffer.from(normalizeLf(mergedText), 'utf8');
          const mergedHash = sha256(mergedBuf);
          atomicWriteFileSync(absPath, mergedBuf);
          const stat = fs.statSync(absPath);
          const meta = await options.client.upsertFile({
            fileId: action.remote.id,
            parentId: rootFolderId,
            name: action.relPath,
            mimeType: mimeTypeForPath(action.relPath),
            content: mergedBuf,
            appProperties: driveAppProperties(vaultId, action.relPath, mergedHash, options.device),
          });
          writeBaseSnapshot(vaultId, action.relPath, mergedBuf, options.homeDir);
          nextState.files[action.relPath] = toStateEntry(mergedHash, stat, meta);
          conflictsByPath.delete(action.relPath);
          stateDirty = true;
          noteTouchedProject(action.relPath);
          summary.autoMerged.push(action.relPath);
          return;
        }

        // Unmergeable dual-edit -> quarantine remote copy into Plane B conflicts queue, preserve local intact.
        if (dryRun) {
          summary.conflicts.push({
            id: 'dry-run',
            vaultId,
            relPath: action.relPath,
            detectedAt: new Date().toISOString(),
            reason: 'Both local and remote modified since last sync',
            localSha256: localData.hash,
            remoteSha256: remoteHash,
            remoteFileId: action.remote.id,
            remoteCopyPath: '<dry-run>',
          });
          return;
        }
        const conflict = recordConflict({
          existingId: conflictsByPath.get(action.relPath)?.id,
          vaultId,
          relPath: action.relPath,
          reason: 'Both local and remote modified since last sync',
          localSha256: localData.hash,
          remoteSha256: remoteHash,
          remoteFileId: action.remote.id,
          remoteBuf,
          homeDir: options.homeDir,
        });
        conflictsByPath.set(action.relPath, conflict);
        summary.conflicts.push(conflict);
        return;
      }

      if (action.kind === 'trash-remote') {
        if (!dryRun) {
          await options.client.trashFile(action.fileId);
          delete nextState.files[action.relPath];
          stateDirty = true;
        }
        summary.trashedRemote.push(action.relPath);
        return;
      }

      if (action.kind === 'trash-local') {
        if (!dryRun && fs.existsSync(absPath)) {
          assertUnchangedSinceScan(absPath, action.relPath, localFiles.get(action.relPath)?.sha256);
          softTrashLocalFile(vaultId, action.relPath, absPath, options.homeDir);
          delete nextState.files[action.relPath];
          stateDirty = true;
          noteTouchedProject(action.relPath);
        }
        summary.trashedLocal.push(action.relPath);
      }
    });

    if (!dryRun) {
      for (const projSlug of touchedProjects) {
        try {
          refreshProjectCatalog(resolvedVault, projSlug);
        } catch {
          // Skip catalog refresh if synced project is still partial.
        }
      }
      nextState.lastSyncedAt = new Date().toISOString();
      saveDriveSyncState(nextState, options.homeDir);
      saveConflicts(
        vaultId,
        [...conflictsByPath.values()].sort((a, b) => compareAscii(a.relPath, b.relPath)),
        options.homeDir,
      );
      completedCleanly = true;
    }

    summary.uploaded.sort(compareAscii);
    summary.downloaded.sort(compareAscii);
    summary.autoMerged.sort(compareAscii);
    summary.trashedRemote.sort(compareAscii);
    summary.trashedLocal.sort(compareAscii);
    summary.conflicts.sort((a, b) => compareAscii(a.relPath, b.relPath));

    return summary;
  } finally {
    if (!dryRun && !completedCleanly && stateDirty) {
      saveDriveSyncState({ ...nextState, startPageToken: prevState.startPageToken }, options.homeDir);
    }
    unlock();
  }
}

export async function resolveDriveConflict(options: {
  vaultDir: string;
  relPath: string;
  keep: 'local' | 'remote';
  client?: GoogleDriveClient;
  device: string;
  homeDir?: string;
}): Promise<{ relPath: string; kept: 'local' | 'remote'; syncedRemote: boolean }> {
  const resolvedVault = path.resolve(options.vaultDir);
  const config = loadVaultConfig(resolvedVault);
  const vaultId = config.vault.id;
  const cleanRel = validatePortableRelPath(options.relPath);

  const unlock = acquireSyncLock(vaultId, options.homeDir);
  try {
    const conflicts = loadConflicts(vaultId, options.homeDir);
    const target = conflicts.find((c) => c.relPath === cleanRel);
    if (!target) {
      throw new Error(`No queued conflict found for "${cleanRel}"`);
    }

    const absPath = resolveInside(resolvedVault, cleanRel, 'Conflict target');
    assertNoSymlinkEscape(resolvedVault, absPath, 'Conflict target');
    const state = loadDriveSyncState(vaultId, options.homeDir);
    let chosenBuf: Buffer;
    let syncedRemote = false;
    if (options.keep === 'remote') {
      if (!fs.existsSync(target.remoteCopyPath)) {
        throw new Error(`Quarantined remote copy missing at "${target.remoteCopyPath}"`);
      }
      chosenBuf = fs.readFileSync(target.remoteCopyPath);
      assertNoSecretsInBytes(chosenBuf, cleanRel);
      atomicWriteFileSync(absPath, chosenBuf);
      // Drive already holds this version or a newer one, so never upload the quarantined copy.
      state.files[cleanRel] = toStateEntry(sha256(chosenBuf), fs.statSync(absPath), { id: target.remoteFileId });
    } else {
      const { buf, hash, stat } = readForUpload(absPath, cleanRel);
      chosenBuf = buf;
      if (options.client && state.rootFolderId) {
        const meta = await options.client.upsertFile({
          fileId: target.remoteFileId,
          parentId: state.rootFolderId,
          name: cleanRel,
          mimeType: mimeTypeForPath(cleanRel),
          content: buf,
          appProperties: driveAppProperties(vaultId, cleanRel, hash, options.device),
        });
        state.files[cleanRel] = toStateEntry(hash, stat, meta);
        syncedRemote = true;
      } else {
        // Offline: base on the rejected remote version so the next sync uploads the local one.
        state.files[cleanRel] = toStateEntry(target.remoteSha256, { mtimeMs: 0, size: 0 }, { id: target.remoteFileId });
      }
    }

    writeBaseSnapshot(vaultId, cleanRel, chosenBuf, options.homeDir);
    saveDriveSyncState(state, options.homeDir);
    saveConflicts(
      vaultId,
      conflicts.filter((c) => c.relPath !== cleanRel),
      options.homeDir,
    );

    if (fs.existsSync(target.remoteCopyPath)) {
      try {
        fs.unlinkSync(target.remoteCopyPath);
        let dir = path.dirname(target.remoteCopyPath);
        const conflictRoot = path.join(resolvePlaneBPaths({ homeDir: options.homeDir }).conflictsDir, vaultId);
        while (dir.startsWith(conflictRoot) && dir !== conflictRoot) {
          if (fs.readdirSync(dir).length > 0) break;
          fs.rmdirSync(dir);
          dir = path.dirname(dir);
        }
      } catch {
        // Best-effort quarantine cleanup.
      }
    }

    return { relPath: cleanRel, kept: options.keep, syncedRemote };
  } finally {
    unlock();
  }
}
