import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { clip, formatMarkdownWithFrontmatter, normalizeLf, parseFrontmatter } from './frontmatter.js';
import { atomicWriteFileSync } from './fs-atomic.js';
import { keepVersions } from './history.js';
import { assertNoSymlinkEscape, toPosixRelPath, validateKebabSlug, validatePortableSegment } from './paths.js';
import { isTextFile, listProjects } from './plane-a.js';
import { assertNoSecrets, redactPrivate } from './secrets.js';
import { compareAscii } from './sort.js';
import { withVaultLock } from './vault-lock.js';
import { noteWriter } from './writers.js';

export const SIMILAR_ENTRY_THRESHOLD = 0.6;
/** The summary of a topic that nobody described. It says nothing a search could use. */
export const defaultSummary = (slug: string) => `Reference facts for ${slug}.`;
export const DECISION_FILE_RE = /^(\d{4})-([a-z0-9]+(?:-[a-z0-9]+)*)$/;

const TOPIC_LINE_RE =
  /^- \[id:([a-f0-9]{6})\]\[ts:([^\]]+)\]\[by:([^\]]+)\](?:\[(supersedes|retracts):([a-f0-9]{6}(?:,[a-f0-9]{6})*)\])?\s+(.+)$/;

export interface TopicEntry {
  id: string;
  timestamp: string;
  by: string;
  supersedes: string[];
  /** Takes the superseded facts back without a new one. `text` is the reason, and agents never see it as a fact. */
  retracts: boolean;
  text: string;
  rawLine: string;
}

export interface MemoryTopicDoc {
  slug: string;
  title: string;
  status: string;
  updated: string;
  tags: string[];
  aliases: string[];
  summary: string;
  entries: TopicEntry[];
  idCollisions: string[];
  /** Lines that are not entries, such as a fact typed by hand. No agent sees them. */
  unreadLines: number;
  /** Plain Markdown list bullets (`- ` or `* `) that `normalizeTopic` turns into facts or drops as duplicates. */
  normalizableLines: number;
  relPath: string;
  sourcePath: string;
  scope: 'project' | 'shared';
}

export interface MemoryDecisionDoc {
  id: string;
  title: string;
  status: string;
  date: string;
  tags: string[];
  aliases: string[];
  summary: string;
  supersedes: string[];
  body: string;
  relPath: string;
  sourcePath: string;
  scope: 'project' | 'shared';
}

export interface MemoryWorkingDoc {
  device: string;
  harness: string;
  branch: string;
  updatedAt: string;
  status: string;
  summary: string;
  body: string;
  relPath: string;
  sourcePath: string;
}

export interface MemoryRecallEntry {
  id: string;
  timestamp: string;
  device: string;
  harness: string;
  branch?: string;
  kind: 'fact' | 'gotcha' | 'decision' | 'todo';
  topics: string[];
  text: string;
  relPath: string;
}

export interface LoadedProjectMemory {
  vaultDir: string;
  project: string;
  topics: MemoryTopicDoc[];
  decisions: MemoryDecisionDoc[];
  working: MemoryWorkingDoc[];
  recall: MemoryRecallEntry[];
  sourceHash: string;
}

export function computeEntryId(text: string): string {
  const normalized = text.trim().replace(/\s+/g, ' ');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 6);
}

export function supersededIds(entries: ReadonlyArray<{ supersedes: readonly string[] }>): Set<string> {
  const out = new Set<string>();
  for (const e of entries) {
    for (const s of e.supersedes) out.add(s);
  }
  return out;
}

/** The facts that hold now: neither replaced nor taken back. */
export function liveEntries(entries: readonly TopicEntry[]): TopicEntry[] {
  const replaced = supersededIds(entries);
  return entries.filter((e) => !replaced.has(e.id) && !e.retracts);
}

/**
 * What holds now in place of the item `id`, by following each replacement of a replacement. `null` when it was
 * taken back, and an empty list when nothing replaced it.
 */
export function replacementsOf<T extends { id: string; supersedes: readonly string[]; retracts?: boolean }>(id: string, items: readonly T[], live: readonly T[]): T[] | null {
  const seen = new Set<T>();
  const found: T[] = [];
  const queue = [id];
  for (const old of queue) {
    for (const item of items) {
      if (seen.has(item) || !item.supersedes.includes(old)) continue;
      seen.add(item);
      if (item.retracts) return null;
      if (live.includes(item)) found.push(item);
      else queue.push(item.id);
    }
  }
  return found;
}

/** The decisions that hold now. A later decision can name the one it replaces. */
export function liveDecisions(decisions: readonly MemoryDecisionDoc[]): MemoryDecisionDoc[] {
  // Two devices can give a project decision and a shared one the same id. The one beside the new decision is meant.
  const replaced = new Set(decisions.flatMap((d) => d.supersedes.map((id) => {
    const named = decisions.filter((other) => other.id === id);
    return named.find((other) => other.scope === d.scope) ?? named[0];
  })));
  return decisions.filter((d) => !replaced.has(d) && d.status !== 'deprecated' && !d.status.startsWith('superseded'));
}

const wordSet = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]{2,}/gu) ?? []);

export function findSimilarEntry(
  entries: readonly TopicEntry[],
  text: string,
  ignoreIds: ReadonlySet<string> = new Set(),
): { id: string; score: number } | undefined {
  const words = wordSet(text);
  if (words.size === 0) return undefined;
  let best: { id: string; score: number } | undefined;
  for (const entry of liveEntries(entries)) {
    if (ignoreIds.has(entry.id)) continue;
    const other = wordSet(entry.text);
    let shared = 0;
    for (const w of words) if (other.has(w)) shared += 1;
    const union = words.size + other.size - shared;
    const score = union > 0 ? shared / union : 0;
    if (score >= SIMILAR_ENTRY_THRESHOLD && (!best || score > best.score)) {
      best = { id: entry.id, score };
    }
  }
  return best;
}

function countUnparsedTopicLines(body: string): number {
  let count = 0;
  for (const rawLine of body.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!TOPIC_LINE_RE.test(trimmed)) count += 1;
  }
  return count;
}

