// How memory and the files of the vault connect. Every link comes from the text itself, so nothing has
// to be kept up to date, and no link is a guess.

import fs from 'node:fs';
import path from 'node:path';
import { clip } from './frontmatter.js';
import { liveDecisions, liveEntries, type LoadedProjectMemory } from './memory.js';
import { isDerivedCatalogRelPath, isMemoryRelPath, listPlaneAFiles } from './plane-a.js';
import { compareAscii } from './sort.js';
import { itemOf, projectOfPath, titleOf } from './vault-files.js';
import { MAX_DOC_BYTES } from './vault-doc.js';

export type NodeKind = 'project' | 'topic' | 'fact' | 'decision' | 'handoff' | 'file' | 'code';

export interface LinkNode {
  /** `topic:auth`, `auth#a1b2c3`, `decision:0001-storage`, `working:laptop`, `file:<vault path>`, or `code:<path in a repository>`. */
  ref: string;
  kind: NodeKind;
  title: string;
  /** Vault path of the file that holds it. Null for the project and for code. */
  path: string | null;
}

/** `holds` is a folder relation, `names` stands in the text, and `replaces` is a newer version. */
export type LinkKind = 'holds' | 'names' | 'replaces';

export interface Link {
  from: string;
  to: string;
  kind: LinkKind;
}

export interface LinkGraph {
  nodes: Map<string, LinkNode>;
  links: Link[];
}

