import fs from 'node:fs';
import path from 'node:path';
import { connectHarnessMcp, CONNECTABLE_AGENTS } from '../cli/connect.js';
import { importValidator, runCompilePipeline, vaultValidator } from '../cli/pipeline.js';
import { measureSession } from '../cli/session-cost.js';
import { autostartState, disableAutostart, enableAutostart, isTemporaryInstall, type RunCommand } from '../core/autostart.js';
import { measureWrite } from '../core/budget.js';
import { changedText, listChanges, markSeen, undoChange } from '../core/changes.js';
import { loadVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { applyPlannedWrites, checkDrift, sha256 } from '../core/fs-atomic.js';
import { collectExport, EXPORT_SCOPES, EXPORT_SHAPES, exportName, packExport } from '../core/export.js';
import { applyImport, IMPORT_LIMITS, planImport } from '../core/import.js';
import { listDeleted, listVersions, readVersion } from '../core/history.js';
import { buildLinkGraph, connectionsOf, countNamedLinks } from '../core/links.js';
import {
  addTopicEntry, appendRecallLog, compactTopic, createDecision, loadProjectMemory, normalizeTopic, parseHandoffBody,
  refreshProjectCatalog, supersededIds, liveDecisions, liveEntries, writeWorkingHandoff,
} from '../core/memory.js';
import { assertNoSymlinkEscape, resolveInside, validatePortableRelPath } from '../core/paths.js';
import { isDerivedCatalogRelPath, listPlaneAFiles, listProjects } from '../core/plane-a.js';
import { createProject } from '../core/project-files.js';
import { buildRecallUnits, recall } from '../core/recall.js';
import { changeSetting, getSetting, listSettings } from '../core/settings-store.js';
import type { SettingValue } from '../core/settings.js';
import { compareAscii } from '../core/sort.js';
import { planSync, SYNC_PROVIDER_IDS } from '../core/sync-plan.js';
import { KORSA_VERSION } from '../core/version.js';
import type { DriftReport, KorsaVaultConfig, SyncProviderId } from '../core/types.js';
import { MAX_DOC_BYTES, readVaultBytes, readVaultDoc, saveVaultDoc, VaultDocError, type VaultDocErrorCode, type VaultWriteContext } from '../core/vault-doc.js';
import {
  createVaultItem, deleteVaultItem, findLinks, isRemovable, itemOf, NEW_ITEM_KINDS, renameVaultItem, restoreVaultItem, titleOf,
} from '../core/vault-files.js';
import { loadStoredDriveAuth, resolveOAuthClientCredentials, revokeDriveAuth, scopeForDriveSpace } from '../sync/gdrive-oauth.js';
import { connectGit, describeGit } from '../sync/git-engine.js';
import { describeFiles, enableProvider, isSyncing, resolveConflict, syncProviders, type SyncContext } from '../sync/provider.js';
import { loadConflicts, loadSyncStatus, SyncError } from '../sync/sync-store.js';
import type { createGoogleLogin } from './google-login.js';

export interface ApiContext {
  vaultDir: string;
  workspaceDir: string;
  homeDir: string;
  device: string;
  csrfToken: string;
  project?: string;
  google: ReturnType<typeof createGoogleLogin>;
  /** Sync runs outside the queue: it takes a lock of its own and re-checks each file before it writes. */
  sync: () => SyncContext;
  /** How this server would be started again at login. */
  autostart: { readonly port: number; extraArgs: string[]; run?: RunCommand };
  installedVersion: () => string | undefined;
  /** Starts this server again. Undefined when nothing can. */
  restart?: () => void;
  /** Runs vault and workspace writes one at a time. */
  enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  broadcast: (event: string) => void;
}

export interface ApiRequest {
  query: URLSearchParams;
  body: Record<string, unknown>;
  ifMatch?: string;
}

export interface ApiResponse {
  body: unknown;
  etag?: string;
  /** Sent as a download in place of the body. */
  download?: { name: string; content: Buffer };
  /** Runs once the response has been sent. */
  after?: () => void;
}

type ApiHandler = (ctx: ApiContext, req: ApiRequest) => ApiResponse | Promise<ApiResponse>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** Stable name the dashboard translates. */
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const DOC_ERROR_STATUS: Record<VaultDocErrorCode, number> = {
  'outside-vault': 403,
  'read-only': 400,
  'not-found': 404,
  exists: 409,
  'not-a-file': 415,
  'too-large': 413,
  binary: 415,
  stale: 412,
  invalid: 422,
};

export function describeError(err: unknown): { status: number; code: string; extra: Record<string, unknown> } {
  if (err instanceof ApiError) return { status: err.status, code: err.code, extra: err.extra };
  if (err instanceof VaultDocError) return { status: DOC_ERROR_STATUS[err.code], code: err.code, extra: {} };
  if (err instanceof SyncError) return { status: 409, code: err.code, extra: {} };
  return { status: 400, code: 'failed', extra: {} };
}

const compile = (ctx: ApiContext, refreshCatalog = false) =>
  runCompilePipeline({
    vaultDir: ctx.vaultDir,
    workspaceDir: ctx.workspaceDir,
    project: ctx.project,
    homeDir: ctx.homeDir,
    refreshCatalog,
  });

type Compiled = Awaited<ReturnType<typeof compile>>;

const driftOf = (ctx: ApiContext, compiled: Compiled): DriftReport =>
  checkDrift(ctx.workspaceDir, compiled.writes, { scope: 'project', homeDir: ctx.homeDir });

interface Preview {
  state: 'text' | 'binary' | 'missing';
  text: string;
  bytes: number;
  sha256: string;
}

function previewFile(abs: string): Preview {
  if (!fs.existsSync(abs)) return { state: 'missing', text: '', bytes: 0, sha256: '' };
  const buf = fs.readFileSync(abs);
  const binary = buf.includes(0);
  return {
    state: binary ? 'binary' : 'text',
    text: binary ? '' : normalizeLf(buf.toString('utf8')),
    bytes: buf.byteLength,
    sha256: sha256(buf),
  };
}

function localConflictPath(ctx: ApiContext, relPath: string): string {
  const abs = resolveInside(ctx.vaultDir, validatePortableRelPath(relPath), 'Conflict local');
  assertNoSymlinkEscape(ctx.vaultDir, abs, 'Conflict local');
  return abs;
}

const quoteEtag = (hash: string) => `"${hash}"`;
const unquoteEtag = (value: string | undefined) => value?.replace(/^"|"$/g, '');

const projectOf = (ctx: ApiContext) => ctx.project ?? loadVaultConfig(ctx.vaultDir).defaultProject;

/** Every project a person can look at. The default one may have no files yet. */
const projectsOf = (ctx: ApiContext) => [...new Set([...listProjects(ctx.vaultDir), projectOf(ctx)])].sort(compareAscii);

/** The project a page shows. A bookmark can name one that is gone, and then it shows the default. */
function shownProject(ctx: ApiContext, query: URLSearchParams): string {
  const name = query.get('project');
  return name && projectsOf(ctx).includes(name) ? name : projectOf(ctx);
}

/** The project a change goes to. A wrong name is refused, so that nothing lands in another project. */
function namedProject(ctx: ApiContext, body: Record<string, unknown>): string {
  return body.project === undefined ? projectOf(ctx) : oneOf(body, 'project', projectsOf(ctx));
}

const titles = new Map<string, { version: string; title: string | null }>();

/** The title of a listed file. Kept until the file changes, because the list is loaded with every page of Files. */
function listedTitle(ctx: ApiContext, { relPath, bytes, updatedAt }: ReturnType<typeof listPlaneAFiles>[number]): string | null {
  if (!relPath.endsWith('.md') || bytes > MAX_DOC_BYTES) return null;
  const abs = path.join(ctx.vaultDir, relPath);
  const version = `${bytes} ${updatedAt}`;
  const known = titles.get(abs);
  if (known?.version === version) return known.title;
  const title = fs.existsSync(abs) ? titleOf(fs.readFileSync(abs, 'utf8')) : null;
  titles.set(abs, { version, title });
  return title;
}

/** Projects for the Files and Settings pages, which must open even when korsa.yaml cannot be read. */
function readableProjects(ctx: ApiContext): { project: string | null; projects: string[] } {
  try {
    return { project: projectOf(ctx), projects: projectsOf(ctx) };
  } catch {
    return { project: null, projects: listProjects(ctx.vaultDir) };
  }
}

function text(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== 'string' || !value.trim()) throw new ApiError(400, 'bad-request', `Expected text in "${name}"`);
  return value;
}

