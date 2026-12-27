// What changed in the vault since the person last looked. It compares the files with a copy from that
// moment, so it finds every change: by an agent, by a sync, and by hand in an editor.

import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { atomicWriteFileSync, sha256 } from './fs-atomic.js';
import { vaultHistoryDir, type HistoryContext } from './history.js';
import { parseTopicBody, supersededIds, type TopicEntry } from './memory.js';
import { isDerivedCatalogRelPath, isMemoryRelPath, listPlaneAFiles } from './plane-a.js';
import { compareAscii } from './sort.js';
import { changeVaultFiles, MAX_DOC_BYTES, readVaultBytes, VaultDocError, type VaultWriteContext } from './vault-doc.js';
import { filesOf, itemOf } from './vault-files.js';
import { withVaultLock } from './vault-lock.js';
import { contentHash, textOf, writerLookup } from './writers.js';

const SEEN_FILE = 'seen.json';

/** A file as it was. Without a text it is binary or too large to compare. */
interface SeenFile {
  sha256: string;
  text?: string;
}

interface Seen {
  at: string;
  files: Record<string, SeenFile>;
}

export interface EntryChange {
  kind: 'added' | 'corrected' | 'retracted' | 'removed';
  text: string;
  /** The facts this one replaces or takes back. */
  before: string[];
  by: string;
  at: string;
}

export interface VaultChange {
  path: string;
  state: 'added' | 'changed' | 'deleted';
  /** Hash on disk now, or '' for a deleted file. */
  sha256: string;
  at: string | null;
  /** `<agent>:<device>`, or null when something other than korsa wrote the file. */
  by: string | null;
  /** The facts and log entries of a memory file. Null for a file that is compared line by line. */
  entries: EntryChange[] | null;
  /** Whether lines changed that `entries` does not show, such as a title or a fact edited by hand. */
  hasMore: boolean;
  /** Whether both versions are text, so that they can be compared. */
  isText: boolean;
  /** Whether the earlier version can be put back. Memory is corrected with new entries instead. */
  canUndo: boolean;
}

const seenFile = (ctx: HistoryContext) => path.join(vaultHistoryDir(ctx), SEEN_FILE);

/** The dashboard asks with every page, so what did not change on disk is not read again. A fresh file can change once more within the same time stamp. */
const SETTLED_MS = 2000;
const isSettled = (mtimeMs: number) => Date.now() - mtimeMs > SETTLED_MS;
let lastSeen: { version: string; seen: Seen } | undefined;
let lastFiles = new Map<string, { version: string; file: SeenFile }>();

function loadSeen(ctx: HistoryContext): Seen | null {
  const file = seenFile(ctx);
  try {
    const { mtimeMs, size } = fs.statSync(file);
    const version = `${file} ${mtimeMs} ${size}`;
    if (lastSeen?.version === version) return lastSeen.seen;
    const { at, files } = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Seen>;
    if (typeof at !== 'string' || !files) return null;
    lastSeen = isSettled(mtimeMs) ? { version, seen: { at, files } } : undefined;
    return { at, files };
  } catch {
    // None yet, or a damaged one. The comparison then starts from now.
    return null;
  }
}

function currentFiles(ctx: HistoryContext): Map<string, SeenFile & { updatedAt: string }> {
  const files = new Map<string, SeenFile & { updatedAt: string }>();
  const kept: typeof lastFiles = new Map();
  for (const { relPath, bytes, updatedAt } of listPlaneAFiles(ctx.vaultDir)) {
    if (isDerivedCatalogRelPath(relPath)) continue;
    const abs = path.join(ctx.vaultDir, relPath);
    const version = `${bytes} ${updatedAt}`;
    let known = lastFiles.get(abs);
    if (known?.version !== version) {
      // An agent can remove a file while the list is read.
      if (!fs.existsSync(abs)) continue;
      const content = fs.readFileSync(abs);
      const text = bytes <= MAX_DOC_BYTES ? textOf(relPath, content) : null;
      known = { version, file: { sha256: contentHash(relPath, content), ...(text === null ? {} : { text }) } };
    }
    if (isSettled(Date.parse(updatedAt))) kept.set(abs, known);
    files.set(relPath, { ...known.file, updatedAt });
  }
  lastFiles = kept;
  return files;
}