const RULE_LINE_RE = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
/** A code block can also start on the line of a list item. */
const FENCE_RE = /^\s*(?:[-*+]\s+)?(`{3,}|~{3,})(.*)$/;

/** Whether a comment is still open at the end of the line. */
const opensComment = (text: string) => text.lastIndexOf('<!--') > text.lastIndexOf('-->');

interface TopicBullet {
  text: string;
  id: string;
  /** `skip` stays as it is: its id was replaced or taken back, or belongs to another fact. */
  action: 'add' | 'duplicate' | 'skip';
}

/**
 * The plain bullets of a topic that hold one whole fact, by line number. Bullets that depend on the lines around
 * them stay out: those in a code block, a comment, or private text of several lines, nested ones, and those with
 * nested or wrapped lines.
 */
function plainTopicBullets(body: string, entries: readonly TopicEntry[]): Map<number, TopicBullet> {
  const texts = new Map(entries.map((e) => [e.id, e.text]));
  const replaced = supersededIds(entries);
  const bullets = new Map<number, TopicBullet>();
  const lines = body.split('\n');
  /** Whether a line ends the code block or comment it stands in. Undefined outside of both. */
  let ends: ((line: string) => boolean) | undefined;
  let privateDepth = 0;
  lines.forEach((line, i) => {
    const wasPrivate = privateDepth > 0;
    for (const [tag] of line.matchAll(/<\/?private>/gi)) privateDepth = Math.max(0, privateDepth + (tag[1] === '/' ? -1 : 1));
    if (ends) {
      if (ends(line)) ends = undefined;
      return;
    }
    const [, marks = '', info = ''] = FENCE_RE.exec(line) ?? [];
    if (marks && !(marks.startsWith('`') && info.includes('`'))) {
      // A closing fence stands at most three columns further in than the opening one.
      const closing = new RegExp(`^\\s{0,${line.indexOf(marks) + 3}}${marks[0]}{${marks.length},}\\s*$`);
      ends = (l) => closing.test(l);
      return;
    }
    if (opensComment(line.replace(/`[^`]+`/g, ''))) {
      ends = (l) => l.includes('-->') && !opensComment(l);
      return;
    }
    if (wasPrivate || privateDepth > 0) return;
    if (!/^[-*]\s+\S/.test(line) || /^[-*]\s+\[id:/i.test(line) || RULE_LINE_RE.test(line)) return;
    const next = lines[i + 1] ?? '';
    const wraps = next.trim() !== '' && !/^(?:[-*+]\s|#|`{3}|~{3}|<!--)/.test(next) && !RULE_LINE_RE.test(next);
    let below = i + 1;
    while (below < lines.length && !lines[below].trim()) below += 1;
    if (wraps || /^\s/.test(lines[below] ?? '')) return;
    const text = redactPrivate(line.replace(/^[-*]\s+/, '')).replace(/\s+/g, ' ').trim();
    // Nothing is left to index.
    if (text === '[REDACTED]') return;
    const id = computeEntryId(text);
    // Two bullets that differ only in their private text are not the same one.
    const isSame = texts.get(id) === text && !text.includes('[REDACTED]');
    const action = replaced.has(id) ? 'skip' : !texts.has(id) ? 'add' : isSame ? 'duplicate' : 'skip';
    if (action === 'add') texts.set(id, text);
    bullets.set(i, { text, id, action });
  });
  return bullets;
}

export function parseTopicBody(body: string): { entries: TopicEntry[]; idCollisions: string[] } {
  const byId = new Map<string, TopicEntry>();
  const collisions = new Set<string>();
  for (const rawLine of body.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m = TOPIC_LINE_RE.exec(trimmed);
    if (!m) continue;
    const [, id, timestamp, by, relation, relatedIds, text] = m;
    const cleanText = text.trim();
    const prev = byId.get(id);
    if (prev) {
      if (prev.text !== cleanText) collisions.add(id);
    } else {
      byId.set(id, {
        id,
        timestamp,
        by,
        supersedes: relatedIds ? relatedIds.split(',') : [],
        retracts: relation === 'retracts',
        text: cleanText,
        rawLine: trimmed,
      });
    }
  }
  const entries = [...byId.values()].sort(
    (a, b) => compareAscii(a.timestamp, b.timestamp) || compareAscii(a.id, b.id),
  );
  return { entries, idCollisions: [...collisions].sort(compareAscii) };
}

function renderTopicLine(entry: Omit<TopicEntry, 'rawLine'>): string {
  const supTag = entry.supersedes.length > 0 ? `[${entry.retracts ? 'retracts' : 'supersedes'}:${entry.supersedes.join(',')}]` : '';
  return `- [id:${entry.id}][ts:${entry.timestamp}][by:${entry.by}]${supTag} ${entry.text}`;
}

/** Every id that `id` replaces directly or through entries it replaced, nearest first. */
function transitiveSupersedes(id: string, entries: readonly TopicEntry[]): string[] {
  const direct = new Map(entries.map((e) => [e.id, e.supersedes]));
  const out = new Set<string>(direct.get(id));
  for (const next of out) {
    for (const s of direct.get(next) ?? []) if (s !== id) out.add(s);
  }
  return [...out];
}

function toStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : [];
}

function listMarkdownFiles(dirAbs: string, vaultDir: string): string[] {
  if (!fs.existsSync(dirAbs)) return [];
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) throw new Error(`Symlink rejected in vault: "${path.join(dirAbs, e.name)}"`);
    if (e.name === '.gitkeep') continue;
    validatePortableSegment(e.name, dirAbs);
    if (e.isFile() && e.name.endsWith('.md')) {
      const full = path.join(dirAbs, e.name);
      assertNoSymlinkEscape(vaultDir, full, e.name);
      files.push(full);
    }
  }
  return files.sort((a, b) => compareAscii(path.basename(a), path.basename(b)));
}

const SUMMARY_CHARS = 160;

/** The start of a long text, cut between two words. */
function shorten(text: string): string {
  if (text.length <= SUMMARY_CHARS) return text;
  const start = clip(text, SUMMARY_CHARS - 1);
  return `${start.slice(0, Math.max(start.lastIndexOf(' '), SUMMARY_CHARS / 2)).trimEnd()}…`;
}

