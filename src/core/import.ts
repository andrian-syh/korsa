// Imports into the vault. planImport decides what each file becomes and writes nothing, so a person can
// look first. docs/format.md lists every source it understands.

import fs from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import YAML from 'yaml';
import { EXPORT_FORMAT, MANIFEST_FILE, type ExportManifest } from './export.js';
import { clip, formatMarkdownWithFrontmatter, normalizeLf, parseFrontmatter } from './frontmatter.js';
import { sha256, toWriteBuffer } from './fs-atomic.js';
import { DECISION_FILE_RE, computeEntryId, defaultSummary, mergeMemoryFile } from './memory.js';
import { KEBAB_SLUG_RE, toPosixRelPath, validateKebabSlug, validatePortableRelPath } from './paths.js';
import { isDerivedCatalogRelPath, isPlaneARelPath, isTextFile, listPlaneAFiles, runsCommands } from './plane-a.js';
import { assertNoSecretsInBytes, findSecrets, redactPrivate } from './secrets.js';
import { compareAscii } from './sort.js';
import { changeVaultFiles, readVaultBytes, type VaultWriteContext } from './vault-doc.js';
import { withVaultLock } from './vault-lock.js';
import { readZip, type ArchiveFile, type ArchiveLimits } from './zip.js';

export const IMPORT_LIMITS: ArchiveLimits = { files: 5_000, fileBytes: 8 * 1024 * 1024, totalBytes: 32 * 1024 * 1024 };

export type ImportAction = 'create' | 'merge' | 'skip' | 'conflict' | 'reject';

export interface ImportRow {
  /** Name in the import, for a person to recognize. */
  source: string;
  target?: string;
  action: ImportAction;
  /** Stable name of the reason, which the dashboard translates. */
  reason: string;
  detail?: string;
  /** An agent can start commands from this file. */
  runsCommands?: boolean;
  /** The file is not the one that was exported. */
  edited?: boolean;
}

export interface ImportPlan {
  rows: ImportRow[];
  /** Files that are neither vault files nor agent files. */
  ignored: string[];
}

interface Planned extends ImportPlan {
  contents: Map<string, Buffer>;
}

const RESERVED_NOTES = /^(readme|changelog|contributing|security|license|code_of_conduct|install)(\.|$)/i;
const IGNORED_FOLDER = /(^|\/)(node_modules|\.git|__MACOSX)\//;
/** Files whose content an agent runs, or starts a program from. */

const slugOf = (name: string) =>
  name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-$/, '') || `imported-${sha256(name).slice(0, 6)}`;

// --- Reading exports ---

function checkManifest(value: unknown): ExportManifest {
  const manifest = value as Partial<ExportManifest> | null;
  if (!manifest || typeof manifest.format !== 'number' || !Array.isArray(manifest.files)) throw new Error('The export has no valid description of its content');
  if (manifest.format > EXPORT_FORMAT) throw new Error(`This export uses format ${manifest.format}, and this version of korsa reads up to ${EXPORT_FORMAT}. Update korsa first`);
  return manifest as ExportManifest;
}

interface Source {
  files: ArchiveFile[];
  manifest?: ExportManifest;
}

function readMarkdownExport(text: string): Source | null {
  const head = /^<!-- korsa-export:([a-f0-9]{12}) (\{.*\}) -->\n/.exec(text);
  if (!head) return null;
  const marker = new RegExp(`^<!-- ${head[1]} (.+) -->$`, 'gm');
  const marks = [...text.matchAll(marker)];
  return {
    manifest: checkManifest(JSON.parse(head[2])),
    files: marks.map((m, i) => ({
      path: m[1],
      // The writer adds one line break after each file, and only that one is removed.
      content: Buffer.from(text.slice(m.index + m[0].length + 1, marks[i + 1]?.index ?? text.length).replace(/\n$/, ''), 'utf8'),
    })),
  };
}