const isTopic = (relPath: string) => /\/topics\/[^/]+\.md$/.test(relPath);
const isLog = (relPath: string) => /\/recall\/[^/]+\.jsonl$/.test(relPath);

function topicEntries(text: string | undefined): TopicEntry[] {
  return text === undefined ? [] : parseTopicBody(text).entries;
}

/** The changes of a memory file, each with the line it stands in. */
type Found = Array<EntryChange & { line: string }>;

function topicChanges(before: string | undefined, after: string | undefined): Found {
  const [old, now] = [topicEntries(before), topicEntries(after)];
  const known = new Map([...old, ...now].map((e) => [e.id, e]));
  const [oldIds, nowIds] = [new Set(old.map((e) => e.id)), new Set(now.map((e) => e.id))];
  const replaced = supersededIds([...old, ...now]);
  const added = now.filter((e) => !oldIds.has(e.id)).map((e): Found[number] => ({
    kind: e.retracts ? 'retracted' : e.supersedes.length > 0 ? 'corrected' : 'added',
    text: e.text, before: e.supersedes.flatMap((id) => known.get(id)?.text ?? []), by: e.by, at: e.timestamp, line: e.rawLine,
  }));
  // Tidying a topic removes only facts that others replaced, which changes nothing an agent reads.
  const removed = old.filter((e) => !nowIds.has(e.id) && !replaced.has(e.id) && !e.retracts)
    .map((e): Found[number] => ({ kind: 'removed', text: e.text, before: [], by: e.by, at: e.timestamp, line: e.rawLine }));
  return [...added, ...removed].sort((a, b) => compareAscii(b.at, a.at));
}

function logEntries(text: string | undefined): Map<string, Found[number]> {
  const found = new Map<string, Found[number]>();
  for (const line of (text ?? '').split('\n')) {
    try {
      const e = JSON.parse(line) as Record<string, unknown>;
      if (typeof e.id === 'string' && typeof e.text === 'string') {
        found.set(e.id, { kind: 'added', text: e.text, before: [], by: `${String(e.harness ?? '')}:${String(e.device ?? '')}`, at: String(e.timestamp ?? ''), line });
      }
    } catch {
      // An empty or broken line is no entry.
    }
  }
  return found;
}

function logChanges(before: string | undefined, after: string | undefined): Found {
  const [old, now] = [logEntries(before), logEntries(after)];
  return [
    ...[...now].filter(([id]) => !old.has(id)).map(([, e]) => e),
    ...[...old].filter(([id]) => !now.has(id)).map(([, e]): Found[number] => ({ ...e, kind: 'removed' })),
  ].sort((a, b) => compareAscii(b.at, a.at));
}

/** Whether a line differs that no entry accounts for. The date in the settings of a topic moves with every new fact. */
function hasOtherLines(before: string, after: string, found: Found): boolean {
  const shown = new Set(found.map((e) => e.line));
  const [old, now] = [before, after].map((text) => new Set(text.split('\n').map((l) => l.trim())));
  const differs = [...old].filter((l) => !now.has(l)).concat([...now].filter((l) => !old.has(l)));
  return differs.some((line) => line && !shown.has(line) && !/^updated: /.test(line));
}

/** The author that a decision or handoff names in its own settings, for files that arrived from another device. */
function namedAuthor(relPath: string, text: string | undefined): string | null {
  if (text === undefined || !/\/(?:decisions|working)\/[^/]+\.md$/.test(relPath)) return null;
  const { data } = parseFrontmatter(text);
  if (typeof data.by === 'string') return data.by;
  return typeof data.harness === 'string' && typeof data.device === 'string' ? `${data.harness}:${data.device}` : null;
}

export interface ChangeList {
  /** When the person last looked. */
  since: string;
  changes: VaultChange[];
}