function extractWorkingSummary(body: string): string {
  const lines = body.split('\n').map((l) => l.trim());
  let inObjective = false;
  for (const line of lines) {
    if (!line) continue;
    if (/^##\s+(?:Current Objective|Active Goal)\b/i.test(line)) {
      inObjective = true;
      continue;
    }
    if (line.startsWith('#')) {
      if (inObjective) break;
      continue;
    }
    if (inObjective) return shorten(line.replace(/^[-*]\s+/, ''));
  }
  const fallback = lines.find((l) => l && !l.startsWith('#'));
  return shorten((fallback ?? 'No active summary').replace(/^[-*]\s+/, ''));
}

export function loadProjectMemory(vaultDir: string, project: string): LoadedProjectMemory {
  const resolvedVault = path.resolve(vaultDir);
  validateKebabSlug(project, 'project');
  const hashInputs: Array<{ relPath: string; content: string }> = [];

  const topics: MemoryTopicDoc[] = [];
  const loadTopics = (dirAbs: string, scope: 'project' | 'shared') => {
    for (const fileAbs of listMarkdownFiles(dirAbs, resolvedVault)) {
      const slug = validateKebabSlug(path.basename(fileAbs, '.md'), 'topic slug');
      const relPath = toPosixRelPath(path.relative(resolvedVault, fileAbs));
      const raw = normalizeLf(fs.readFileSync(fileAbs, 'utf8'));
      assertNoSecrets(raw, relPath);
      const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });
      const { entries, idCollisions } = parseTopicBody(body);
      const status = typeof data.status === 'string' ? data.status.trim() : 'active';
      hashInputs.push({ relPath, content: raw });
      topics.push({
        slug,
        title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : slug,
        status,
        updated: typeof data.updated === 'string' ? data.updated.trim() : (entries.at(-1)?.timestamp.slice(0, 10) ?? ''),
        tags: toStringList(data.tags),
        aliases: toStringList(data.aliases),
        summary: typeof data.summary === 'string' ? data.summary.replace(/\s+/g, ' ').trim() : '',
        entries,
        idCollisions,
        unreadLines: countUnparsedTopicLines(body),
        normalizableLines: status === 'active' ? [...plainTopicBullets(body, entries).values()].filter((b) => b.action !== 'skip').length : 0,
        relPath,
        sourcePath: fileAbs,
        scope,
      });
    }
  };
  loadTopics(path.join(resolvedVault, 'projects', project, 'topics'), 'project');
  loadTopics(path.join(resolvedVault, 'shared', 'topics'), 'shared');
  topics.sort((a, b) => compareAscii(a.slug, b.slug) || compareAscii(a.scope, b.scope));

  const decisions: MemoryDecisionDoc[] = [];
  const loadDecisions = (dirAbs: string, scope: 'project' | 'shared') => {
    for (const fileAbs of listMarkdownFiles(dirAbs, resolvedVault)) {
      const stem = path.basename(fileAbs, '.md');
      if (!DECISION_FILE_RE.test(stem)) {
        throw new Error(`Invalid decision filename "${stem}.md": expected NNNN-<kebab-slug>.md`);
      }
      const relPath = toPosixRelPath(path.relative(resolvedVault, fileAbs));
      const raw = normalizeLf(fs.readFileSync(fileAbs, 'utf8'));
      assertNoSecrets(raw, relPath);
      const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });
      hashInputs.push({ relPath, content: raw });
      decisions.push({
        id: typeof data.id === 'string' && data.id.trim() ? data.id.trim() : stem,
        title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : stem,
        status: typeof data.status === 'string' ? data.status.trim() : 'accepted',
        date: typeof data.date === 'string' ? data.date.trim() : '',
        tags: toStringList(data.tags),
        aliases: toStringList(data.aliases),
        summary: typeof data.summary === 'string' ? data.summary.replace(/\s+/g, ' ').trim() : '',
        supersedes: toStringList(data.supersedes),
        body: body.trim(),
        relPath,
        sourcePath: fileAbs,
        scope,
      });
    }
  };
  loadDecisions(path.join(resolvedVault, 'projects', project, 'decisions'), 'project');
  loadDecisions(path.join(resolvedVault, 'shared', 'decisions'), 'shared');
  decisions.sort((a, b) => compareAscii(a.id, b.id));

  const working: MemoryWorkingDoc[] = [];
  const workingDir = path.join(resolvedVault, 'projects', project, 'working');
  for (const fileAbs of listMarkdownFiles(workingDir, resolvedVault)) {
    const device = validateKebabSlug(path.basename(fileAbs, '.md'), 'working device');
    const relPath = toPosixRelPath(path.relative(resolvedVault, fileAbs));
    const raw = normalizeLf(fs.readFileSync(fileAbs, 'utf8'));
    assertNoSecrets(raw, relPath);
    const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });
    hashInputs.push({ relPath, content: raw });
    working.push({
      device,
      harness: typeof data.harness === 'string' ? data.harness.trim() : 'cli',
      branch: typeof data.branch === 'string' ? data.branch.trim() : 'main',
      updatedAt: typeof data.updated_at === 'string' ? data.updated_at.trim() : '',
      status: typeof data.status === 'string' ? data.status.trim() : 'active',
      summary: extractWorkingSummary(body),
      body: body.trim(),
      relPath,
      sourcePath: fileAbs,
    });
  }
  working.sort((a, b) => {
    const aAct = a.status !== 'completed';
    const bAct = b.status !== 'completed';
    if (aAct !== bAct) return aAct ? -1 : 1;
    return compareAscii(b.updatedAt, a.updatedAt) || compareAscii(a.device, b.device);
  });

  const recall: MemoryRecallEntry[] = [];
  const recallDir = path.join(resolvedVault, 'projects', project, 'recall');
  if (fs.existsSync(recallDir)) {
    const dirEntries = fs.readdirSync(recallDir, { withFileTypes: true });
    const files: string[] = [];
    for (const e of dirEntries) {
      if (e.isSymbolicLink()) {
        throw new Error(`Symlink rejected in vault: "${path.join(recallDir, e.name)}" (zero-symlink policy)`);
      }
      if (e.isFile() && e.name.endsWith('.jsonl')) files.push(e.name);
    }
    files.sort(compareAscii);
    for (const file of files) {
      validatePortableSegment(file, recallDir);
      const fileAbs = path.join(recallDir, file);
      assertNoSymlinkEscape(resolvedVault, fileAbs, file);
      const relPath = toPosixRelPath(path.relative(resolvedVault, fileAbs));
      const raw = normalizeLf(fs.readFileSync(fileAbs, 'utf8'));
      assertNoSecrets(raw, relPath);
      hashInputs.push({ relPath, content: raw });
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Partial<MemoryRecallEntry>;
          if (typeof parsed.text !== 'string' || !parsed.text.trim()) continue;
          recall.push({
            id: typeof parsed.id === 'string' ? parsed.id : computeEntryId(parsed.text),
            timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : '',
            device: typeof parsed.device === 'string' ? parsed.device : 'unknown',
            harness: typeof parsed.harness === 'string' ? parsed.harness : 'cli',
            branch: typeof parsed.branch === 'string' ? parsed.branch : undefined,
            kind: (parsed.kind === 'gotcha' || parsed.kind === 'decision' || parsed.kind === 'todo'
              ? parsed.kind
              : 'fact'),
            topics: toStringList(parsed.topics),
            text: parsed.text.trim(),
            relPath,
          });
        } catch {
          // Skip malformed trailing JSONL line gracefully without crashing recall.
        }
      }
    }
  }
  recall.sort((a, b) => compareAscii(b.timestamp, a.timestamp) || compareAscii(a.id, b.id));

  hashInputs.sort((a, b) => compareAscii(a.relPath, b.relPath));
  const hasher = crypto.createHash('sha256');
  for (const item of hashInputs) {
    hasher.update(`${item.relPath}\0${item.content}\0`, 'utf8');
  }

  return {
    vaultDir: resolvedVault,
    project,
    topics,
    decisions,
    working,
    recall,
    sourceHash: hasher.digest('hex'),
  };
}