function readJsonExport(text: string): Source | null {
  let parsed: { korsaExport?: { files?: Array<{ path?: unknown; text?: unknown; base64?: unknown }> } } | null;
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    return null;
  }
  if (!parsed?.korsaExport) return null;
  const manifest = checkManifest(parsed.korsaExport);
  return {
    manifest,
    files: (parsed.korsaExport.files ?? []).map((f) => {
      if (typeof f.path !== 'string' || (typeof f.text !== 'string' && typeof f.base64 !== 'string')) throw new Error('The export holds a file without a path or content');
      return { path: f.path, content: typeof f.text === 'string' ? Buffer.from(f.text, 'utf8') : Buffer.from(f.base64 as string, 'base64') };
    }),
  };
}

/** Removes the one folder that holds everything, which tools add when they pack a folder. */
function withoutWrapper(files: ArchiveFile[]): ArchiveFile[] {
  const top = files[0]?.path.split('/')[0];
  const wrapped = files.length > 0 && files.every((f) => f.path.startsWith(`${top}/`)) && !isPlaneARelPath(`${top}/x`) && !top.startsWith('.');
  // The folder of one skill is its name.
  if (!wrapped || files.some((f) => f.path === `${top}/SKILL.md`)) return files;
  return files.map((f) => ({ ...f, path: f.path.slice(top.length + 1) }));
}

/** Opens archives and exports. Everything else passes through under its own name. */
function openSources(uploads: readonly ArchiveFile[]): Source[] {
  /** Files by their top folder, because each folder a person picks is its own source. */
  const loose = new Map<string, ArchiveFile[]>();
  const sources: Source[] = [];
  for (const { path: raw, content } of uploads) {
    const name = toPosixRelPath(raw);
    const isTop = !name.includes('/');
    if (isTop && /\.zip$/i.test(name)) {
      sources.push({ files: readZip(content, IMPORT_LIMITS) });
      continue;
    }
    const text = isTop && /\.(md|json)$/i.test(name) ? normalizeLf(content.toString('utf8')) : null;
    const opened = text === null ? null : /\.md$/i.test(name) ? readMarkdownExport(text) : readJsonExport(text);
    if (opened) sources.push(opened);
    else {
      const group = isTop ? '' : name.slice(0, name.indexOf('/'));
      if (!loose.has(group)) loose.set(group, []);
      loose.get(group)!.push({ path: name, content });
    }
  }
  for (const files of loose.values()) sources.push({ files });

  return sources.map((source) => {
    const files = withoutWrapper(source.files.filter((f) => !IGNORED_FOLDER.test(f.path) && path.posix.basename(f.path) !== '.DS_Store'));
    const own = files.find((f) => f.path === MANIFEST_FILE);
    if (!own) return { ...source, files };
    return { manifest: checkManifest(JSON.parse(own.content.toString('utf8'))), files: files.filter((f) => f !== own) };
  });
}

// --- Placing files ---

interface Place {
  target: string;
  content: Buffer;
}

const asRule = (project: string, slug: string, fields: Record<string, unknown>, body: string): Place => ({
  target: `projects/${project}/rules/${slug}.md`,
  content: Buffer.from(formatMarkdownWithFrontmatter({ id: slug, ...fields }, body), 'utf8'),
});

const listOf = (value: unknown) => (Array.isArray(value) ? value.map(String) : String(value ?? '').split(',')).map((s) => s.trim()).filter(Boolean);

/** Reads the frontmatter of another tool. Cursor and Claude Code write globs such as `*.ts` without the quotes YAML needs. */
function parseForeignRule(text: string, name: string): ReturnType<typeof parseFrontmatter> {
  try {
    return parseFrontmatter(text, { strict: true, label: name });
  } catch {
    const quoted = (line: string) => line.replace(/^([\w-]+:[ \t]+|[ \t]*-[ \t]+)(\S.*)$/, (whole, key: string, value: string) => {
      try {
        YAML.parse(whole.trim());
        return whole;
      } catch {
        return key + JSON.stringify(value.trim());
      }
    });
    const [head, ...rest] = text.split(/^(?=---[ \t]*$)/m);
    return parseFrontmatter([head.split('\n').map(quoted).join('\n'), ...rest].join(''), { strict: true, label: name });
  }
}