/** Every difference to what the person last saw, newest first. The first call takes the vault as it is for seen. */
export function listChanges(ctx: HistoryContext): ChangeList {
  const now = currentFiles(ctx);
  const seen = loadSeen(ctx);
  if (!seen) {
    const at = new Date().toISOString();
    saveSeen(ctx, at, now);
    return { since: at, changes: [] };
  }
  const writerOf = writerLookup(ctx);
  const changes: VaultChange[] = [];
  for (const relPath of new Set([...now.keys(), ...Object.keys(seen.files)])) {
    const [before, after] = [seen.files[relPath] as SeenFile | undefined, now.get(relPath)];
    if (before?.sha256 === after?.sha256) continue;
    const writer = writerOf(relPath, after?.sha256 ?? '');
    const isText = (!before || before.text !== undefined) && (!after || after.text !== undefined);
    const found = !isText ? [] : isTopic(relPath) ? topicChanges(before?.text, after?.text) : isLog(relPath) ? logChanges(before?.text, after?.text) : [];
    // Without a changed fact, such as after tidying a topic, the lines tell what happened.
    const listed = found.length > 0 ? found.map(({ line: _line, ...entry }) => entry) : null;
    changes.push({
      path: relPath,
      state: !before ? 'added' : !after ? 'deleted' : 'changed',
      sha256: after?.sha256 ?? '',
      at: listed?.[0].at ?? writer?.at ?? after?.updatedAt ?? null,
      // The author in the file wrote its first version, and not an edit that came later.
      by: writer?.by ?? (before ? null : namedAuthor(relPath, after?.text)),
      entries: listed,
      hasMore: listed !== null && before !== undefined && after !== undefined && hasOtherLines(before.text!, after.text!, found),
      isText,
      canUndo: isText && !isMemoryRelPath(relPath),
    });
  }
  return { since: seen.at, changes: changes.sort((a, b) => compareAscii(b.at ?? '', a.at ?? '') || compareAscii(a.path, b.path)) };
}

function saveSeen(ctx: HistoryContext, at: string, files: ReadonlyMap<string, SeenFile>): void {
  const seen: Seen = { at, files: Object.fromEntries([...files].map(([p, { sha256: hash, text }]) => [p, { sha256: hash, text }])) };
  atomicWriteFileSync(seenFile(ctx), `${JSON.stringify(seen)}\n`, 0o600);
}

/** Marks files as seen in the version the person looked at. One that changed again since then stays in the list. */
export function markSeen(ctx: HistoryContext, looked: ReadonlyMap<string, string>): ChangeList {
  return withVaultLock(ctx.vaultDir, () => {
    const seen = loadSeen(ctx);
    if (!seen) return listChanges(ctx);
    const now = currentFiles(ctx);
    const files = new Map(Object.entries(seen.files));
    for (const [relPath, hash] of looked) {
      const current = now.get(relPath);
      if ((current?.sha256 ?? '') !== hash) continue;
      if (current) files.set(relPath, current);
      else files.delete(relPath);
    }
    saveSeen(ctx, seen.at, files);
    const left = listChanges(ctx);
    if (left.changes.length > 0) return left;
    const at = new Date().toISOString();
    saveSeen(ctx, at, files);
    return { since: at, changes: [] };
  });
}

/** Both versions of one changed file as text. Null for a side that has none. */
export function changedText(ctx: HistoryContext, relPath: string): { before: string | null; after: string | null } {
  return { before: loadSeen(ctx)?.files[relPath]?.text ?? null, after: currentFiles(ctx).get(relPath)?.text ?? null };
}

/** Puts back the version the person last saw. `sha256` is the one they decided on. */
export async function undoChange(ctx: VaultWriteContext, relPath: string, hash: string): Promise<void> {
  // Read first: changeVaultFiles refuses the undo when anyone writes after this.
  const bytes = readVaultBytes(ctx.vaultDir, relPath);
  const change = listChanges(ctx).changes.find((c) => c.path === relPath);
  if (!change) throw new VaultDocError('not-found', `"${relPath}" has no change to undo`);
  if (!change.canUndo) throw new VaultDocError('read-only', `"${relPath}" cannot be undone here. Correct or take back a fact on the Memory page instead`);
  if (change.sha256 !== hash || (bytes ? contentHash(relPath, bytes) : '') !== hash) throw new VaultDocError('stale', `"${relPath}" changed again since the list was shown`);
  const before = changedText(ctx, relPath).before;
  const updates = new Map<string, string | null>([[relPath, before]]);
  if (before === null && itemOf(relPath)?.kind === 'skill') {
    const seenFiles = loadSeen(ctx)?.files ?? {};
    for (const p of filesOf(ctx.vaultDir, relPath)) {
      if (p !== relPath && !seenFiles[p]) updates.set(p, null);
    }
  }
  await changeVaultFiles(ctx, updates, { relPath, sha256: bytes && sha256(bytes) });
}
