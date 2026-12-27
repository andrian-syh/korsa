import fs from 'node:fs';
import { parse as parseToml } from 'smol-toml';
import { normalizeLf } from './frontmatter.js';
import { absTargetPath, isOutOfReach, lockKeyForWrite, sha256 } from './fs-atomic.js';
import { compareAscii } from './sort.js';
import { renderToml } from './toml.js';
import type { CompileScope, Diagnostic, KorsaLockFile, ManagedEntry, OwnedValue, PlannedWrite } from './types.js';

type Doc = Record<string, unknown>;

export const isDoc = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Hash that ignores key order, because TOML and JSON writers may reorder keys. */
function valueSha(value: unknown): string {
  return sha256(
    JSON.stringify(value, (_key, v: unknown) =>
      isDoc(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => compareAscii(a, b))) : v,
    ),
  );
}

export function ownedKeys(parent: readonly string[], values: Doc): OwnedValue[] {
  return Object.entries(values).map(([key, value]) => ({ at: [...parent, key], value }));
}

const isToml = (file: string) => file.endsWith('.toml');

function parseDoc(raw: string, file: string): Doc {
  const doc: unknown = isToml(file) ? parseToml(normalizeLf(raw)) : JSON.parse(normalizeLf(raw));
  if (!isDoc(doc)) throw new Error('expected an object');
  return doc;
}

const renderDoc = (doc: Doc, file: string) => (isToml(file) ? renderToml(doc) : `${JSON.stringify(doc, null, 2)}\n`);

function parentOf(doc: Doc, at: readonly string[]): Doc | undefined {
  let node: unknown = doc;
  for (const key of at.slice(0, -1)) {
    if (!isDoc(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return isDoc(node) && Object.hasOwn(node, at[at.length - 1]) ? node : undefined;
}

function holds(doc: Doc, entry: ManagedEntry): boolean {
  const value = parentOf(doc, entry.at)?.[entry.at[entry.at.length - 1]];
  if (value === undefined) return false;
  return entry.item ? Array.isArray(value) && value.some((v) => valueSha(v) === entry.sha256) : valueSha(value) === entry.sha256;
}

/** Removes one entry. A value the user changed since the last sync no longer matches and stays. */
function remove(doc: Doc, entry: ManagedEntry): boolean {
  if (!holds(doc, entry)) return false;
  const parent = parentOf(doc, entry.at)!;
  const key = entry.at[entry.at.length - 1];
  const rest = entry.item ? (parent[key] as unknown[]).filter((v) => valueSha(v) !== entry.sha256) : [];
  if (rest.length > 0) parent[key] = rest;
  else delete parent[key];
  return true;
}

const slotOf = (e: ManagedEntry) => JSON.stringify(e.item ? [e.at, e.sha256] : e.at);

/**
 * Drops hooks, MCP servers, and other values that Korsa merged into user-owned files on an earlier
 * sync but the vault no longer declares, and records which merged values Korsa owns now.
 */
export function reconcileMergedWrites(
  writes: readonly PlannedWrite[],
  lock: KorsaLockFile,
  options: { workspaceDir: string; scope: CompileScope; activeHarnesses?: readonly string[]; homeDir?: string },
): { writes: PlannedWrite[]; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const planned = new Set<string>();

  const reconciled = writes.map((write) => {
    const key = lockKeyForWrite(write);
    planned.add(key);
    if (!write.owned) return write;
    const kept = diagnostics.length;

    const previous = lock.entries[key];
    const abs = absTargetPath(options.workspaceDir, write, options.homeDir);
    const onDisk = fs.existsSync(abs) ? parseDoc(fs.readFileSync(abs, 'utf8'), abs) : {};
    const previousSlots = new Set((previous?.managed ?? []).map(slotOf));
    // Early locks did not record ownership, so trust that Korsa wrote its current values.
    const legacyLock = previous?.merged === true && previous.managed === undefined;
    const declared = write.owned.map(({ at, value, item }): ManagedEntry => ({
      at,
      sha256: valueSha(value),
      ...(item ? { item } : {}),
    }));
    const doc = parseDoc(String(write.content), abs);
    // A value the user already had under the same name stays theirs, whether it is the same or not.
    const managed = declared.filter((e) => {
      if (legacyLock || previousSlots.has(slotOf(e))) return true;
      if (holds(onDisk, e)) return false;
      const theirs = e.item ? undefined : parentOf(onDisk, e.at);
      if (!theirs) return true;
      const name = e.at[e.at.length - 1];
      parentOf(doc, e.at)![name] = theirs[name];
      diagnostics.push({
        severity: 'warn',
        code: 'MERGE_USER_ENTRY_KEPT',
        path: key,
        message: `"${e.at.join('.')}" in "${key}" is your own entry and differs from the vault, so Korsa left it alone. Remove it there to use the one from the vault, or rename one of them.`,
      });
      return false;
    });

    const declaredSlots = new Set(declared.map(slotOf));
    const stale = (previous?.managed ?? []).filter((e) => !declaredSlots.has(slotOf(e)));
    const removed = stale.filter((e) => remove(doc, e));
    const changed = removed.length > 0 || diagnostics.length > kept;
    return { ...write, managed, ...(changed ? { content: renderDoc(doc, abs) } : {}) };
  });

  // Files no adapter merges into any more still hold what Korsa added earlier.
  for (const [key, entry] of Object.entries(lock.entries)) {
    if (planned.has(key)) continue;
    if (options.activeHarnesses && !options.activeHarnesses.includes(entry.harness)) continue;
    if (isOutOfReach(key, options.scope, options.homeDir)) {
      if (fs.existsSync(key)) {
        diagnostics.push({
          severity: 'info',
          code: 'GLOBAL_FILE_LEFT',
          path: key,
          message: `"${key}" is from an earlier global sync and lies outside the current agent folders, so korsa left it alone. Delete it when no agent uses it any more.`,
        });
      }
      continue;
    }
    if (!entry.managed?.length) continue;
    const write: PlannedWrite = {
      path: key,
      scope: options.scope,
      harness: entry.harness,
      kind: 'config',
      content: '',
      mergeStrategy: isToml(key) ? 'toml-merge' : 'json-merge',
      managed: [],
    };
    const abs = absTargetPath(options.workspaceDir, write, options.homeDir);
    if (!fs.existsSync(abs)) continue;
    try {
      const doc = parseDoc(fs.readFileSync(abs, 'utf8'), abs);
      const removed = entry.managed.filter((e) => remove(doc, e));
      if (removed.length > 0) reconciled.push({ ...write, content: renderDoc(doc, abs) });
    } catch {
      diagnostics.push({
        severity: 'error',
        code: 'MERGED_FILE_PARSE',
        path: key,
        message: `Could not parse "${key}" to remove entries Korsa added earlier; fix its syntax and sync again.`,
      });
    }
  }
  return { writes: reconciled, diagnostics };
}
