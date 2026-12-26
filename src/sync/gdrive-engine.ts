import fs from 'node:fs';
import path from 'node:path';
import { loadVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { keepVersions } from '../core/history.js';
import { mergeMemoryFile, refreshProjectCatalog } from '../core/memory.js';
import {
  assertNoSymlinkEscape,
  detectCaseCollisions,
  resolveInside,
  resolvePlaneBPaths,
  toPosixRelPath,
  validatePortableRelPath,
} from '../core/paths.js';
import { isDerivedCatalogRelPath, isIgnoredName, isTextFile } from '../core/plane-a.js';
import { assertNoSecrets, assertNoSecretsInBytes } from '../core/secrets.js';
import { compareAscii } from '../core/sort.js';
import {
  DriveApiError,
  ExpiredPageTokenError,
  GoogleDriveClient,
  MAX_MULTIPART_UPLOAD_BYTES,
  runWithConcurrency,
  type DriveFileMeta,
} from './gdrive-api.js';
import { ownsVaultPath, planSync, type SyncPlan } from '../core/sync-plan.js';
import type { KorsaVaultConfig } from '../core/types.js';
import { removeVaultFile } from '../core/vault-doc.js';
import { withVaultLock } from '../core/vault-lock.js';
import { acquireSyncLock, dropConflict, loadConflicts, recordConflict, saveConflicts, SyncError, type ConflictRecord, type OpenFiles } from './sync-store.js';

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
  /** The vault folder this state describes. Missing in a state from before 1.0.0-beta.5. */
  vaultDir?: string;
  rootFolderId?: string;
  startPageToken?: string;
  lastSyncedAt?: string;
  /** Vault folders Drive owned at that sync. */
  folders?: string[];
  files: Record<string, SyncStateEntry>;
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

function stateFilePath(vaultId: string, homeDir?: string): string {
  const planeB = resolvePlaneBPaths({ homeDir });
  return path.join(planeB.indexCacheDir, `gdrive-state-${vaultId}.json`);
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
      vaultDir: typeof parsed.vaultDir === 'string' ? parsed.vaultDir : undefined,
      rootFolderId: typeof parsed.rootFolderId === 'string' ? parsed.rootFolderId : undefined,
      startPageToken: typeof parsed.startPageToken === 'string' ? parsed.startPageToken : undefined,
      lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : undefined,
      folders: Array.isArray(parsed.folders) ? parsed.folders : undefined,
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
    };
  } catch {
    return { version: 1, vaultId, files: {} };
  }
}