/** Turns the rule of another tool into a korsa rule with the same reach. */
function convertRule(project: string, name: string, text: string, everywhere: (data: Record<string, unknown>) => boolean, globField: string): Place {
  const { data, body } = parseForeignRule(text, name);
  const description = typeof data.description === 'string' ? data.description.trim() : '';
  const globs = listOf(data[globField]);
  const trigger = everywhere(data) ? 'always_on' : data.trigger === 'manual' ? 'manual' : globs.length > 0 ? 'glob' : description ? 'model_decision' : 'manual';
  return asRule(project, slugOf(name), { ...(description ? { description } : {}), trigger, ...(trigger === 'glob' ? { globs } : {}) }, body);
}

function convertCodexAgent(project: string, file: string, raw: string): Place {
  const data = parseToml(raw);
  const textOf = (key: string) => (typeof data[key] === 'string' ? data[key].trim() : '');
  const slug = slugOf(textOf('name') || file);
  const fields = {
    name: slug,
    description: textOf('description'),
    ...(textOf('model') ? { model: textOf('model') } : {}),
    ...(textOf('model_reasoning_effort') ? { effort: textOf('model_reasoning_effort') } : {}),
  };
  return { target: `projects/${project}/agents/${slug}.md`, content: Buffer.from(formatMarkdownWithFrontmatter(fields, textOf('developer_instructions')), 'utf8') };
}

/** First heading or line, so that an agent can decide when a plain note is useful. */
const summaryOf = (body: string) => (body.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '').slice(0, 200);

/** A Markdown file without a folder says what it is in its frontmatter. */
function placeLooseMarkdown(name: string, text: string, project: string, content: Buffer): Place | null {
  const { data, body } = parseFrontmatter(text);
  const stem = name.replace(/\.md$/i, '');
  const base = `projects/${project}`;
  if (data.type === 'topic') return { target: `${base}/topics/${slugOf(String(data.id ?? stem))}.md`, content };
  if (data.type === 'decision' && DECISION_FILE_RE.test(String(data.id))) return { target: `${base}/decisions/${data.id}.md`, content };
  if (typeof data.device === 'string' && KEBAB_SLUG_RE.test(data.device)) return { target: `${base}/working/${data.device}.md`, content };
  if (data.trigger !== undefined || data.globs !== undefined) return { target: `${base}/rules/${slugOf(stem)}.md`, content };
  const summary = summaryOf(body);
  return summary ? asRule(project, slugOf(stem), { description: typeof data.description === 'string' ? data.description : summary, trigger: 'model_decision' }, body) : null;
}

