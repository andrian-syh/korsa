// Plane B local recall telemetry: counts queries, returned tokens, and repeated zero-hit searches per vault.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, sha256 } from './fs-atomic.js';
import { assertNoSymlinkEscape, resolvePlaneBPaths } from './paths.js';
import { findSecrets, redactPrivate } from './secrets.js';
import { compareAscii } from './sort.js';

const MAX_STAT_BYTES = 256 * 1024;
const MAX_QUERY_CHARS = 80;
const TOP_BLIND_SPOTS = 5;

export interface RecallStatEntry {
  ts: string;
  project: string;
  harness: string;
  query: string;
  hits: number;
  tokens: number;
}

export interface RecallStatsSummary {
  searches: number;
  zeroHits: number;
  avgTokens: number;
  blindSpots: Array<{ query: string; count: number }>;
}

/** Per-vault Plane B stats file, keyed like `vaultHistoryDir` so vault renames never collide. */
export function recallStatsPath(vaultDir: string, homeDir?: string): string {
  const root = path.resolve(vaultDir);
  const key = sha256(process.platform === 'win32' ? root.toLowerCase() : root).slice(0, 24);
  return path.join(resolvePlaneBPaths({ homeDir }).logsDir, `recall-${key}.jsonl`);
}

function sanitizeQuery(raw: string): string {
  const cleaned = redactPrivate(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (findSecrets(cleaned).length > 0) return '[redacted]';
  return cleaned.length > MAX_QUERY_CHARS ? cleaned.slice(0, MAX_QUERY_CHARS) : cleaned;
}

/** Appends one best-effort recall telemetry line in Plane B (`0o600`, capped at 256 KiB). */
export function recordRecallStat(options: {
  vaultDir: string;
  homeDir?: string;
  project: string;
  harness: string;
  query: string;
  hits: number;
  tokens: number;
  timestamp?: string;
}): void {
  try {
    const query = sanitizeQuery(options.query);
    if (!query) return;
    const logsDir = resolvePlaneBPaths({ homeDir: options.homeDir }).logsDir;
    const fileAbs = recallStatsPath(options.vaultDir, options.homeDir);
    fs.mkdirSync(logsDir, { recursive: true });
    assertNoSymlinkEscape(logsDir, fileAbs, 'recall stats');
    if (fs.lstatSync(fileAbs, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Symlink rejected at "${fileAbs}" (zero-symlink policy)`);
    }
    const entry: RecallStatEntry = {
      ts: options.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      project: options.project,
      harness: options.harness,
      query,
      hits: Math.max(0, Math.floor(options.hits)),
      tokens: Math.max(0, Math.floor(options.tokens)),
    };
    const existing = fs.existsSync(fileAbs) ? fs.readFileSync(fileAbs, 'utf8') : '';
    const line = `${JSON.stringify(entry)}\n`;
    const sep = existing && !existing.endsWith('\n') ? '\n' : '';
    const combined = `${existing}${sep}${line}`;
    if (Buffer.byteLength(combined, 'utf8') > MAX_STAT_BYTES) {
      const lines = combined.split('\n').filter(Boolean);
      const half = `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`;
      atomicWriteFileSync(fileAbs, half, 0o600);
      return;
    }
    fs.appendFileSync(fileAbs, `${sep}${line}`, { mode: 0o600 });
  } catch {
    // Telemetry is best-effort and must never fail recall.
  }
}

export function readRecallStats(options: {
  vaultDir: string;
  homeDir?: string;
  project?: string;
}): RecallStatsSummary {
  const logsDir = resolvePlaneBPaths({ homeDir: options.homeDir }).logsDir;
  const fileAbs = recallStatsPath(options.vaultDir, options.homeDir);
  if (!fs.existsSync(fileAbs)) {
    return { searches: 0, zeroHits: 0, avgTokens: 0, blindSpots: [] };
  }
  assertNoSymlinkEscape(logsDir, fileAbs, 'recall stats');
  if (fs.lstatSync(fileAbs).isSymbolicLink()) {
    throw new Error(`Symlink rejected at "${fileAbs}" (zero-symlink policy)`);
  }
  const raw = fs.readFileSync(fileAbs, 'utf8');
  let searches = 0;
  let zeroHits = 0;
  let totalTokens = 0;
  const missedCounts = new Map<string, number>();

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Partial<RecallStatEntry>;
    try {
      parsed = JSON.parse(trimmed) as Partial<RecallStatEntry>;
    } catch {
      continue;
    }
    if (options.project && parsed.project !== options.project) continue;
    searches += 1;
    const hits = typeof parsed.hits === 'number' ? parsed.hits : 0;
    const tokens = typeof parsed.tokens === 'number' ? parsed.tokens : 0;
    totalTokens += tokens;
    if (hits === 0) {
      zeroHits += 1;
      const q = typeof parsed.query === 'string' ? parsed.query.trim() : '';
      if (q && q !== '[redacted]') {
        missedCounts.set(q, (missedCounts.get(q) ?? 0) + 1);
      }
    }
  }

  const blindSpots = [...missedCounts.entries()]
    .map(([query, count]) => ({ query, count }))
    .sort((a, b) => b.count - a.count || compareAscii(a.query, b.query))
    .slice(0, TOP_BLIND_SPOTS);

  return {
    searches,
    zeroHits,
    avgTokens: searches > 0 ? Math.round(totalTokens / searches) : 0,
    blindSpots,
  };
}