/** Every function that writes memory reads the vault first, so all of them take turns with other processes. */
function locked<O extends { vaultDir: string }, R>(write: (options: O) => R): (options: O) => R {
  return (options) => withVaultLock(options.vaultDir, () => write(options));
}

/**
 * ACE anti-collapse itemized append to projects/<project>/topics/<slug>.md (or shared/topics/<slug>.md).
 * Never rewrites existing lines; supports [supersedes:id] corrections and warns on similar entries.
 * With `retract`, the entry takes the superseded facts back and `text` is the reason.
 */
export const addTopicEntry = locked(function addEntry(options: {
  vaultDir: string;
  project: string;
  topic: string;
  text: string;
  actor: string;
  scope?: 'project' | 'shared';
  title?: string;
  summary?: string;
  tags?: string[];
  aliases?: string[];
  supersedes?: string[];
  retract?: boolean;
  timestamp?: string;
}): {
  action: 'appended' | 'unchanged';
  id: string;
  relPath: string;
  similarTo?: { id: string; score: number };
} {
  const slug = validateKebabSlug(options.topic, 'topic');
  const scope = options.scope ?? 'project';
  const cleanText = redactPrivate(normalizeLf(options.text)).replace(/\s+/g, ' ').trim();
  if (!cleanText) throw new Error('Topic entry text cannot be empty');
  assertNoSecrets(cleanText, `topic ${slug}`);

  const supersedes = (options.supersedes ?? []).map((s) => s.trim()).filter(Boolean);
  for (const s of supersedes) {
    if (!/^[a-f0-9]{6}$/.test(s)) throw new Error(`Invalid supersedes id "${s}": expected 6 lowercase hex chars`);
  }

  const retracts = options.retract ?? false;
  if (retracts && supersedes.length === 0) throw new Error('Name the id of each fact to take back');

  const timestamp = options.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  // Two facts can be taken back for the same reason, so the reason alone would not be unique.
  const id = computeEntryId(retracts ? `${supersedes.join(',')} ${cleanText}` : cleanText);
  const safeActor = options.actor.replace(/[\[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || 'user';
  const vaultRoot = path.resolve(options.vaultDir);
  const baseDir = scope === 'shared'
    ? path.join(vaultRoot, 'shared', 'topics')
    : path.join(vaultRoot, 'projects', validateKebabSlug(options.project, 'project'), 'topics');
  const fileAbs = path.join(baseDir, `${slug}.md`);
  const relPath = toPosixRelPath(path.relative(vaultRoot, fileAbs));

  const line = renderTopicLine({ id, timestamp, by: safeActor, supersedes, retracts, text: cleanText });

  const cleanScalar = (v: string) => redactPrivate(normalizeLf(v)).replace(/\s+/g, ' ').trim();
  const names = { tags: options.tags ?? [], aliases: options.aliases ?? [] };

  if (!fs.existsSync(fileAbs)) {
    if (supersedes.length > 0) throw new Error(`Topic "${slug}" does not exist, so it has no fact ${supersedes.join(', ')}`);
    const fm: Record<string, unknown> = {
      id: slug,
      type: 'topic',
      title: options.title?.trim() ? cleanScalar(options.title) : slug,
      status: 'active',
      updated: timestamp.slice(0, 10),
      tags: names.tags.map(cleanScalar).filter(Boolean),
      aliases: names.aliases.map(cleanScalar).filter(Boolean),
      summary: clip(options.summary?.trim() ? cleanScalar(options.summary) : defaultSummary(slug), 160),
    };
    const rendered = formatMarkdownWithFrontmatter(fm, line);
    assertNoSecrets(rendered, relPath);
    assertNoSymlinkEscape(vaultRoot, fileAbs, relPath);
    fs.mkdirSync(baseDir, { recursive: true });
    try {
      fs.writeFileSync(fileAbs, rendered, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      return addEntry(options);
    }
    return { action: 'appended', id, relPath };
  }

  assertNoSymlinkEscape(vaultRoot, fileAbs, relPath);
  const existingRaw = normalizeLf(fs.readFileSync(fileAbs, 'utf8'));
  const { data, body } = parseFrontmatter(existingRaw, { strict: true, label: relPath });
  const { entries } = parseTopicBody(body);
  const status = typeof data.status === 'string' ? data.status.trim() : 'active';
  if (status !== 'active' && !retracts) {
    throw new Error(`Topic "${slug}" has the status "${status}", so no agent would see the fact. Use another topic, or ask the person to set "status: active" in ${relPath}`);
  }
  /** Adds the words this topic does not have yet, and then writes the whole file. A fact alone is only appended. */
  const save = (newLine?: string) => {
    const added = Object.entries(names).flatMap(([field, words]) => {
      const present = toStringList(data[field]);
      const lower = new Set(present.map((w) => w.toLowerCase()));
      const fresh = words.map(cleanScalar).filter((w) => w && !lower.has(w.toLowerCase()) && lower.add(w.toLowerCase()));
      return fresh.length > 0 ? [[field, [...present, ...fresh]] as const] : [];
    });
    if (added.length > 0) {
      const rendered = formatMarkdownWithFrontmatter({ ...data, ...Object.fromEntries(added) }, newLine ? `${body.trimEnd()}\n${newLine}` : body);
      assertNoSecrets(rendered, relPath);
      atomicWriteFileSync(fileAbs, rendered);
    } else if (newLine) {
      fs.appendFileSync(fileAbs, `${existingRaw.endsWith('\n') ? '' : '\n'}${newLine}\n`);
    }
  };

  // A mistyped id would leave the old fact in place beside its correction.
  const replaced = supersededIds(entries);
  const known = new Set([...replaced, ...entries.map((e) => e.id)]);
  const unknown = supersedes.filter((s) => !known.has(s));
  if (unknown.length > 0) throw new Error(`Topic "${slug}" has no fact ${unknown.join(', ')}`);

  const sameId = entries.find((e) => e.id === id);
  if (sameId && sameId.text !== cleanText) {
    throw new Error(`Topic "${slug}" already uses [id:${id}] for a different fact; reword the new text`);
  }
  if (replaced.has(id)) {
    throw new Error(`Topic "${slug}" already superseded this exact text as [id:${id}]; reword it to record it again`);
  }
  if (sameId) {
    if (supersedes.length > 0) {
      throw new Error(`Topic "${slug}" already contains this exact text as [id:${id}]; reword to supersede`);
    }
    save();
    return { action: 'unchanged', id, relPath };
  }

  if (retracts) {
    const gone = supersedes.filter((s) => replaced.has(s));
    if (gone.length > 0) throw new Error(`Topic "${slug}" already replaced or took back ${gone.join(', ')}`);
  }

  const similarTo = retracts ? undefined : findSimilarEntry(entries, cleanText, new Set(supersedes));
  save(line);
  return {
    action: 'appended',
    id,
    relPath,
    ...(similarTo ? { similarTo } : {}),
  };
});

/** Write immutable numbered MADR decision record (0001-<slug>.md). Never overwrites existing ADRs. */
export const createDecision = locked((options: {
  vaultDir: string;
  project: string;
  slug: string;
  title: string;
  summary: string;
  context: string;
  decision: string;
  optionsConsidered?: string[];
  consequences?: string[];
  supersedes?: string[];
  tags?: string[];
  scope?: 'project' | 'shared';
  actor?: string;
  date?: string;
}): { id: string; relPath: string } => {
  const cleanSlug = validateKebabSlug(options.slug, 'decision slug');
  const scope = options.scope ?? 'project';
  const dirAbs = scope === 'shared'
    ? path.join(path.resolve(options.vaultDir), 'shared', 'decisions')
    : path.join(path.resolve(options.vaultDir), 'projects', validateKebabSlug(options.project, 'project'), 'decisions');
  assertNoSymlinkEscape(options.vaultDir, dirAbs, 'decisions');
  fs.mkdirSync(dirAbs, { recursive: true });

  // A mistyped id would leave the old decision in force beside the new one.
  const supersedes = (options.supersedes ?? []).map((s) => s.trim()).filter(Boolean);
  const homes = [dirAbs, path.join(path.resolve(options.vaultDir), 'shared', 'decisions')];
  const unknown = supersedes.filter((s) => !DECISION_FILE_RE.test(s) || !homes.some((dir) => fs.existsSync(path.join(dir, `${s}.md`))));
  if (unknown.length > 0) throw new Error(`There is no decision ${unknown.join(', ')}. Use the full id, such as "0001-storage"`);

  // A project sees its own decisions and the shared ones together, so their numbers must not meet.
  const root = path.resolve(options.vaultDir);
  const seenBy = scope === 'shared' ? listProjects(root) : [options.project];
  const numbered = [path.join(root, 'shared', 'decisions'), ...seenBy.map((name) => path.join(root, 'projects', name, 'decisions'))];
  let maxNum = 0;
  for (const dir of numbered) {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const m = /^(\d{4})-/.exec(name);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
  }
  const id = `${String(maxNum + 1).padStart(4, '0')}-${cleanSlug}`;
  const fileAbs = path.join(dirAbs, `${id}.md`);
  if (fs.existsSync(fileAbs)) {
    throw new Error(`Decision "${id}" already exists; accepted ADRs are immutable`);
  }

  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const clean = (s: string) => redactPrivate(normalizeLf(s)).trim();
  const bodyLines = [
    `# ${clean(options.title)}`,
    '',
    '## Context',
    clean(options.context),
    '',
    '## Decision',
    clean(options.decision),
  ];
  if (options.optionsConsidered && options.optionsConsidered.length > 0) {
    bodyLines.push('', '## Considered Options', ...options.optionsConsidered.map((o) => `- ${clean(o)}`));
  }
  if (options.consequences && options.consequences.length > 0) {
    bodyLines.push('', '## Consequences', ...options.consequences.map((c) => `- ${clean(c)}`));
  }

  const fm: Record<string, unknown> = {
    id,
    type: 'decision',
    title: clean(options.title),
    status: 'accepted',
    date,
    ...(options.actor ? { by: options.actor } : {}),
    tags: (options.tags ?? []).map(clean).filter(Boolean),
    aliases: [],
    summary: clip(clean(options.summary), 160),
    ...(supersedes.length > 0 ? { supersedes } : {}),
  };
  const rendered = formatMarkdownWithFrontmatter(fm, bodyLines.join('\n'));
  const relPath = toPosixRelPath(path.relative(path.resolve(options.vaultDir), fileAbs));
  assertNoSecrets(rendered, relPath);
  atomicWriteFileSync(fileAbs, rendered);
  return { id, relPath };
});

/** Single-writer working handoff under projects/<project>/working/<device>.md (zero Drive write conflicts). */
export const writeWorkingHandoff = locked((options: {
  vaultDir: string;
  homeDir: string | undefined;
  project: string;
  device: string;
  harness: string;
  branch?: string;
  status?: 'active' | 'paused' | 'completed';
  objective: string;
  nextSteps?: string[];
  activeFiles?: string[];
  blockers?: string[];
  updatedAt?: string;
}): { relPath: string } => {
  const project = validateKebabSlug(options.project, 'project');
  const device = validateKebabSlug(options.device, 'device');
  const harness = validateKebabSlug(options.harness, 'harness');
  const updatedAt = options.updatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const clean = (s: string) => redactPrivate(normalizeLf(s)).trim();
  // Each item is one line, and a heading inside the objective would end its section.
  const line = (s: string) => clean(s).replace(/\s*\n\s*/g, ' ');
  const item = (s: string) => `- ${line(s)}`;

  const bodyLines = [
    '## Current Objective',
    clean(options.objective).replace(/^## /gm, '### ') || 'No active objective recorded.',
    '',
    '## Next Steps',
    ...(options.nextSteps?.length ? options.nextSteps.map(item) : ['- None recorded.']),
    '',
    '## Active Files',
    ...(options.activeFiles?.length ? options.activeFiles.map((s) => `- ${toPosixRelPath(line(s))}`) : ['- None recorded.']),
    '',
    '## Blockers',
    ...(options.blockers?.length ? options.blockers.map(item) : ['- None.']),
  ];

  const fm: Record<string, unknown> = {
    device,
    harness,
    branch: clean(options.branch ?? 'main') || 'main',
    status: options.status ?? 'active',
    updated_at: updatedAt,
  };
  const fileAbs = path.join(path.resolve(options.vaultDir), 'projects', project, 'working', `${device}.md`);
  const relPath = toPosixRelPath(path.relative(path.resolve(options.vaultDir), fileAbs));
  const rendered = formatMarkdownWithFrontmatter(fm, bodyLines.join('\n'));
  assertNoSecrets(rendered, relPath);
  assertNoSymlinkEscape(options.vaultDir, fileAbs, relPath);
  if (fs.existsSync(fileAbs)) keepVersions(options, [{ relPath, content: fs.readFileSync(fileAbs) }]);
  atomicWriteFileSync(fileAbs, rendered);
  noteWriter(options, `${harness}:${device}`, [{ relPath, content: Buffer.from(rendered) }]);
  return { relPath };
});

/** Reads back the parts that writeWorkingHandoff wrote, for editing. */
export function parseHandoffBody(body: string): { objective: string; nextSteps: string[]; activeFiles: string[]; blockers: string[] } {
  const section = (title: string) => {
    const lines = body.split('\n');
    const start = lines.findIndex((l) => l.trim() === `## ${title}`);
    if (start === -1) return [];
    const length = lines.slice(start + 1).findIndex((l) => l.startsWith('## '));
    return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);
  };
  const list = (title: string) =>
    section(title).map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter((l) => l && l !== 'None.' && l !== 'None recorded.');
  const objective = section('Current Objective').join('\n').trim();
  return {
    objective: objective === 'No active objective recorded.' ? '' : objective,
    nextSteps: list('Next Steps'),
    activeFiles: list('Active Files'),
    blockers: list('Blockers'),
  };
}

/** Append one immutable episodic entry into projects/<project>/recall/YYYY-MM-DD-<device>.jsonl. */
export const appendRecallLog = locked((options: {
  vaultDir: string;
  project: string;
  device: string;
  harness: string;
  branch?: string;
  kind?: 'fact' | 'gotcha' | 'decision' | 'todo';
  topics?: string[];
  text: string;
  timestamp?: string;
}): { id: string; relPath: string } => {
  const project = validateKebabSlug(options.project, 'project');
  const device = validateKebabSlug(options.device, 'device');
  const harness = validateKebabSlug(options.harness, 'harness');
  const timestamp = options.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const day = timestamp.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`Invalid recall timestamp "${timestamp}": expected ISO YYYY-MM-DD prefix`);
  }
  const text = redactPrivate(normalizeLf(options.text)).replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('Recall log text cannot be empty');
  assertNoSecrets(text, 'recall log');

  const id = computeEntryId(`${timestamp}|${device}|${text}`);
  const record = {
    id,
    timestamp,
    device,
    harness,
    ...(options.branch ? { branch: options.branch } : {}),
    kind: options.kind ?? 'fact',
    topics: (options.topics ?? []).map((t) => validateKebabSlug(t, 'topic')),
    text,
  };
  const line = `${JSON.stringify(record)}\n`;
  assertNoSecrets(line, 'recall jsonl');

  const fileAbs = path.join(path.resolve(options.vaultDir), 'projects', project, 'recall', `${day}-${device}.jsonl`);
  const relPath = toPosixRelPath(path.relative(path.resolve(options.vaultDir), fileAbs));
  assertNoSymlinkEscape(options.vaultDir, fileAbs, relPath);
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  const existing = fs.existsSync(fileAbs) ? fs.readFileSync(fileAbs, 'utf8') : '';
  const sep = existing && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(fileAbs, `${sep}${line}`);
  return { id, relPath };
});

/** Render deterministic Tier-1 JIT pointer index (`projects/<project>/catalog.yaml`). */
export function renderProjectCatalog(memory: LoadedProjectMemory): string {
  const catalog = {
    version: 1,
    project: memory.project,
    source_hash: memory.sourceHash,
    topics: memory.topics
      .filter((t) => t.status === 'active')
      .map((t) => {
        return {
          id: t.slug,
          path: t.relPath,
          entries: liveEntries(t.entries).length,
          tags: t.tags,
          summary: clip(t.summary, 160),
        };
      }),
    decisions: liveDecisions(memory.decisions)
      .filter((d) => d.status === 'accepted' || d.status === 'active')
      .map((d) => ({
        id: d.id,
        path: d.relPath,
        date: d.date,
        summary: clip(d.summary, 160),
      })),
    working: memory.working
      .filter((w) => w.status !== 'completed')
      .map((w) => ({
        device: w.device,
        branch: w.branch,
        status: w.status,
        updated_at: w.updatedAt,
        summary: clip(w.summary, 160),
      })),
  };
  return `${YAML.stringify(catalog, { lineWidth: 0 }).trimEnd()}\n`;
}

/** Refresh projects/<project>/catalog.yaml atomically from current Plane A memory. */
export function refreshProjectCatalog(vaultDir: string, project: string): string | undefined {
  const fileAbs = path.join(path.resolve(vaultDir), 'projects', validateKebabSlug(project, 'project'), 'catalog.yaml');
  try {
    withVaultLock(vaultDir, () => atomicWriteFileSync(fileAbs, renderProjectCatalog(loadProjectMemory(vaultDir, project))));
    return undefined;
  } catch (err) {
    return `The change is saved, but the memory index of "${project}" could not be updated: ${(err as Error).message}`;
  }
}

/**
 * Compacts an append-only topic file (the only controlled exception to append-only):
 * removes superseded lines, keeps prose lines, and moves the ids a removed line superseded onto
 * the surviving line so cross-device union-merge never resurrects deleted lines. The line that took a
 * fact back stays for the same reason.
 */
export const compactTopic = locked((options: {
  vaultDir: string;
  homeDir: string | undefined;
  project: string;
  topic: string;
  scope?: 'project' | 'shared';
}): { relPath: string; removed: number; kept: number } => {
  const slug = validateKebabSlug(options.topic, 'topic');
  const scope = options.scope ?? 'project';
  const baseDir = scope === 'shared'
    ? path.join(path.resolve(options.vaultDir), 'shared', 'topics')
    : path.join(path.resolve(options.vaultDir), 'projects', validateKebabSlug(options.project, 'project'), 'topics');
  const fileAbs = path.join(baseDir, `${slug}.md`);
  assertNoSymlinkEscape(options.vaultDir, fileAbs, `topics/${slug}.md`);
  if (!fs.existsSync(fileAbs)) {
    throw new Error(`Topic "${slug}" not found at "${fileAbs}"`);
  }
  const relPath = toPosixRelPath(path.relative(path.resolve(options.vaultDir), fileAbs));
  const raw = normalizeLf(fs.readFileSync(fileAbs, 'utf8'));
  assertNoSecrets(raw, relPath);
  const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });
  const { entries, idCollisions } = parseTopicBody(body);
  if (idCollisions.length > 0) {
    throw new Error(`Topic "${slug}" has different facts sharing id ${idCollisions.join(', ')}; reword one before compacting`);
  }
  const replaced = supersededIds(entries);
  const surviving = entries.filter((e) => !replaced.has(e.id));
  const removed = entries.length - surviving.length;
  if (removed > 0) {
    const nextFm: Record<string, unknown> = {
      ...data,
      updated: surviving.at(-1)?.timestamp.slice(0, 10) || String(data.updated ?? ''),
    };
    const pending = new Map(
      surviving.map((e) => [e.id, renderTopicLine({ ...e, supersedes: transitiveSupersedes(e.id, entries) })]),
    );
    const nextLines = body.split('\n').flatMap((line) => {
      const id = TOPIC_LINE_RE.exec(line.trim())?.[1];
      if (!id) return [line];
      const rendered = pending.get(id);
      pending.delete(id);
      return rendered ? [rendered] : [];
    });
    keepVersions(options, [{ relPath, content: fs.readFileSync(fileAbs) }]);
    atomicWriteFileSync(fileAbs, formatMarkdownWithFrontmatter(nextFm, nextLines.join('\n')));
  }
  return { relPath, removed, kept: liveEntries(surviving).length };
});