/** Where a file belongs in the vault, or null when it is neither a vault file nor an agent file. */
function placeOf({ path: name, content }: ArchiveFile, project: string): Place | null {
  if (isPlaneARelPath(name)) return { target: name, content };

  const skill = /^\.(?:claude|agents|codex|opencode|github|cursor|cline|clinerules)\/skills\/([^/]+)\/(.+)$/.exec(name);
  if (skill) return { target: `skills/${skill[1]}/${skill[2]}`, content };

  const text = () => normalizeLf(content.toString('utf8'));
  if (/^(CLAUDE|AGENTS|GEMINI)\.md$/.test(name) || /^\.(?:windsurfrules|clinerules)$/.test(name) || name === '.github/copilot-instructions.md') {
    return asRule(project, slugOf(path.posix.basename(name)), { description: `Instructions imported from ${name}`, trigger: 'always_on' }, text());
  }
  const rule = /^\.(cursor|claude)\/rules\/(?:.+\/)?([^/]+)\.mdc?$/.exec(name);
  if (rule) {
    return rule[1] === 'cursor'
      ? convertRule(project, rule[2], text(), (d) => d.alwaysApply === true, 'globs')
      : convertRule(project, rule[2], text(), (d) => listOf(d.paths).length === 0, 'paths');
  }
  const windsurf = /^\.windsurf\/rules\/(?:.+\/)?([^/]+)\.md$/.exec(name);
  if (windsurf) return convertRule(project, windsurf[1], text(), (d) => d.trigger === 'always_on' || d.alwaysApply === true, 'globs');
  // Workflows and hooks run only when they are called, so they are no rules.
  const clinerules = /^\.clinerules\/(?!(?:workflows|hooks|skills)\/)(?:.+\/)?([^/]+)\.md$/.exec(name);
  if (clinerules) {
    const globField = parseForeignRule(text(), name).data.globs === undefined ? 'paths' : 'globs';
    // Cline always loads a rule without patterns, and never one with an empty list.
    return convertRule(project, clinerules[1], text(), (d) => d.alwaysApply === true || d[globField] === undefined, globField);
  }
  const sharedRule = /^\.(?:agents|opencode)\/rules\/(?:.+\/)?([^/]+)\.md$/.exec(name);
  if (sharedRule) return convertRule(project, sharedRule[1], text(), (d) => d.trigger === 'always_on', 'globs');

  const copilot = /^\.github\/instructions\/(?:.+\/)?([^/]+)\.instructions\.md$/.exec(name);
  if (copilot) return convertRule(project, copilot[1], text(), (d) => ['**', '**/*'].includes(String(d.applyTo)), 'applyTo');
  const agent = /^\.(?:claude|agents|cursor|codex|opencode)\/agents\/([^/]+)\.md$/.exec(name)
    ?? /^\.github\/agents\/(?!readme\.md$)([^/]+?)(?:\.agent)?\.md$/i.exec(name);
  if (agent) return { target: `projects/${project}/agents/${slugOf(agent[1])}.md`, content };
  const codexAgent = /^\.codex\/agents\/([^/]+)\.toml$/.exec(name);
  if (codexAgent) return convertCodexAgent(project, codexAgent[1], text());

  if (!name.includes('/') && /\.md$/i.test(name) && !RESERVED_NOTES.test(name)) {
    if (name === 'SKILL.md') {
      const { data } = parseFrontmatter(text());
      return { target: `skills/${slugOf(String(data.name ?? 'imported'))}/SKILL.md`, content };
    }
    return placeLooseMarkdown(name, text(), project, content);
  }
  return null;
}

const MEMORY_ARRAY_FILE_RE = /^(?:memories|chat-memories|claude-memories|chatgpt-memories|mem0[-_]?memories)\.json$/i;
const DEFAULT_IMPORT_TS = '1970-01-01T00:00:00Z';

function isoTimeOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_IMPORT_TS;
  const ms = Date.parse(value.trim());
  return Number.isNaN(ms) ? DEFAULT_IMPORT_TS : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

interface ImportedFact {
  topic: string;
  text: string;
  ts: string;
  tags: string[];
}

function factsFromEntities(entities: readonly unknown[], out: ImportedFact[]): boolean {
  let matched = false;
  for (const raw of entities) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const ent = raw as Record<string, unknown>;
    if (typeof ent.name !== 'string' || !Array.isArray(ent.observations)) continue;
    matched = true;
    const entityName = redactPrivate(normalizeLf(ent.name)).replace(/\s+/g, ' ').trim();
    const entityType = typeof ent.entityType === 'string'
      ? redactPrivate(normalizeLf(ent.entityType)).replace(/\s+/g, ' ').trim()
      : '';
    const topic = slugOf(entityType || entityName || 'imported-memory');
    const groupedByType = Boolean(entityType && slugOf(entityType) !== slugOf(entityName));
    for (const obs of ent.observations) {
      if (typeof obs !== 'string') continue;
      const body = redactPrivate(normalizeLf(obs)).replace(/\s+/g, ' ').trim();
      if (!body) continue;
      const text = groupedByType && entityName ? `${entityName}: ${body}` : body;
      out.push({ topic, text, ts: DEFAULT_IMPORT_TS, tags: entityType ? [slugOf(entityType)] : [] });
    }
  }
  return matched;
}