export function saveDriveSyncState(state: DriveSyncState, homeDir?: string): void {
  atomicWriteFileSync(stateFilePath(state.vaultId, homeDir), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Scans ONLY configured Plane A tiers (core/, projects/, shared/, skills/, plus korsa.yaml)
 * using the local stat-cache (mtimeMs + size) to avoid re-hashing unchanged files.
 */
function scanLocalPlaneAFiles(
  vaultDir: string,
  plan: SyncPlan,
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
  if (ownsVaultPath(plan, 'gdrive', 'korsa.yaml') && fs.existsSync(configAbs)) {
    recordFile(configAbs, 'korsa.yaml');
  }

  const walk = (dirAbs: string) => {
    if (!fs.existsSync(dirAbs)) return;
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name))) {
      const full = path.join(dirAbs, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlink rejected in Plane A vault: "${full}" (zero-symlink policy)`);
      }
      if (isIgnoredName(entry.name)) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = toPosixRelPath(path.relative(resolvedVault, full));
        if (isDerivedCatalogRelPath(rel)) continue;
        recordFile(full, rel);
      }
    }
  };

  for (const tier of plan.folders.gdrive) {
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

/** Drive takes 124 bytes for the key and the value of a property together. */
const MAX_PROPERTY_BYTES = 124;

/** A long path is split over korsaPath1, korsaPath2, and so on. An earlier korsa finds no korsaPath there and leaves the file alone. */
function pathProperties(relPath: string): Record<string, string> {
  if (Buffer.byteLength(`korsaPath${relPath}`) <= MAX_PROPERTY_BYTES) return { korsaPath: relPath };
  const parts = [''];
  // By character, so that none is cut in half.
  for (const char of relPath) {
    if (Buffer.byteLength(`korsaPath${parts.length}${parts.at(-1)}${char}`) > MAX_PROPERTY_BYTES) parts.push('');
    parts[parts.length - 1] += char;
  }
  return Object.fromEntries(parts.map((part, i) => [`korsaPath${i + 1}`, part]));
}

/** The vault path of a file on Drive, or undefined for one that korsa did not send. */
function remotePathOf({ appProperties = {} }: DriveFileMeta): string | undefined {
  if (appProperties.korsaPath) return appProperties.korsaPath;
  let relPath = '';
  for (let i = 1; appProperties[`korsaPath${i}`]; i++) relPath += appProperties[`korsaPath${i}`];
  return relPath || undefined;
}

function driveAppProperties(vaultId: string, relPath: string, sha: string, device?: string): Record<string, string> {
  return {
    korsaVault: vaultId,
    ...pathProperties(relPath),
    korsaSha256: sha,
    ...(device ? { korsaDevice: device } : {}),
  };
}

/** Hash of what is on Drive. The property alone would hide an edit made in Drive itself. */
const remoteShaOf = (file: DriveFileMeta): string | undefined => file.sha256Checksum ?? file.appProperties?.korsaSha256;

/** Whether the last sync used another Google account or another folder. The hidden app folder has the same name in every account, so there its files tell. */
async function isAnotherPlace(client: GoogleDriveClient, vaultId: string, prev: DriveSyncState, rootFolderId: string | undefined): Promise<boolean> {
  if (rootFolderId !== undefined && prev.rootFolderId !== undefined && prev.rootFolderId !== rootFolderId) return true;
  const sample = Object.values(prev.files).slice(0, 3);
  for (const { fileId } of sample) {
    try {
      await client.getFile(fileId);
      return false;
    } catch (err) {
      if (!(err instanceof DriveApiError && err.status === 404)) throw err;
    }
  }
  if (sample.length === 0) return false;
  // These can be gone for good while others are still here, so only the full list settles it.
  const here = new Set((await client.listVaultFiles(vaultId)).map((f) => f.id));
  return !Object.values(prev.files).some(({ fileId }) => here.has(fileId));
}

/** Whether the last sync ran in another folder. A copy of the vault can be older than that sync, and its files would then look like new edits. */
function isAnotherFolder(state: DriveSyncState, vaultDir: string): boolean {
  if (state.vaultDir === undefined || path.relative(state.vaultDir, vaultDir) === '') return false;
  // One folder can be written in two ways, such as with other capitals on macOS.
  return !fs.existsSync(state.vaultDir) || fs.realpathSync.native(state.vaultDir) !== fs.realpathSync.native(vaultDir);
}

const syncsToDrive = (plan: SyncPlan, relPath: string): boolean =>
  !isDerivedCatalogRelPath(relPath) && ownsVaultPath(plan, 'gdrive', relPath);

/** Files that differ from the last Drive sync of this device. Local facts only, so a page can show them without a network. */
export function openForDrive(vaultDir: string, config: KorsaVaultConfig, homeDir?: string): OpenFiles {
  const dir = path.resolve(vaultDir);
  const plan = planSync(config.storage);
  const state = loadDriveSyncState(config.vault.id, homeDir);
  const synced = isAnotherFolder(state, dir) ? {} : state.files;
  const local = scanLocalPlaneAFiles(dir, plan, state);
  const changed = [...local.values()].filter((f) => synced[f.relPath]?.sha256 !== f.sha256);
  // Line ends are normalized before the upload, so the size on disk only tells which files to look at.
  const isTooLarge = (f: LocalFileInfo) => f.size > MAX_MULTIPART_UPLOAD_BYTES && normalizeContent(fs.readFileSync(f.absPath), f.relPath).byteLength > MAX_MULTIPART_UPLOAD_BYTES;
  const deleted = Object.keys(synced).filter((p) => syncsToDrive(plan, p) && !local.has(p));
  return {
    waiting: [...changed.filter((f) => !isTooLarge(f)).map((f) => f.relPath), ...deleted],
    left: changed.filter(isTooLarge).map((f) => ({ relPath: f.relPath, reason: 'too-large' })),
  };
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
  /** Replaces the plan that the settings of the vault give. */
  plan?: SyncPlan;
}): Promise<DriveSyncSummary> {
  const resolvedVault = path.resolve(options.vaultDir);
  const config = loadVaultConfig(resolvedVault);
  const vaultId = config.vault.id;
  if (!vaultId) throw new Error('Google Drive sync requires a stable vault.id in korsa.yaml');
  const plan = options.plan ?? planSync(config.storage);
  if (!plan.active.includes('gdrive')) {
    throw new SyncError('off', 'Google Drive sync is off. Turn it on with "korsa config set storage.providers.gdrive.enabled true".');
  }
  const dryRun = options.dryRun ?? false;
  const concurrency = options.concurrency ?? DEFAULT_SYNC_CONCURRENCY;

  const unlock = acquireSyncLock(vaultId, options.homeDir);
  const prevState = loadDriveSyncState(vaultId, options.homeDir);
  // Changes in a folder that Drive did not own were skipped, so a new folder needs the full list once.
  if (plan.folders.gdrive.some((folder) => !prevState.folders?.includes(folder))) prevState.startPageToken = undefined;
  const nextState: DriveSyncState = {
    version: 1,
    vaultId,
    vaultDir: resolvedVault,
    rootFolderId: prevState.rootFolderId ?? config.storage.providers.gdrive.rootFolderId,
    startPageToken: prevState.startPageToken,
    folders: [...plan.folders.gdrive],
    files: { ...prevState.files },
  };
  let stateDirty = false;
  let completedCleanly = false;
  const touchedProjects = new Set<string>();
  /** Keeps the local version that a remote one is about to replace. */
  const keepLocal = (relPath: string, absPath: string) => {
    if (fs.existsSync(absPath)) keepVersions({ vaultDir: resolvedVault, homeDir: options.homeDir }, [{ relPath, content: fs.readFileSync(absPath) }]);
  };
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
    if (isAnotherFolder(prevState, resolvedVault) || await isAnotherPlace(options.client, vaultId, prevState, dryRun ? undefined : rootFolderId)) {
      // What this device knows describes another account or folder, so this one starts like a first sync:
      // files that differ become conflicts, and nothing is deleted.
      prevState.startPageToken = nextState.startPageToken = undefined;
      prevState.files = {};
      nextState.files = {};
    }
    const conflictsByPath = new Map(loadConflicts(vaultId, options.homeDir).filter((c) => c.provider === 'gdrive').map((c) => [c.relPath, c]));

    // Step 1: Build remote view (delta Changes API when token exists; flat files.list on first sync or expired token).
    const remoteByPath = new Map<string, DriveFileMeta>();
    const remoteRemovedPaths = new Set<string>();
    /** Whether a file that this device synced before is still on Drive. */
    let isLive = (_fileId: string): boolean => true;

    const bootstrapFullRemote = async () => {
      summary.fullRebootstrap = true;
      const startToken = await options.client.getStartPageToken();
      const files = await options.client.listVaultFiles(vaultId);
      const listed = new Set(files.filter((f) => !f.trashed).map((f) => f.id));
      isLive = (id) => listed.has(id);
      for (const f of files) {
        const rp = remotePathOf(f);
        if (!rp || f.trashed) continue;
        const cleanRel = validatePortableRelPath(rp);
        if (!syncsToDrive(plan, cleanRel)) continue;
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
      for (const c of conflictsByPath.values()) seedRemote(c.relPath, c.remoteId, c.remoteSha256);

      try {
        const delta = await options.client.listChanges(nextState.startPageToken);
        nextState.startPageToken = delta.newStartPageToken;
        const removed = new Set(delta.changes.filter((c) => c.removed || c.file?.trashed).map((c) => c.fileId));
        isLive = (id) => !removed.has(id);
        for (const ch of delta.changes) {
          const file = ch.file;
          if (ch.removed || file?.trashed) {
            const knownPath = (file && remotePathOf(file)) ?? pathByFileId.get(ch.fileId);
            if (knownPath && remoteByPath.get(knownPath)?.id === ch.fileId) {
              remoteByPath.delete(knownPath);
              remoteRemovedPaths.add(knownPath);
            }
            continue;
          }
          const remotePath = file && remotePathOf(file);
          if (!remotePath || file.appProperties?.korsaVault !== vaultId) continue;
          const cleanRel = validatePortableRelPath(remotePath);
          if (!syncsToDrive(plan, cleanRel)) continue;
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
    const localFiles = scanLocalPlaneAFiles(resolvedVault, plan, prevState);

    // A side that lost every tracked file is a new folder, a wiped disk, or another account, never a
    // request to delete the whole vault: forget the base so the surviving side restores it.
    const tracked = Object.keys(prevState.files).filter((p) => p !== 'korsa.yaml' && syncsToDrive(plan, p));
    const lostOneSide =
      tracked.length > 0 && (!tracked.some((p) => localFiles.has(p)) || !tracked.some((p) => remoteByPath.has(p)));
    const baseFiles: Record<string, SyncStateEntry> = lostOneSide ? {} : prevState.files;
    if (lostOneSide) {
      // A restore that stops halfway starts over with the full list, and never takes the rest for deleted.
      for (const p of tracked) delete nextState.files[p];
      prevState.startPageToken = undefined;
    }

    // Step 3: Classify actions across union of local, remote, and previously synced paths.
    const allPaths = [...new Set([...localFiles.keys(), ...remoteByPath.keys(), ...Object.keys(prevState.files)])].sort(
      compareAscii,
    );

    type PlannedAction =
      | { kind: 'upload'; relPath: string; remote?: DriveFileMeta }
      | { kind: 'download'; relPath: string; remote: DriveFileMeta }
      | { kind: 'both-changed'; relPath: string; remote: DriveFileMeta }
      | { kind: 'trash-remote'; relPath: string; remote: DriveFileMeta }
      | { kind: 'trash-local'; relPath: string };

    const actions: PlannedAction[] = [];

    for (const relPath of allPaths) {
      if (!syncsToDrive(plan, relPath)) continue;
      const local = localFiles.get(relPath);
      const remote = remoteByPath.get(relPath);
      const prev = baseFiles[relPath];

      if (local && remote) {
        const remoteSha = remoteShaOf(remote);
        // Two devices that created the same file at the same time made two files on Drive.
        const isSecondFile = prev !== undefined && remote.id !== prev.fileId && isLive(prev.fileId);
        const localChanged = !prev || isSecondFile || local.sha256 !== prev.sha256;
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
          actions.push({ kind: 'upload', relPath, remote });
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
        const remoteSha = remoteShaOf(remote);
        const remoteUnchanged = prev && (remoteSha ? remoteSha === prev.sha256 : remote.headRevisionId === prev.headRevisionId);
        if (prev && remoteUnchanged) {
          actions.push({ kind: 'trash-remote', relPath, remote });
        } else {
          actions.push({ kind: 'download', relPath, remote });
        }
        continue;
      }

      // Neither local nor remote exists anymore -> drop stale state entry.
      delete nextState.files[relPath];
    }

    // Step 4: Pre-allocate Drive file IDs for all brand-new uploads (idempotency on retry).
    const newUploads = actions.filter((a) => a.kind === 'upload' && !a.remote);
    const preIds = !dryRun && newUploads.length > 0 ? await options.client.generateIds(newUploads.length) : [];
    const preIdByPath = new Map<string, string>();
    newUploads.forEach((u, idx) => {
      if (preIds[idx]) preIdByPath.set(u.relPath, preIds[idx]);
    });

    // Drive cannot refuse an outdated update, so look again right before one.
    const assertRemoteUnchanged = async (relPath: string, seen: DriveFileMeta) => {
      const now = await options.client.getFile(seen.id);
      if (!now.trashed && remoteShaOf(now) === remoteShaOf(seen)) return;
      // Drive hashes the CRLF of a file edited there, and this device remembers the hash with LF.
      if (!now.trashed && sha256(normalizeContent(await options.client.downloadFile(seen.id), relPath)) === remoteShaOf(seen)) return;
      throw new SyncError('changed', `"${relPath}" changed on Drive during the sync. Sync again`);
    };

    let listing: Promise<DriveFileMeta[]> | undefined;
    const listOnce = () => (listing ??= options.client.listVaultFiles(vaultId));
    const tooLarge: string[] = [];
    // Where case does not matter, a renamed file has to leave its old name before the new one arrives.
    actions.sort((a, b) => Number(b.kind === 'trash-local') - Number(a.kind === 'trash-local'));

    // Step 5: Execute actions with bounded concurrency (default 4).
    await runWithConcurrency(actions, concurrency, async (action) => {
      const absPath = resolveInside(resolvedVault, action.relPath, 'Vault sync file');

      if (action.kind === 'upload') {
        const { buf, hash, stat } = readForUpload(absPath, action.relPath);
        if (buf.byteLength > MAX_MULTIPART_UPLOAD_BYTES) {
          tooLarge.push(action.relPath);
          return;
        }
        if (dryRun) {
          summary.uploaded.push(action.relPath);
          return;
        }
        if (action.remote) await assertRemoteUnchanged(action.relPath, action.remote);
        const meta = await options.client.upsertFile({
          fileId: action.remote?.id,
          preGeneratedId: preIdByPath.get(action.relPath),
          parentId: rootFolderId,
          name: action.relPath,
          mimeType: mimeTypeForPath(action.relPath),
          content: buf,
          appProperties: driveAppProperties(vaultId, action.relPath, hash, options.device),
        });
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
        const stat = withVaultLock(resolvedVault, () => {
          assertUnchangedSinceScan(absPath, action.relPath, localFiles.get(action.relPath)?.sha256);
          keepLocal(action.relPath, absPath);
          atomicWriteFileSync(absPath, buf);
          return fs.statSync(absPath);
        });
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
        const mergedText = mergeMemoryFile(action.relPath, localData.buf, remoteBuf);
        if (mergedText !== null) {
          if (dryRun) {
            summary.autoMerged.push(action.relPath);
            return;
          }
          assertNoSecrets(mergedText, action.relPath);
          await assertRemoteUnchanged(action.relPath, action.remote);
          const mergedBuf = Buffer.from(normalizeLf(mergedText), 'utf8');
          const mergedHash = sha256(mergedBuf);
          const stat = withVaultLock(resolvedVault, () => {
            assertUnchangedSinceScan(absPath, action.relPath, localData.hash);
            keepLocal(action.relPath, absPath);
            atomicWriteFileSync(absPath, mergedBuf);
            return fs.statSync(absPath);
          });
          const meta = await options.client.upsertFile({
            fileId: action.remote.id,
            parentId: rootFolderId,
            name: action.relPath,
            mimeType: mimeTypeForPath(action.relPath),
            content: mergedBuf,
            appProperties: driveAppProperties(vaultId, action.relPath, mergedHash, options.device),
          });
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
            provider: 'gdrive',
            vaultId,
            relPath: action.relPath,
            detectedAt: new Date().toISOString(),
            reason: 'Both local and remote modified since last sync',
            localSha256: localData.hash,
            remoteSha256: remoteHash,
            remoteId: action.remote.id,
            remoteCopyPath: '<dry-run>',
          });
          return;
        }
        const conflict = recordConflict({
          existing: conflictsByPath.get(action.relPath),
          provider: 'gdrive',
          vaultId,
          relPath: action.relPath,
          reason: 'Both local and remote modified since last sync',
          localSha256: localData.hash,
          remoteId: action.remote.id,
          remote: remoteBuf,
          homeDir: options.homeDir,
        });
        conflictsByPath.set(action.relPath, conflict);
        summary.conflicts.push(conflict);
        return;
      }

      if (action.kind === 'trash-remote') {
        if (!dryRun) {
          await assertRemoteUnchanged(action.relPath, action.remote);
          // Two devices that created the file at the same time left a second copy, which would bring it back. A newer one is a new file.
          const copies = (await listOnce()).filter((f) => !f.trashed && remotePathOf(f) === action.relPath &&
            compareAscii(f.modifiedTime ?? '', action.remote.modifiedTime ?? '') <= 0);
          for (const id of new Set([action.remote.id, ...copies.map((f) => f.id)])) await options.client.trashFile(id);
          delete nextState.files[action.relPath];
          stateDirty = true;
        }
        summary.trashedRemote.push(action.relPath);
        return;
      }

      if (action.kind === 'trash-local') {
        if (!dryRun && fs.existsSync(absPath)) {
          withVaultLock(resolvedVault, () => {
            assertUnchangedSinceScan(absPath, action.relPath, localFiles.get(action.relPath)?.sha256);
            keepLocal(action.relPath, absPath);
            removeVaultFile(resolvedVault, absPath);
          });
          delete nextState.files[action.relPath];
          stateDirty = true;
          noteTouchedProject(action.relPath);
        }
        summary.trashedLocal.push(action.relPath);
      }
    });

    if (!dryRun) {
      for (const projSlug of touchedProjects) {
        // A project that is still partial keeps its old index.
        refreshProjectCatalog(resolvedVault, projSlug);
      }
      nextState.lastSyncedAt = new Date().toISOString();
      // The state says that these changes were seen, so a crash in between must not lose a conflict.
      saveConflicts(vaultId, 'gdrive', [...conflictsByPath.values()], options.homeDir);
      saveDriveSyncState(nextState, options.homeDir);
      completedCleanly = true;
    }
    if (tooLarge.length > 0) {
      throw new SyncError('too-large', `Everything else is synced, but these files are larger than the 5 MB that Drive sync can send: ${tooLarge.sort(compareAscii).join(', ')}`);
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
  homeDir?: string;
}): Promise<{ relPath: string; kept: 'local' | 'remote' }> {
  const resolvedVault = path.resolve(options.vaultDir);
  const config = loadVaultConfig(resolvedVault);
  const vaultId = config.vault.id;
  const cleanRel = validatePortableRelPath(options.relPath);

  const unlock = acquireSyncLock(vaultId, options.homeDir);
  try {
    const target = loadConflicts(vaultId, options.homeDir).find((c) => c.provider === 'gdrive' && c.relPath === cleanRel);
    if (!target) {
      throw new Error(`No queued conflict found for "${cleanRel}"`);
    }

    const absPath = resolveInside(resolvedVault, cleanRel, 'Conflict target');
    assertNoSymlinkEscape(resolvedVault, absPath, 'Conflict target');
    const state = loadDriveSyncState(vaultId, options.homeDir);
    if (isAnotherFolder(state, resolvedVault)) {
      throw new SyncError('failed', `This conflict belongs to the copy of the vault at "${state.vaultDir}". Resolve it there, or sync this copy first`);
    }
    if (options.keep === 'remote') {
      if (!fs.existsSync(target.remoteCopyPath)) {
        throw new Error(`Quarantined remote copy missing at "${target.remoteCopyPath}"`);
      }
      const chosenBuf = fs.readFileSync(target.remoteCopyPath);
      assertNoSecretsInBytes(chosenBuf, cleanRel);
      withVaultLock(resolvedVault, () => {
        if (fs.existsSync(absPath)) keepVersions({ vaultDir: resolvedVault, homeDir: options.homeDir }, [{ relPath: cleanRel, content: fs.readFileSync(absPath) }]);
        atomicWriteFileSync(absPath, chosenBuf);
      });
      // Drive already holds this version or a newer one, so never upload the quarantined copy.
      state.files[cleanRel] = toStateEntry(sha256(chosenBuf), fs.statSync(absPath), { id: target.remoteId });
    } else {
      readForUpload(absPath, cleanRel);
      // Based on the rejected remote version, so the next sync uploads the local one.
      state.files[cleanRel] = toStateEntry(target.remoteSha256, { mtimeMs: 0, size: 0 }, { id: target.remoteId });
    }

    saveDriveSyncState(state, options.homeDir);
    dropConflict(target, options.homeDir);
    return { relPath: cleanRel, kept: options.keep };
  } finally {
    unlock();
  }
}
