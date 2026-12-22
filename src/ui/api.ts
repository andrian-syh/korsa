import fs from 'node:fs';
import { runCompilePipeline } from '../cli/pipeline.js';
import { measureWrite } from '../core/budget.js';
import { loadVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { applyPlannedWrites, checkDrift, sha256 } from '../core/fs-atomic.js';
import { loadProjectMemory } from '../core/memory.js';
import { assertNoSymlinkEscape, resolveInside, validatePortableRelPath } from '../core/paths.js';
import { isDerivedCatalogRelPath, listPlaneAFiles } from '../core/plane-a.js';
import { buildRecallUnits, recall } from '../core/recall.js';
import { changeSetting, getSetting, listSettings } from '../core/settings-store.js';
import type { SettingValue } from '../core/settings.js';
import { planSync } from '../core/sync-plan.js';
import type { DriftReport } from '../core/types.js';
import { readVaultDoc, saveVaultDoc, VaultDocError, type VaultDocErrorCode } from '../core/vault-doc.js';
import { loadConflicts, loadDriveSyncState, resolveDriveConflict } from '../sync/gdrive-engine.js';

export interface ApiContext {
  vaultDir: string;
  workspaceDir: string;
  homeDir: string;
  device: string;
  csrfToken: string;
  project?: string;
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
  'not-a-file': 415,
  'too-large': 413,
  binary: 415,
  stale: 412,
  invalid: 422,
};

export function describeError(err: unknown): { status: number; code: string; extra: Record<string, unknown> } {
  if (err instanceof ApiError) return { status: err.status, code: err.code, extra: err.extra };
  if (err instanceof VaultDocError) return { status: DOC_ERROR_STATUS[err.code], code: err.code, extra: {} };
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

/** Route table of the dashboard API. Add an endpoint by adding one entry. */
export const API_ROUTES: Record<string, ApiHandler> = {
  // Separate from the overview so the dashboard can still save a fix when the vault does not compile.
  'GET /api/session': (ctx) => ({ body: { csrfToken: ctx.csrfToken } }),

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
        drift: driftOf(ctx, compiled),
        diagnostics: compiled.allDiagnostics,
        conflictsCount: loadConflicts(cfg.vault.id, ctx.homeDir).length,
      },
    };
  },

  'GET /api/settings': (ctx) => ({ body: { settings: listSettings(ctx).map(({ type: { kind, ...type }, ...s }) => ({ ...s, kind, options: 'options' in type ? type.options : null })) } }),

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
    body: { files: listPlaneAFiles(ctx.vaultDir).map((f) => ({ ...f, readOnly: isDerivedCatalogRelPath(f.relPath) })) },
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
      },
    };
  },

  'PUT /api/doc': async (ctx, { body, ifMatch }) => {
    const { path: relPath, content } = body;
    if (typeof relPath !== 'string' || typeof content !== 'string') {
      throw new ApiError(400, 'bad-request', 'Expected JSON body with string "path" and string "content"');
    }
    const saved = await ctx.enqueue(() =>
      saveVaultDoc({
        vaultDir: ctx.vaultDir,
        relPath,
        content,
        baseSha256: ifMatch?.replace(/^"|"$/g, ''),
        validate: () => compile(ctx),
      }),
    );
    ctx.broadcast('doc-updated');
    return { etag: quoteEtag(saved.sha256), body: { ok: true, ...saved } };
  },

  'GET /api/recall': (ctx, { query }) => {
    const q = (query.get('q') ?? '').trim();
    const project = ctx.project ?? loadVaultConfig(ctx.vaultDir).defaultProject;
    const limit = Math.min(20, Math.max(1, Number(query.get('limit') ?? '5') || 5));
    const hits = q ? recall(buildRecallUnits(loadProjectMemory(ctx.vaultDir, project)), q, { limit }) : [];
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

  'GET /api/conflicts': (ctx) => {
    const cfg = loadVaultConfig(ctx.vaultDir);
    const conflicts = loadConflicts(cfg.vault.id, ctx.homeDir).map((c) => ({
      relPath: c.relPath,
      reason: c.reason,
      detectedAt: c.detectedAt,
      local: previewFile(localConflictPath(ctx, c.relPath)),
      remote: previewFile(c.remoteCopyPath),
    }));
    return {
      body: {
        plan: planSync(cfg.storage),
        device: ctx.device,
        lastSyncedAt: loadDriveSyncState(cfg.vault.id, ctx.homeDir).lastSyncedAt ?? null,
        conflicts,
      },
    };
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
      return resolveDriveConflict({ vaultDir: ctx.vaultDir, relPath, keep, device: ctx.device, homeDir: ctx.homeDir });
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
      return applyPlannedWrites(ctx.workspaceDir, compiled.writes, { scope: 'project', homeDir: ctx.homeDir });
    });
    ctx.broadcast('synced');
    const { written, skipped, pruned, backups } = result;
    return { body: { ok: true, written, skipped, pruned, backups } };
  },
};