/**
 * Turns plain Markdown bullets (`- ` or `* `) in active topic files into `[id:...][ts:...][by:...]` facts.
 * Preserves everything else and drops exact duplicates of existing entries. A problem in one topic writes none.
 */
export const normalizeTopic = locked((options: {
  vaultDir: string;
  homeDir: string | undefined;
  project: string;
  topic?: string;
  scope?: 'project' | 'shared';
  actor: string;
  timestamp?: string;
}): {
  normalized: number;
  duplicatesRemoved: number;
  /** Bullets left alone, because their fact was replaced or taken back before, or its id is in use. */
  skipped: number;
  topics: Array<{ slug: string; relPath: string; normalized: number; duplicatesRemoved: number; skipped: number }>;
} => {
  const scope = options.scope ?? 'project';
  const vaultRoot = path.resolve(options.vaultDir);
  const baseDir = scope === 'shared'
    ? path.join(vaultRoot, 'shared', 'topics')
    : path.join(vaultRoot, 'projects', validateKebabSlug(options.project, 'project'), 'topics');

  const files = options.topic
    ? (() => {
        const slug = validateKebabSlug(options.topic, 'topic');
        const fileAbs = path.join(baseDir, `${slug}.md`);
        assertNoSymlinkEscape(vaultRoot, fileAbs, `topics/${slug}.md`);
        if (!fs.existsSync(fileAbs)) throw new Error(`Topic "${slug}" not found at "${fileAbs}"`);
        return [fileAbs];
      })()
    : listMarkdownFiles(baseDir, vaultRoot);

  const ts = options.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const safeActor = options.actor.replace(/[\[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || 'user';
  const results: Array<{ slug: string; relPath: string; normalized: number; duplicatesRemoved: number; skipped: number }> = [];
  const changed: Array<{ fileAbs: string; relPath: string; before: Buffer; rendered: string }> = [];

  for (const fileAbs of files) {
    const slug = validateKebabSlug(path.basename(fileAbs, '.md'), 'topic slug');
    const relPath = toPosixRelPath(path.relative(vaultRoot, fileAbs));
    assertNoSymlinkEscape(vaultRoot, fileAbs, relPath);
    const before = fs.readFileSync(fileAbs);
    const raw = normalizeLf(before.toString('utf8'));
    assertNoSecrets(raw, relPath);
    const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });
    const status = typeof data.status === 'string' ? data.status.trim() : 'active';
    if (status !== 'active') {
      if (options.topic) {
        throw new Error(`Topic "${slug}" has the status "${status}", so normalizing would not surface facts. Set "status: active" first.`);
      }
      continue;
    }

    const bullets = plainTopicBullets(body, parseTopicBody(body).entries);
    const count = (action: TopicBullet['action']) => [...bullets.values()].filter((b) => b.action === action).length;
    const result = { slug, relPath, normalized: count('add'), duplicatesRemoved: count('duplicate'), skipped: count('skip') };
    if (result.normalized + result.duplicatesRemoved > 0) {
      const lines = body.split('\n').flatMap((line, i) => {
        const bullet = bullets.get(i);
        if (!bullet || bullet.action === 'skip') return [line];
        return bullet.action === 'duplicate' ? [] : [renderTopicLine({ id: bullet.id, timestamp: ts, by: safeActor, supersedes: [], retracts: false, text: bullet.text })];
      });
      const rendered = formatMarkdownWithFrontmatter({ ...data, updated: ts.slice(0, 10) }, lines.join('\n'));
      assertNoSecrets(rendered, relPath);
      changed.push({ fileAbs, relPath, before, rendered });
    }
    if (bullets.size > 0 || options.topic) results.push(result);
  }

  keepVersions(options, changed.map(({ relPath, before }) => ({ relPath, content: before })));
  for (const { fileAbs, rendered } of changed) atomicWriteFileSync(fileAbs, rendered);
  noteWriter(options, safeActor, changed.map(({ relPath, rendered }) => ({ relPath, content: Buffer.from(rendered, 'utf8') })));

  const total = (field: 'normalized' | 'duplicatesRemoved' | 'skipped') => results.reduce((sum, r) => sum + r[field], 0);
  return { normalized: total('normalized'), duplicatesRemoved: total('duplicatesRemoved'), skipped: total('skipped'), topics: results };
});

/** Lossless append-only CRDT-like union-merge for topic Markdown files across devices (Drive/Git sync). */
export function mergeTopicMarkdown(
  localRaw: string,
  remoteRaw: string,
  label = 'topic',
): { ok: true; content: string; addedFromRemote: number } | { ok: false; reason: string } {
  try {
    const localLf = normalizeLf(localRaw);
    const remoteLf = normalizeLf(remoteRaw);
    assertNoSecrets(localLf, `${label} (local)`);
    assertNoSecrets(remoteLf, `${label} (remote)`);
    const localParsed = parseFrontmatter(localLf, { strict: true, label: `${label} (local)` });
    const remoteParsed = parseFrontmatter(remoteLf, { strict: true, label: `${label} (remote)` });

    if (countUnparsedTopicLines(localParsed.body) > 0 || countUnparsedTopicLines(remoteParsed.body) > 0) {
      return { ok: false, reason: 'Topic contains non-itemized prose lines; manual conflict resolution required' };
    }

    const nextFm: Record<string, unknown> = { ...localParsed.data };
    for (const field of ['title', 'summary', 'status'] as const) {
      const lv = typeof localParsed.data[field] === 'string' ? (localParsed.data[field] as string).trim() : '';
      const rv = typeof remoteParsed.data[field] === 'string' ? (remoteParsed.data[field] as string).trim() : '';
      if (lv && rv && lv !== rv) {
        return { ok: false, reason: `Conflicting frontmatter field "${field}"` };
      }
      if (!lv && rv) nextFm[field] = rv;
    }

    const { entries: localEntries, idCollisions: localCollisions } = parseTopicBody(localParsed.body);
    const { entries: remoteEntries, idCollisions: remoteCollisions } = parseTopicBody(remoteParsed.body);
    const collisions = [...localCollisions, ...remoteCollisions];
    if (collisions.length > 0) {
      return { ok: false, reason: `Different facts share id ${collisions.join(', ')}; manual conflict resolution required` };
    }

    const localTexts = new Map(localEntries.map((e) => [e.id, e.text.replace(/\s+/g, ' ')]));
    const reworded = remoteEntries.filter((e) => localTexts.has(e.id) && localTexts.get(e.id) !== e.text.replace(/\s+/g, ' '));
    if (reworded.length > 0) {
      return { ok: false, reason: `The text of ${reworded.map((e) => e.id).join(', ')} differs between both versions; manual conflict resolution required` };
    }

    const localSup = supersededIds(localEntries);
    const remoteSup = supersededIds(remoteEntries);
    const localIds = new Set(localEntries.map((e) => e.id));
    const remoteIds = new Set(remoteEntries.map((e) => e.id));

    const merged = new Map<string, TopicEntry>();
    const keyOf = (e: TopicEntry) => `${e.id}\0${e.text.replace(/\s+/g, ' ')}`;

    for (const e of localEntries) {
      if (remoteSup.has(e.id) && !remoteIds.has(e.id)) continue;
      merged.set(keyOf(e), e);
    }

    let addedFromRemote = 0;
    for (const e of remoteEntries) {
      if (localSup.has(e.id) && !localIds.has(e.id)) continue;
      const k = keyOf(e);
      const local = merged.get(k);
      if (local) {
        merged.set(k, { ...local, supersedes: [...new Set([...local.supersedes, ...e.supersedes])] });
        continue;
      }
      merged.set(k, e);
      addedFromRemote += 1;
    }

    const mergedEntries = [...merged.values()].sort((a, b) => compareAscii(a.timestamp, b.timestamp) || compareAscii(a.id, b.id));
    const mergedTags = [...new Set([...toStringList(localParsed.data.tags), ...toStringList(remoteParsed.data.tags)])].sort(compareAscii);
    const mergedAliases = [...new Set([...toStringList(localParsed.data.aliases), ...toStringList(remoteParsed.data.aliases)])].sort(compareAscii);
    const latestDate = mergedEntries.at(-1)?.timestamp.slice(0, 10) || String(localParsed.data.updated ?? '');
    nextFm.updated = latestDate;
    nextFm.tags = mergedTags;
    nextFm.aliases = mergedAliases;

    return {
      ok: true,
      content: formatMarkdownWithFrontmatter(nextFm, mergedEntries.map(renderTopicLine).join('\n')),
      addedFromRemote,
    };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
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

/** Merges two versions of a topic or a log without losing a line. Null when a person has to choose. */
export function mergeMemoryFile(relPath: string, local: Buffer, remote: Buffer): string | null {
  if (!isTextFile(relPath, local) || !isTextFile(relPath, remote)) return null;
  const [a, b] = [local.toString('utf8'), remote.toString('utf8')];
  if (/^projects\/[^/]+\/recall\/[a-z0-9-]+\.jsonl$/.test(relPath)) return mergeRecallJsonl(a, b);
  if (!/^(?:projects\/[^/]+|shared)\/topics\/[a-z0-9-]+\.md$/.test(relPath)) return null;
  const merged = mergeTopicMarkdown(a, b, relPath);
  return merged.ok ? merged.content : null;
}