function factsFromMemoryItems(items: readonly unknown[], out: ImportedFact[]): void {
  for (const raw of items) {
    if (typeof raw === 'string') {
      const text = redactPrivate(normalizeLf(raw)).replace(/\s+/g, ' ').trim();
      if (text) out.push({ topic: 'imported-memory', text, ts: DEFAULT_IMPORT_TS, tags: [] });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const rawText = [item.content, item.memory, item.text, item.fact].find((v): v is string => typeof v === 'string' && v.trim() !== '');
    if (!rawText) continue;
    const text = redactPrivate(normalizeLf(rawText)).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const topicSrc = [item.topic, item.category].find((v): v is string => typeof v === 'string' && v.trim() !== '');
    // The topic becomes a file name, so private text must not reach it.
    const topicName = topicSrc ? redactPrivate(normalizeLf(topicSrc)).replaceAll('[REDACTED]', ' ').trim() : '';
    const topic = topicName ? slugOf(topicName) : 'imported-memory';
    const ts = isoTimeOf(item.updated_at ?? item.created_at ?? item.timestamp);
    const tags = Array.isArray(item.tags)
      ? item.tags.map((v) => redactPrivate(normalizeLf(String(v))).replace(/\s+/g, ' ').trim()).filter(Boolean)
      : [];
    out.push({ topic, text, ts, tags });
  }
}

/** The entities in the line-by-line JSON of the MCP memory server, or null when the text is not that. */
function entityLines(raw: string): unknown[] | null {
  try {
    const items = raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as { type?: unknown } | null);
    return items.filter((item) => item?.type === 'entity');
  } catch {
    return null;
  }
}

interface ForeignMemory {
  placements: Array<{ source: string; place: Place }>;
  /** Facts whose id another fact of the same topic has. Only one of the two can be stored. */
  collisions: ImportRow[];
}

/** Converts Claude/ChatGPT `memories.json` or MCP server-memory JSON/JSONL exports into vault topic files. */
function convertForeignMemoryFile(
  { path: name, content }: ArchiveFile,
  project: string,
): ForeignMemory | null {
  if (isPlaneARelPath(name) || !/\.(?:json|jsonl)$/i.test(name)) return null;
  const raw = normalizeLf(content.toString('utf8')).trim();
  if (!raw) return null;

  const facts: ImportedFact[] = [];
  if (/\.jsonl$/i.test(name)) {
    if (!factsFromEntities(entityLines(raw) ?? [], facts)) return null;
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Earlier versions of the MCP memory server wrote one object per line under the name memory.json.
      parsed = { entities: entityLines(raw) };
    }
    if (Array.isArray(parsed)) {
      if (!MEMORY_ARRAY_FILE_RE.test(path.posix.basename(name))) return null;
      factsFromMemoryItems(parsed, facts);
    } else if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (obj.korsaExport) return null;
      if (Array.isArray(obj.entities)) {
        if (!factsFromEntities(obj.entities, facts)) return null;
      } else if (Array.isArray(obj.memories)) {
        factsFromMemoryItems(obj.memories, facts);
      } else if (obj.type === 'entity') {
        if (!factsFromEntities([obj], facts)) return null;
      } else {
        return null;
      }
    } else {
      return null;
    }
  }

  if (facts.length === 0) return null;
  const byTopic = new Map<string, { entries: Map<string, { id: string; ts: string; text: string }>; tags: Set<string> }>();
  const collisions: ImportRow[] = [];
  for (const fact of facts) {
    let bucket = byTopic.get(fact.topic);
    if (!bucket) {
      bucket = { entries: new Map(), tags: new Set() };
      byTopic.set(fact.topic, bucket);
    }
    for (const tag of fact.tags) bucket.tags.add(tag);
    const id = computeEntryId(fact.text);
    const same = bucket.entries.get(id);
    if (!same) bucket.entries.set(id, { id, ts: fact.ts, text: fact.text });
    else if (same.text !== fact.text) {
      collisions.push({ source: name, target: `projects/${project}/topics/${fact.topic}.md`, action: 'reject', reason: 'collision', detail: clip(fact.text, 120) });
    }
  }

  const topics = [...byTopic.keys()].sort(compareAscii);
  const placements = topics.map((slug) => {
    const bucket = byTopic.get(slug)!;
    const entries = [...bucket.entries.values()].sort((a, b) => compareAscii(a.ts, b.ts) || compareAscii(a.id, b.id));
    const lines = entries.map((e) => `- [id:${e.id}][ts:${e.ts}][by:import] ${e.text}`);
    const fm: Record<string, unknown> = {
      id: slug,
      type: 'topic',
      title: slug,
      status: 'active',
      updated: entries.at(-1)?.ts.slice(0, 10) ?? DEFAULT_IMPORT_TS.slice(0, 10),
      tags: [...bucket.tags].sort(compareAscii),
      aliases: [],
      summary: defaultSummary(slug),
    };
    return {
      source: topics.length === 1 ? name : `${name}#${slug}`,
      place: {
        target: `projects/${project}/topics/${slug}.md`,
        content: Buffer.from(formatMarkdownWithFrontmatter(fm, lines.join('\n')), 'utf8'),
      },
    };
  });
  return { placements, collisions };
}