function list(body: Record<string, unknown>, name: string): string[] {
  const value = body[name] ?? [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new ApiError(400, 'bad-request', `Expected a list of text in "${name}"`);
  return value as string[];
}

function oneOf<const T extends string>(body: Record<string, unknown>, name: string, options: readonly T[]): T {
  const value = body[name];
  if (!options.includes(value as T)) throw new ApiError(400, 'bad-request', `Expected "${name}" to be one of: ${options.join(', ')}`);
  return value as T;
}

const SCOPES = ['project', 'shared'] as const;

const writeContext = (ctx: ApiContext, relPath: string): VaultWriteContext => ({
  vaultDir: ctx.vaultDir,
  homeDir: ctx.homeDir,
  by: `${UI_HARNESS}:${ctx.device}`,
  validate: vaultValidator(ctx, relPath),
});

/** Runs one change to vault files in the queue and tells every open page. */
async function changeFiles<T>(ctx: ApiContext, relPath: string, run: (write: VaultWriteContext) => Promise<T>): Promise<ApiResponse> {
  const body = await ctx.enqueue(() => run(writeContext(ctx, relPath)));
  ctx.broadcast('files-changed');
  return { body };
}

/** Runs one memory operation in the queue, as `korsa mem` does. */
async function changeMemory<T>(ctx: ApiContext, input: Record<string, unknown>, run: (base: { vaultDir: string; homeDir: string; project: string }) => T): Promise<ApiResponse> {
  const project = namedProject(ctx, input);
  const body = await ctx.enqueue(async () => {
    const result = run({ vaultDir: ctx.vaultDir, homeDir: ctx.homeDir, project });
    refreshProjectCatalog(ctx.vaultDir, project);
    return result;
  });
  ctx.broadcast('memory-changed');
  return { body };
}

/** Marks memory written by a person in the dashboard, the way agents and the command line mark theirs. */
const UI_HARNESS = 'dashboard';
const RECENT_LOGS = 10;

/** Providers that are on and could not sync last time, or never can before a sign-in. */
function pausedProviders(ctx: ApiContext, cfg: KorsaVaultConfig): SyncProviderId[] {
  const statuses = loadSyncStatus(cfg.vault.id, ctx.homeDir);
  return planSync(cfg.storage).active.filter((id) => statuses[id]?.lastError || (id === 'gdrive' && !loadStoredDriveAuth(ctx.homeDir)));
}

function hasGoogleClient(ctx: ApiContext): boolean {
  try {
    resolveOAuthClientCredentials({ stored: loadStoredDriveAuth(ctx.homeDir) });
    return true;
  } catch {
    return false;
  }
}

/** For parts that Overview can do without. An error there must not hide the rest of the page. */
function orNull<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** The installed version when it is not the running one. */
function updateOf(ctx: ApiContext): { from: string; to: string } | null {
  const to = ctx.restart && ctx.installedVersion();
  return to && to !== KORSA_VERSION ? { from: KORSA_VERSION, to } : null;
}

function describeAutostart(ctx: ApiContext) {
  const { enabled, problems, entry } = autostartState(ctx.homeDir, ctx.autostart.run);
  return { enabled, problems: entry && entry.vaultDir !== ctx.vaultDir ? [...problems, 'other-vault'] : problems, available: !isTemporaryInstall() };
}

/** Largest request of a route that takes more than one document. Base64 adds a third. */
export const BODY_LIMITS: Record<string, number> = { 'POST /api/import': Math.ceil(IMPORT_LIMITS.totalBytes * 1.4) };

/** Route table of the dashboard API. Add an endpoint by adding one entry. */
export const API_ROUTES: Record<string, ApiHandler> = {
  // Separate from the overview so the dashboard can still save a fix when the vault does not compile.
  'GET /api/session': (ctx) => ({ body: { csrfToken: ctx.csrfToken, version: KORSA_VERSION } }),

  'POST /api/restart': (ctx) => {
    if (!ctx.restart) throw new ApiError(409, 'failed', 'This dashboard cannot restart itself. Stop it and run "korsa ui" again.');
    return { body: { ok: true }, after: ctx.restart };
  },

  'GET /api/overview': async (ctx) => {
    const cfg = loadVaultConfig(ctx.vaultDir);
    const compiled = await compile(ctx);
    return {
      body: {
        vaultId: cfg.vault.id,
        vaultName: cfg.vault.name,
        project: compiled.ir.project,
        syncMode: planSync(cfg.storage).mode,
        targets: compiled.ir.config.targets,
        budget: { metrics: compiled.budget.metrics, limits: compiled.budget.limits },
        session: orNull(() => measureSession({ ...ctx, project: compiled.ir.project, targets: compiled.ir.config.targets, writes: compiled.writes })),
        changesCount: orNull(() => listChanges(ctx).changes.length),
        drift: driftOf(ctx, compiled),
        diagnostics: compiled.allDiagnostics,
        conflictsCount: loadConflicts(cfg.vault.id, ctx.homeDir).length,
        syncProblems: pausedProviders(ctx, cfg).length,
        guide: getSetting(ctx, 'ui.guide').value === true,
        update: updateOf(ctx),
      },
    };
  },

  'GET /api/changes': (ctx) => ({ body: listChanges(ctx) }),

  'GET /api/changes/file': (ctx, { query }) => ({ body: changedText(ctx, query.get('path') ?? '') }),

  'POST /api/changes/seen': (ctx, { body }) => {
    const { files } = body;
    if (!files || typeof files !== 'object' || Array.isArray(files) || Object.values(files).some((v) => typeof v !== 'string')) {
      throw new ApiError(400, 'bad-request', 'Expected { files: { path: sha256 } } with the versions that were shown');
    }
    const left = markSeen(ctx, new Map(Object.entries(files as Record<string, string>)));
    ctx.broadcast('changes-seen');
    return { body: { left: left.changes.length } };
  },

  'POST /api/changes/undo': (ctx, { body }) => {
    const relPath = text(body, 'path');
    if (typeof body.sha256 !== 'string') throw new ApiError(400, 'bad-request', 'Expected the "sha256" of the version that was shown');
    const hash = body.sha256;
    return changeFiles(ctx, relPath, (write) => undoChange(write, relPath, hash).then(() => ({ path: relPath })));
  },

  'GET /api/settings': (ctx) => ({ body: { settings: listSettings(ctx).map(({ type, ...s }) => ({ ...s, kind: type.kind, options: 'options' in type ? type.options : null, min: 'min' in type ? type.min : null })), connectable: CONNECTABLE_AGENTS, autostart: describeAutostart(ctx), projects: readableProjects(ctx).projects } }),

  'POST /api/autostart': async (ctx, { body }) => {
    if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'bad-request', 'Expected { enabled: true | false }');
    const { vaultDir, homeDir, autostart: { port, extraArgs, run } } = ctx;
    if (body.enabled) enableAutostart({ vaultDir, homeDir, port, extraArgs }, run);
    else disableAutostart(homeDir, run);
    return { body: describeAutostart(ctx) };
  },

  'POST /api/connect': async (ctx, { body }) => {
    const harness = oneOf(body, 'harness', CONNECTABLE_AGENTS);
    const { configPath, status, nextSteps = [] } = await ctx.enqueue(async () =>
      connectHarnessMcp({ harness, vaultDir: ctx.vaultDir, project: projectOf(ctx), homeDir: ctx.homeDir, plugin: true }));
    return { body: { harness, configPath, status, nextSteps } };
  },

  'PUT /api/settings': async (ctx, { body }) => {
    if (typeof body.key !== 'string' || body.value === undefined) {
      throw new ApiError(400, 'bad-request', 'Expected { key, value }, with value null to restore the default');
    }
    const { key, value } = body;
    await ctx.enqueue(async () => changeSetting(ctx, key, value === null ? undefined : (value as SettingValue)));
    ctx.broadcast('settings-updated');
    return { body: { ok: true, key, value: getSetting(ctx, key).value ?? null } };
  },

  'GET /api/library': (ctx) => ({
    body: { files: listPlaneAFiles(ctx.vaultDir).map((f) => ({ ...f, title: listedTitle(ctx, f), readOnly: isDerivedCatalogRelPath(f.relPath) })), ...readableProjects(ctx) },
  }),

  'GET /api/doc': (ctx, { query }) => {
    const doc = readVaultDoc(ctx.vaultDir, query.get('path') ?? '');
    return {
      etag: quoteEtag(doc.sha256),
      body: {
        path: doc.path,
        content: doc.content,
        sha256: doc.sha256,
        readOnly: isDerivedCatalogRelPath(doc.path),
        removable: isRemovable(doc.path),
        item: itemOf(doc.path),
      },
    };
  },

  // Reads the whole vault, so only the pages that show links ask for it.
  'GET /api/links': (ctx, { query }) => ({ body: { linkedFrom: findLinks(ctx.vaultDir, query.get('path') ?? '') } }),

  'PUT /api/doc': async (ctx, { body, ifMatch }) => {
    const { path: relPath, content } = body;
    if (typeof relPath !== 'string' || typeof content !== 'string') {
      throw new ApiError(400, 'bad-request', 'Expected JSON body with string "path" and string "content"');
    }
    const saved = await ctx.enqueue(() =>
      saveVaultDoc({
        ...writeContext(ctx, relPath),
        relPath,
        content,
        baseSha256: unquoteEtag(ifMatch),
      }),
    );
    ctx.broadcast('doc-updated');
    return { etag: quoteEtag(saved.sha256), body: { ok: true, ...saved } };
  },

  'POST /api/files': (ctx, { body }) => {
    const kind = oneOf(body, 'kind', NEW_ITEM_KINDS);
    const project = kind === 'skill' || oneOf(body, 'scope', SCOPES) === 'shared' ? undefined : namedProject(ctx, body);
    return changeFiles(ctx, '', (write) => createVaultItem(write, { kind, slug: text(body, 'slug'), description: text(body, 'description'), project }));
  },

  'POST /api/projects': (ctx, { body }) => {
    const name = text(body, 'name');
    return changeFiles(ctx, `projects/${name}/invariants.md`, (write) => createProject(write, name));
  },

  'POST /api/files/rename': (ctx, { body }) =>
    changeFiles(ctx, text(body, 'path'), (write) => renameVaultItem(write, text(body, 'path'), text(body, 'slug'))),

  'POST /api/files/delete': (ctx, { body, ifMatch }) =>
    changeFiles(ctx, text(body, 'path'), (write) => deleteVaultItem(write, text(body, 'path'), unquoteEtag(ifMatch))),

  'POST /api/files/restore': (ctx, { body, ifMatch }) =>
    changeFiles(ctx, text(body, 'path'), (write) =>
      restoreVaultItem(write, text(body, 'path'), body.version === undefined ? undefined : text(body, 'version'), unquoteEtag(ifMatch))),

  'GET /api/files/deleted': (ctx) => ({ body: { files: listDeleted(ctx) } }),

  'GET /api/history': (ctx, { query }) => ({ body: { versions: listVersions(ctx, query.get('path') ?? '') } }),

  'GET /api/history/version': (ctx, { query }) => {
    const content = readVersion(ctx, query.get('path') ?? '', query.get('version') ?? '');
    if (!content) throw new ApiError(404, 'not-found', 'This version is no longer kept');
    return { body: { text: content.includes(0) ? null : normalizeLf(content.toString('utf8')) } };
  },

  'GET /api/export': (ctx, { query }) => {
    const params = Object.fromEntries(query);
    const shape = oneOf(params, 'shape', EXPORT_SHAPES);
    const exported = collectExport({ vaultDir: ctx.vaultDir, scope: oneOf(params, 'scope', EXPORT_SCOPES), project: namedProject(ctx, params), paths: query.getAll('path') });
    return { body: null, download: { name: exportName(exported, shape), content: packExport(exported, shape) } };
  },

  'POST /api/import': async (ctx, { body }) => {
    const files = Array.isArray(body.files) ? (body.files as Array<Record<string, unknown>>) : [];
    if (files.length === 0) throw new ApiError(400, 'bad-request', 'Expected { files: [{ path, base64 }] }');
    const project = namedProject(ctx, body);
    const options = {
      uploads: files.map((f) => ({ path: text(f, 'path'), content: Buffer.from(typeof f.base64 === 'string' ? f.base64 : '', 'base64') })),
      project,
      replace: list(body, 'replace'),
    };
    const plan = planImport(ctx.vaultDir, options);
    if (body.apply !== true) return { body: { ...plan, written: null } };
    const result = await ctx.enqueue(() =>
      applyImport({ vaultDir: ctx.vaultDir, homeDir: ctx.homeDir, by: `${UI_HARNESS}:${ctx.device}`, validate: importValidator({ ...ctx, project }, plan.rows) }, options));
    ctx.broadcast('files-changed');
    return { body: result };
  },

  'GET /api/memory': (ctx, { query }) => {
    const memory = loadProjectMemory(ctx.vaultDir, shownProject(ctx, query));
    const { project, topics, decisions, working, recall: logs } = memory;
    const live = new Set(liveDecisions(decisions));
    const linked = countNamedLinks(buildLinkGraph(ctx.vaultDir, memory));
    const { device } = ctx;
    const mine = working.find((w) => w.device === device);
    return {
      body: {
        project,
        projects: projectsOf(ctx),
        device,
        topics: topics.map((t) => {
          const replaced = supersededIds(t.entries);
          const facts = liveEntries(t.entries).reverse();
          return {
            slug: t.slug, scope: t.scope, title: t.title, path: t.relPath, replaced: t.entries.filter((e) => replaced.has(e.id)).length,
            unindexed: t.normalizableLines,
            facts: facts.map((e) => ({ id: e.id, text: e.text, by: e.by, time: e.timestamp, links: linked.get(`${t.slug}#${e.id}`) ?? 0 })),
          };
        }),
        decisions: decisions.map((d) => ({ id: d.id, title: d.title, status: d.status, date: d.date, scope: d.scope, path: d.relPath, isReplaced: !live.has(d), links: linked.get(`decision:${d.id}`) ?? 0 })).reverse(),
        handoffs: working.map((w) => ({ device: w.device, status: w.status, time: w.updatedAt, summary: w.summary, path: w.relPath })),
        handoff: mine ? { ...parseHandoffBody(mine.body), branch: mine.branch, status: mine.status, sha256: readVaultDoc(ctx.vaultDir, mine.relPath).sha256 } : null,
        logs: logs.slice(0, RECENT_LOGS).map((l) => ({ id: l.id, kind: l.kind, text: l.text, time: l.timestamp, device: l.device })),
      },
    };
  },

  'GET /api/connections': (ctx, { query }) => {
    const memory = loadProjectMemory(ctx.vaultDir, shownProject(ctx, query));
    const found = connectionsOf(buildLinkGraph(ctx.vaultDir, memory), query.get('ref') || `project:${memory.project}`);
    if (!found) throw new ApiError(404, 'not-found', 'This entry is no longer in the memory of the project');
    return { body: { project: memory.project, ...found } };
  },

  'POST /api/memory/fact': (ctx, { body }) =>
    changeMemory(ctx, body, (base) => addTopicEntry({
      ...base, topic: text(body, 'topic'), text: text(body, 'text'), scope: oneOf(body, 'scope', SCOPES),
      title: body.title === undefined ? undefined : text(body, 'title'),
      supersedes: list(body, 'supersedes'), retract: body.retract === true, actor: `${UI_HARNESS}:${ctx.device}`,
    })),

  'POST /api/memory/compact': (ctx, { body }) =>
    changeMemory(ctx, body, (base) => compactTopic({ ...base, topic: text(body, 'topic'), scope: oneOf(body, 'scope', SCOPES) })),

  'POST /api/memory/normalize': (ctx, { body }) =>
    changeMemory(ctx, body, (base) => normalizeTopic({
      ...base,
      topic: body.topic === undefined ? undefined : text(body, 'topic'),
      scope: oneOf(body, 'scope', SCOPES),
      actor: `${UI_HARNESS}:${ctx.device}`,
    })),

  'POST /api/memory/decision': (ctx, { body }) =>
    changeMemory(ctx, body, (base) => createDecision({
      ...base, slug: text(body, 'slug'), title: text(body, 'title'), summary: text(body, 'title'), context: text(body, 'context'),
      decision: text(body, 'decision'), optionsConsidered: list(body, 'options'), consequences: list(body, 'consequences'),
      supersedes: list(body, 'supersedes'), scope: oneOf(body, 'scope', SCOPES), actor: `${UI_HARNESS}:${ctx.device}`,
    })),

  'POST /api/memory/handoff': (ctx, { body, ifMatch }) =>
    changeMemory(ctx, body, (base) => {
      const { device } = ctx;
      // An agent on this device may have replaced the handoff while the form was open.
      const current = readVaultBytes(ctx.vaultDir, `projects/${base.project}/working/${device}.md`);
      if ((current ? sha256(current) : 'none') !== unquoteEtag(ifMatch)) {
        throw new ApiError(412, 'handoff-changed', 'The handoff of this device changed after the form was opened');
      }
      const { relPath } = writeWorkingHandoff({
        ...base, device, harness: UI_HARNESS, objective: text(body, 'objective'), branch: text(body, 'branch'),
        status: oneOf(body, 'status', ['active', 'paused', 'completed']),
        nextSteps: list(body, 'nextSteps'), activeFiles: list(body, 'activeFiles'), blockers: list(body, 'blockers'),
      });
      return { relPath, sha256: sha256(readVaultBytes(ctx.vaultDir, relPath)!) };
    }),

  'POST /api/memory/log': (ctx, { body }) =>
    changeMemory(ctx, body, (base) => appendRecallLog({
      ...base, device: ctx.device, harness: UI_HARNESS, text: text(body, 'text'), kind: oneOf(body, 'kind', ['fact', 'gotcha', 'decision', 'todo']),
    })),

  'GET /api/recall': (ctx, { query }) => {
    const q = (query.get('q') ?? '').trim();
    const project = shownProject(ctx, query);
    const limit = Math.min(20, Math.max(1, Number(query.get('limit') ?? '5') || 5));
    const hits = q ? recall(buildRecallUnits(loadProjectMemory(ctx.vaultDir, project)), q, { limit, maxTokens: Infinity, prefix: true, weak: true }) : [];
    return { body: { project, query: q, hits } };
  },

  'GET /api/lens': async (ctx) => {
    const compiled = await compile(ctx);
    const writes = compiled.writes.map((w) => {
      const m = measureWrite(w, compiled.ir.config.tokenEstimator);
      return {
        path: w.path,
        harness: w.harness,
        kind: w.kind,
        bytes: m.bytes,
        lines: m.lines,
        tokens: m.tokens,
        content: typeof w.content === 'string' ? w.content : null,
      };
    });
    return { body: { project: compiled.ir.project, writes, drift: driftOf(ctx, compiled) } };
  },

  'GET /api/sync': async (ctx) => {
    const cfg = loadVaultConfig(ctx.vaultDir);
    const plan = planSync(cfg.storage);
    const { gdrive, git } = loadSyncStatus(cfg.vault.id, ctx.homeDir);
    const auth = loadStoredDriveAuth(ctx.homeDir);
    const conflicts = loadConflicts(cfg.vault.id, ctx.homeDir).map((c) => ({
      relPath: c.relPath,
      provider: c.provider,
      detectedAt: c.detectedAt,
      local: previewFile(localConflictPath(ctx, c.relPath)),
      remote: previewFile(c.remoteCopyPath),
    }));
    const common = (id: SyncProviderId, status: typeof git) => ({
      enabled: plan.active.includes(id), folders: plan.folders[id], lastSyncedAt: status?.lastSyncedAt ?? null, lastError: status?.lastError ?? null,
    });
    return {
      body: {
        plan,
        device: ctx.device,
        running: isSyncing(ctx.sync()),
        providers: {
          // The client secret and the tokens stay on the server. The page learns only that they exist.
          gdrive: { ...common('gdrive', gdrive), signedIn: auth !== null, hasClient: hasGoogleClient(ctx), login: ctx.google.status() },
          git: { ...common('git', git), ...(await describeGit(ctx.vaultDir, cfg)) },
        },
        conflicts,
      },
    };
  },

  'GET /api/sync/files': async (ctx) => ({ body: await describeFiles(ctx.sync()) }),

  'POST /api/sync/provider': async (ctx, { body }) => {
    const provider = oneOf(body, 'provider', SYNC_PROVIDER_IDS);
    if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'bad-request', 'Expected { provider, enabled }');
    await enableProvider(ctx.sync(), provider, body.enabled);
    ctx.broadcast('sync-changed');
    return { body: { ok: true } };
  },

  'POST /api/sync/git': async (ctx, { body }) => {
    const connection = await connectGit(ctx.vaultDir, text(body, 'url'));
    ctx.broadcast('sync-changed');
    return { body: connection };
  },

  'POST /api/sync/google': async (ctx, { body }) => {
    const given = (name: string) => (typeof body[name] === 'string' ? (body[name] as string).trim() || undefined : undefined);
    const client = resolveOAuthClientCredentials({ clientId: given('clientId'), clientSecret: given('clientSecret'), stored: loadStoredDriveAuth(ctx.homeDir) });
    const { space } = loadVaultConfig(ctx.vaultDir).storage.providers.gdrive;
    return { body: { url: await ctx.google.start({ ...client, scope: scopeForDriveSpace(space) }) } };
  },

  'POST /api/sync/google/logout': async (ctx) => {
    await revokeDriveAuth({ homeDir: ctx.homeDir, fetchImpl: ctx.sync().fetchImpl });
    ctx.broadcast('sync-changed');
    return { body: { ok: true } };
  },

  'POST /api/sync/run': async (ctx) => {
    const running = syncProviders(ctx.sync());
    // Every open page shows that a sync runs, and not only the one that started it.
    ctx.broadcast('sync-changed');
    try {
      return { body: { runs: await running } };
    } finally {
      ctx.broadcast('sync-changed');
    }
  },

  'POST /api/conflicts/resolve': async (ctx, { body }) => {
    const relPath = typeof body.relPath === 'string' ? body.relPath : '';
    const keep = body.keep === 'remote' || body.keep === 'local' ? body.keep : null;
    if (!relPath || !keep) throw new ApiError(400, 'bad-request', 'Expected { relPath, keep: "local" | "remote" }');
    const resolved = await ctx.enqueue(async () => {
      const seen = body.localSha256;
      if (typeof seen === 'string' && previewFile(localConflictPath(ctx, relPath)).sha256 !== seen) {
        throw new ApiError(412, 'local-changed', `"${relPath}" changed on this device after the comparison was shown`);
      }
      return resolveConflict(ctx.sync(), relPath, keep);
    });
    ctx.broadcast('conflict-resolved');
    return { body: resolved };
  },

  'POST /api/sync': async (ctx) => {
    const result = await ctx.enqueue(async () => {
      const compiled = await compile(ctx, true);
      if (!compiled.ok) {
        throw new ApiError(422, 'sync-blocked', 'Compile/budget errors blocked sync', { diagnostics: compiled.allDiagnostics });
      }
      return applyPlannedWrites(ctx.workspaceDir, compiled.writes, { scope: 'project', homeDir: ctx.homeDir, project: compiled.ir.project });
    });
    ctx.broadcast('synced');
    const { written, skipped, pruned, backups } = result;
    return { body: { ok: true, written, skipped, pruned, backups } };
  },
};
