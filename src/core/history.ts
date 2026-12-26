// Earlier versions of vault files, kept on this device. A deleted file is one whose history
// remains while the vault no longer has it, so there is no separate trash.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, sha256 } from './fs-atomic.js';
import { resolvePlaneBPaths } from './paths.js';
import { compareAscii } from './sort.js';

export const MAX_VERSIONS = 20;
const VERSION_ID_RE = /^\d{13}-[a-f0-9]{8}$/;
const PATH_FILE = 'path.txt';

export interface HistoryContext {
  vaultDir: string;
  /** Required, so that no caller writes to the real home folder by accident. */
  homeDir: string | undefined;
}

export interface FileVersion {
  id: string;
  /** When this version stopped being the current one. */
  replacedAt: string;
  bytes: number;
}

const keyOf = (text: string) => sha256(text).slice(0, 24);

/** Keyed by folder and not by vault.id, because history must work while korsa.yaml cannot be read. */
export function vaultHistoryDir(ctx: HistoryContext): string {
  const root = path.resolve(ctx.vaultDir);
  return path.join(resolvePlaneBPaths({ homeDir: ctx.homeDir }).historyDir, keyOf(process.platform === 'win32' ? root.toLowerCase() : root));
}

const fileDir = (ctx: HistoryContext, relPath: string) => path.join(vaultHistoryDir(ctx), keyOf(relPath));
const timeOf = (id: string) => Number(id.slice(0, 13));

/** Version ids in a history folder, newest first. */
function versionIds(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => VERSION_ID_RE.test(name)).sort((a, b) => compareAscii(b, a));
}

function prune(dir: string): void {
  for (const id of versionIds(dir).slice(MAX_VERSIONS)) fs.unlinkSync(path.join(dir, id));
}

/** Keeps the bytes that are about to be replaced or removed. Files of one call share one time. */
export function keepVersions(ctx: HistoryContext, files: ReadonlyArray<{ relPath: string; content: Buffer }>): void {
  const items = files.map((f) => {
    const dir = fileDir(ctx, f.relPath);
    return { ...f, dir, latest: versionIds(dir)[0] };
  });
  const at = Math.max(Date.now(), ...items.map((i) => (i.latest ? timeOf(i.latest) + 1 : 0)));
  for (const { relPath, content, dir, latest } of items) {
    const id = `${at}-${sha256(content).slice(0, 8)}`;
    atomicWriteFileSync(path.join(dir, PATH_FILE), relPath, 0o600);
    atomicWriteFileSync(path.join(dir, id), content, 0o600);
    // The same text again only moves the time forward, so repeats do not push out older versions.
    if (latest && fs.readFileSync(path.join(dir, latest)).equals(content)) fs.unlinkSync(path.join(dir, latest));
    prune(dir);
  }
}

export function listVersions(ctx: HistoryContext, relPath: string): FileVersion[] {
  const dir = fileDir(ctx, relPath);
  return versionIds(dir).map((id) => ({
    id,
    replacedAt: new Date(timeOf(id)).toISOString(),
    bytes: fs.statSync(path.join(dir, id)).size,
  }));
}

export function readVersion(ctx: HistoryContext, relPath: string, id: string): Buffer | null {
  const file = path.join(fileDir(ctx, relPath), id);
  return VERSION_ID_RE.test(id) && fs.existsSync(file) ? fs.readFileSync(file) : null;
}

/** Files with history that the vault no longer has, most recently removed first. */
export function listDeleted(ctx: HistoryContext): Array<{ path: string; version: FileVersion }> {
  const root = vaultHistoryDir(ctx);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap((name) => {
    const pathFile = path.join(root, name, PATH_FILE);
    if (!fs.existsSync(pathFile)) return [];
    const relPath = fs.readFileSync(pathFile, 'utf8');
    if (fs.existsSync(path.join(ctx.vaultDir, relPath))) return [];
    const [version] = listVersions(ctx, relPath);
    return version ? [{ path: relPath, version }] : [];
  }).sort((a, b) => compareAscii(b.version.id, a.version.id) || compareAscii(a.path, b.path));
}

/** Lets the history follow a renamed file. */
export function moveHistory(ctx: HistoryContext, from: string, to: string): void {
  const [source, target] = [fileDir(ctx, from), fileDir(ctx, to)];
  if (!fs.existsSync(source)) return;
  atomicWriteFileSync(path.join(target, PATH_FILE), to, 0o600);
  for (const id of versionIds(source)) fs.renameSync(path.join(source, id), path.join(target, id));
  fs.rmSync(source, { recursive: true });
  prune(target);
}