// --- Planning ---

function planAll(vaultDir: string, uploads: readonly ArchiveFile[], project: string, replace: ReadonlySet<string>): Planned {
  validateKebabSlug(project, 'project');
  const plan: Planned = { rows: [], ignored: [], contents: new Map() };
  // Lowercase path to the real one, because two names that differ only in case are one file on many systems.
  const names = new Map(listPlaneAFiles(vaultDir).map((f) => [f.relPath.toLowerCase(), f.relPath]));

  for (const { files, manifest } of openSources(uploads)) {
    if (files.length > IMPORT_LIMITS.files) throw new Error(`An import holds at most ${IMPORT_LIMITS.files} files, and this one has ${files.length}`);
    const listed = new Map(manifest?.files.map((f) => [f.path, f.sha256]));
    const generated = generatedByKorsa(files);
    // A folder with SKILL.md is a skill, wherever it came from.
    const skillFolders = new Set(files.filter((f) => /^[^/.][^/]*\/SKILL\.md$/.test(f.path)).map((f) => f.path.split('/')[0]));

    for (const file of files) {
      const source = file.path;
      const folder = source.split('/')[0];
      let placements: ForeignMemory['placements'] = [];
      let collisions: ImportRow[] = [];
      try {
        validatePortableRelPath(source);
        if (!isPlaneARelPath(source) && skillFolders.has(folder)) {
          placements = [{ source, place: { target: `skills/${slugOf(folder)}/${source.slice(folder.length + 1)}`, content: file.content } }];
        } else {
          const placed = placeOf(file, project);
          if (placed) placements = [{ source, place: placed }];
          else ({ placements, collisions } = convertForeignMemoryFile(file, project) ?? { placements, collisions });
        }
      } catch (err) {
        plan.rows.push({ source, action: 'reject', reason: 'unsafe', detail: (err as Error).message });
        continue;
      }
      if (placements.length === 0) {
        plan.ignored.push(source);
        continue;
      }
      if (generated.has(source)) {
        plan.rows.push({ source, action: 'skip', reason: 'generated' });
        continue;
      }
      for (const { source: rowSource, place } of placements) {
        plan.rows.push({
          source: rowSource,
          ...planFile(vaultDir, place, plan.contents, names, replace),
          ...(runsCommands(place.target) ? { runsCommands: true } : {}),
          ...(listed.has(source) && listed.get(source) !== sha256(file.content) ? { edited: true } : {}),
        });
      }
      // The dashboard shows the text, so one that holds a secret is not repeated.
      plan.rows.push(...collisions.map((row) => (findSecrets(row.detail ?? '').length > 0 ? { ...row, detail: '[REDACTED]' } : row)));
      listed.delete(source);
    }
    for (const missing of listed.keys()) if (!files.some((f) => f.path === missing)) plan.rows.push({ source: missing, action: 'reject', reason: 'missing' });
  }
  return plan;
}