const TITLE_CHARS = 120;
/** Code in backticks with a folder and an extension, such as `src/auth.ts`. */
const PATH_RE = /`((?:[\w.@-]+\/)+[\w.@-]+\.\w{1,8})`/g;
const FACT_RE = /(?<![\w-])([a-z0-9]+(?:-[a-z0-9]+)*#[a-f0-9]{6})(?![\w-])/g;
const DECISION_RE = /(?<![\w-])(\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/g;
/** The way vault files link to each other, such as skill `start-task`. */
const ITEM_RE = /\b(rule|skill|agent|topic) `([a-z0-9]+(?:-[a-z0-9]+)*)`/g;

const allOf = (text: string, re: RegExp) => [...text.matchAll(re)];

let last: { version: string; graph: LinkGraph } | undefined;

/** The connections in one project. The last result is kept until a file changes, because each page of Memory asks for it. */
export function buildLinkGraph(vaultDir: string, memory: LoadedProjectMemory): LinkGraph {
  const files = listPlaneAFiles(vaultDir);
  const version = JSON.stringify([path.resolve(vaultDir), memory.project, memory.sourceHash, files]);
  if (last?.version !== version) last = { version, graph: readLinks(vaultDir, memory, files) };
  return last.graph;
}

function readLinks(vaultDir: string, memory: LoadedProjectMemory, files: ReturnType<typeof listPlaneAFiles>): LinkGraph {
  const { project } = memory;
  const nodes = new Map<string, LinkNode>();
  const texts = new Map<string, string>();
  const links = new Map<string, Link>();
  const add = (node: LinkNode, text = '') => {
    // A shared entry can have the name of a project one. The project one is loaded first and stays.
    if (nodes.has(node.ref)) return;
    const title = node.title.replace(/\s+/g, ' ');
    nodes.set(node.ref, { ...node, title: title.length > TITLE_CHARS ? `${clip(title, TITLE_CHARS).trimEnd()}…` : title });
    texts.set(node.ref, text);
  };
  const connect = (from: string, to: string, kind: LinkKind) => {
    if (from !== to && nodes.has(from) && nodes.has(to)) links.set(`${kind} ${from} ${to}`, { from, to, kind });
  };

  const root = `project:${project}`;
  add({ ref: root, kind: 'project', title: project, path: null });
  const topics = [...memory.topics].sort((a, b) => Number(a.scope === 'shared') - Number(b.scope === 'shared'));
  for (const topic of topics) {
    const ref = `topic:${topic.slug}`;
    if (nodes.has(ref)) continue;
    add({ ref, kind: 'topic', title: topic.title, path: topic.relPath });
    connect(root, ref, 'holds');
    for (const e of liveEntries(topic.entries)) {
      add({ ref: `${topic.slug}#${e.id}`, kind: 'fact', title: e.text, path: topic.relPath }, e.text);
      connect(ref, `${topic.slug}#${e.id}`, 'holds');
    }
  }
  const live = new Set(liveDecisions(memory.decisions));
  // A replaced decision stays, so that a person can follow how a choice changed.
  for (const d of memory.decisions) {
    add({ ref: `decision:${d.id}`, kind: 'decision', title: d.title, path: d.relPath }, d.body);
    if (live.has(d)) connect(root, `decision:${d.id}`, 'holds');
  }
  for (const d of memory.decisions) for (const id of d.supersedes) connect(`decision:${d.id}`, `decision:${id}`, 'replaces');
  for (const w of memory.working) {
    add({ ref: `working:${w.device}`, kind: 'handoff', title: `${w.device}: ${w.summary}`, path: w.relPath }, w.body);
    connect(root, `working:${w.device}`, 'holds');
  }
  for (const { relPath, bytes } of files) {
    const owner = projectOfPath(relPath);
    if ((owner && owner !== project) || isMemoryRelPath(relPath) || isDerivedCatalogRelPath(relPath) || !relPath.endsWith('.md') || bytes > MAX_DOC_BYTES) continue;
    const abs = path.join(vaultDir, relPath);
    const text = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    add({ ref: `file:${relPath}`, kind: 'file', title: titleOf(text) ?? relPath, path: relPath }, text);
  }

  const fileOfItem = new Map<string, string>([...nodes.values()].flatMap((n) => {
    const item = n.kind === 'file' && n.path ? itemOf(n.path) : null;
    return item ? [[`${item.kind} ${item.slug}`, n.ref] as const] : [];
  }));
  const holderOf = new Map([...nodes.values()].flatMap((n) => (n.path && n.kind !== 'fact' ? [[n.path, n.ref] as const] : [])));
  for (const [ref, text] of texts) {
    if (!text) continue;
    for (const [, name] of allOf(text, FACT_RE)) connect(ref, name, 'names');
    for (const [, id] of allOf(text, DECISION_RE)) connect(ref, `decision:${id}`, 'names');
    for (const [, kind, slug] of allOf(text, ITEM_RE)) connect(ref, kind === 'topic' ? `topic:${slug}` : (fileOfItem.get(`${kind} ${slug}`) ?? ''), 'names');
    for (const [, named] of allOf(text, PATH_RE)) {
      const holder = holderOf.get(named);
      // Only memory shows where code is described. Rules and skills name paths as examples.
      if (!holder && nodes.get(ref)!.kind !== 'file') add({ ref: `code:${named}`, kind: 'code', title: named, path: null });
      connect(ref, holder ?? `code:${named}`, 'names');
    }
  }
  return { nodes, links: [...links.values()] };
}

export interface Connection {
  kind: LinkKind;
  /** `out` points from the entry to the other one. */
  direction: 'in' | 'out';
  node: LinkNode;
  /** How many further entries the other one connects to. */
  more: number;
}

const KIND_ORDER: readonly LinkKind[] = ['replaces', 'names', 'holds'];
const NODE_ORDER: readonly NodeKind[] = ['project', 'topic', 'decision', 'handoff', 'fact', 'file', 'code'];

/** Everything one step away from an entry, or null when there is no such entry. */
export function connectionsOf({ nodes, links }: LinkGraph, ref: string): { center: LinkNode; connections: Connection[] } | null {
  const center = nodes.get(ref);
  if (!center) return null;
  const neighbours = new Map<string, Set<string>>();
  for (const { from, to } of links) for (const [a, b] of [[from, to], [to, from]]) neighbours.set(a, (neighbours.get(a) ?? new Set()).add(b));
  const connections = links.filter((l) => l.from === ref || l.to === ref).map((l): Connection => {
    const other = l.from === ref ? l.to : l.from;
    return { kind: l.kind, direction: l.from === ref ? 'out' : 'in', node: nodes.get(other)!, more: neighbours.get(other)!.size - 1 };
  });
  return {
    center,
    connections: connections.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || compareAscii(a.direction, b.direction)
      || NODE_ORDER.indexOf(a.node.kind) - NODE_ORDER.indexOf(b.node.kind) || b.more - a.more || compareAscii(a.node.ref, b.node.ref)),
  };
}

/** For each entry, how many links stand in a text, besides the topic or project that holds it. */
export function countNamedLinks({ links }: LinkGraph): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { from, to, kind } of links) if (kind !== 'holds') for (const ref of [from, to]) counts.set(ref, (counts.get(ref) ?? 0) + 1);
  return counts;
}