/** Files that korsa itself wrote next to a vault or in a repository. Their source is the vault. */
function generatedByKorsa(files: readonly ArchiveFile[]): Set<string> {
  const lock = files.find((f) => f.path === 'korsa.lock.json');
  if (!lock) return new Set();
  try {
    const { entries } = JSON.parse(lock.content.toString('utf8')) as { entries?: Record<string, unknown> };
    return new Set(Object.keys(entries ?? {}));
  } catch {
    return new Set();
  }
}

function planFile(vaultDir: string, { target, content: raw }: Place, planned: Map<string, Buffer>, names: Map<string, string>, replace: ReadonlySet<string>): Omit<ImportRow, 'source'> {
  const content = isTextFile(target, raw) ? toWriteBuffer(raw.toString('utf8')) : raw;
  if (isDerivedCatalogRelPath(target)) return { target, action: 'skip', reason: 'generated' };
  if (content.length === 0 && target.endsWith('.md')) return { target, action: 'reject', reason: 'empty' };
  if (content.length > IMPORT_LIMITS.fileBytes) return { target, action: 'reject', reason: 'too-large' };
  let current: Buffer | null;
  try {
    assertNoSecretsInBytes(content, target);
    current = planned.get(target) ?? readVaultBytes(vaultDir, target);
  } catch (err) {
    return { target, action: 'reject', reason: 'unsafe', detail: (err as Error).message };
  }
  const known = names.get(target.toLowerCase());
  if (known !== undefined && known !== target) return { target, action: 'reject', reason: 'case', detail: known };

  const accept = (action: ImportAction, reason: string, next = content) => {
    planned.set(target, next);
    names.set(target.toLowerCase(), target);
    return { target, action, reason };
  };
  if (!current) return accept('create', 'new');
  if (sha256(isTextFile(target, current) ? normalizeLf(current.toString('utf8')) : current) === sha256(content)) return { target, action: 'skip', reason: 'same' };
  // The settings and the identity of this vault stay its own.
  if (target === 'korsa.yaml') return { target, action: 'skip', reason: 'settings' };
  const merged = mergeMemoryFile(target, current, content);
  if (merged !== null) {
    if (sha256(merged) === sha256(normalizeLf(current.toString('utf8')))) return { target, action: 'skip', reason: 'same' };
    return accept('merge', 'merged', Buffer.from(merged, 'utf8'));
  }
  return replace.has(target) ? accept('create', 'replaced') : { target, action: 'conflict', reason: 'different' };
}

export interface ImportOptions {
  uploads: readonly ArchiveFile[];
  /** Project that receives agent files and loose notes. */
  project: string;
  /** Vault paths whose current file the import may replace. */
  replace?: readonly string[];
}

export function planImport(vaultDir: string, { uploads, project, replace = [] }: ImportOptions): ImportPlan {
  const { rows, ignored } = planAll(vaultDir, uploads, project, new Set(replace));
  return { rows, ignored };
}

/** Applies every `create` and `merge` of the plan together, or nothing when the vault would not compile. */
export async function applyImport(ctx: VaultWriteContext, options: ImportOptions): Promise<ImportPlan & { written: string[] }> {
  // An import can create the vault, and the lock needs its folder.
  fs.mkdirSync(ctx.vaultDir, { recursive: true });
  // The plan holds merged memory, so nothing may be added between the plan and the write.
  const { rows, ignored, contents, saved } = withVaultLock(ctx.vaultDir, () => {
    const plan = planAll(ctx.vaultDir, options.uploads, options.project, new Set(options.replace));
    return { ...plan, saved: plan.contents.size > 0 ? changeVaultFiles(ctx, plan.contents) : undefined };
  });
  await saved;
  return { rows, ignored, written: [...contents.keys()] };
}
