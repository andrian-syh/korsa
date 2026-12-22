import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runCompilePipeline } from '../cli/pipeline.js';
import { measureWrite } from '../core/budget.js';
import { loadVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { applyPlannedWrites, checkDrift, writeWithRollback } from '../core/fs-atomic.js';
import { loadProjectMemory } from '../core/memory.js';
import {
  assertNoSymlinkEscape,
  defaultDeviceSlug,
  resolveInside,
  validatePortableRelPath,
} from '../core/paths.js';
import { isDerivedCatalogRelPath, isPlaneARelPath, listPlaneAFiles } from '../core/plane-a.js';
import { buildRecallUnits, recall } from '../core/recall.js';
import { assertNoSecrets } from '../core/secrets.js';
import { loadConflicts, resolveDriveConflict } from '../sync/gdrive-engine.js';
import { APP_CSS, APP_JS, INDEX_HTML } from './assets.js';

export const STRICT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export interface UiServerOptions {
  vaultDir: string;
  workspaceDir?: string;
  project?: string;
  homeDir?: string;
  port?: number;
  device?: string;
}

export interface RunningUiServer {
  url: string;
  port: number;
  csrfToken: string;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SSE_CLIENTS = 32;
const SSE_HEARTBEAT_MS = 25_000;

/** Redact absolute local paths to "." or "~" before returning API error messages. */
export function redactErrorPaths(message: string, vaultDir: string, homeDir: string): string {
  const replaceAll = (text: string, needle: string, replacement: string): string => {
    if (!needle) return text;
    const norm = needle.replace(/\\/g, '/');
    return text.split(needle).join(replacement).split(norm).join(replacement);
  };
  return replaceAll(replaceAll(message, path.resolve(vaultDir), '.'), path.resolve(homeDir), '~');
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === '127.0.0.1' || h === 'localhost';
}

function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (!originHeader) return true;
  const o = originHeader.trim().toLowerCase();
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}

function setSecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('Content-Security-Policy', STRICT_CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  setSecurityHeaders(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(`${JSON.stringify(payload)}\n`);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds 2 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new Error('JSON body must be an object'));
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export async function startUiServer(options: UiServerOptions): Promise<RunningUiServer> {
  const vaultDir = path.resolve(options.vaultDir);
  const workspaceDir = path.resolve(options.workspaceDir ?? vaultDir);
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const device = options.device ?? defaultDeviceSlug();
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const sseClients = new Set<http.ServerResponse>();
  const sseHeartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  sseHeartbeat.unref?.();
  let boundPort = options.port ?? 4377;
  let mutationChain: Promise<void> = Promise.resolve();

  const enqueueMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = mutationChain.then(fn, fn);
    mutationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const broadcast = (event: string) => {
    const msg = `data: ${JSON.stringify({ event, ts: new Date().toISOString() })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (!isAllowedHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: 'Forbidden Host header (DNS rebinding guard)' });
        return;
      }

      // CSRF & Origin gate for all mutating API requests.
      if (method !== 'GET' && method !== 'HEAD') {
        if (!isAllowedOrigin(req.headers.origin, boundPort)) {
          sendJson(res, 403, { error: 'Forbidden cross-origin mutation' });
          return;
        }
        const token = req.headers['x-korsa-token'];
        if (token !== csrfToken) {
          sendJson(res, 403, { error: 'Missing or invalid X-Korsa-Token CSRF header' });
          return;
        }
      }

      if (method === 'GET' && url.pathname === '/') {
        setSecurityHeaders(res);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(INDEX_HTML);
        return;
      }
      if (method === 'GET' && url.pathname === '/app.css') {
        setSecurityHeaders(res);
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
        res.end(APP_CSS);
        return;
      }
      if (method === 'GET' && url.pathname === '/app.js') {
        setSecurityHeaders(res);
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(APP_JS);
        return;
      }

      if (method === 'GET' && url.pathname === '/api/events') {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          sendJson(res, 429, { error: 'Too many active SSE connections' });
          return;
        }
        setSecurityHeaders(res);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          connection: 'keep-alive',
        });
        res.write('data: {"event":"connected"}\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/overview') {
        const cfg = loadVaultConfig(vaultDir);
        const compiled = await runCompilePipeline({
          vaultDir,
          workspaceDir,
          project: options.project,
          homeDir,
          refreshCatalog: false,
        });
        const drift = checkDrift(workspaceDir, compiled.writes, { scope: 'project', homeDir });
        const conflicts = loadConflicts(cfg.vault.id, homeDir);
        sendJson(res, 200, {
          csrfToken,
          vaultId: cfg.vault.id,
          vaultName: cfg.vault.name,
          project: compiled.ir.project,
          syncMode: cfg.storage.sync,
          targets: compiled.ir.config.targets,
          budget: compiled.budget,
          drift,
          diagnostics: compiled.allDiagnostics,
          conflictsCount: conflicts.length,
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/library') {
        sendJson(res, 200, { files: listPlaneAFiles(vaultDir) });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/doc') {
        const rel = validatePortableRelPath(url.searchParams.get('path') ?? '');
        if (!isPlaneARelPath(rel)) {
          sendJson(res, 403, { error: `Path "${rel}" is outside Plane A tiers` });
          return;
        }
        const abs = resolveInside(vaultDir, rel, 'UI doc');
        assertNoSymlinkEscape(vaultDir, abs, 'UI doc');
        if (!fs.existsSync(abs)) {
          sendJson(res, 404, { error: `Document not found: ${rel}` });
          return;
        }
        const stat = fs.statSync(abs);
        if (!stat.isFile()) {
          sendJson(res, 400, { error: `Path is not a regular file: ${rel}` });
          return;
        }
        if (stat.size > MAX_BODY_BYTES) {
          sendJson(res, 413, { error: `Document exceeds 2 MB limit: ${rel}` });
          return;
        }
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) {
          sendJson(res, 415, { error: `Binary file cannot be displayed as text: ${rel}` });
          return;
        }
        sendJson(res, 200, { path: rel, content: normalizeLf(buf.toString('utf8')) });
        return;
      }

      if (method === 'PUT' && url.pathname === '/api/doc') {
        const body = await readJsonBody(req);
        if (typeof body.path !== 'string' || typeof body.content !== 'string') {
          sendJson(res, 400, { error: 'Expected JSON body with string "path" and string "content"' });
          return;
        }
        const rel = validatePortableRelPath(body.path);
        if (!isPlaneARelPath(rel)) {
          sendJson(res, 403, { error: `Path "${rel}" is outside Plane A tiers` });
          return;
        }
        if (isDerivedCatalogRelPath(rel)) {
          sendJson(res, 400, { error: 'Derived catalog.yaml is generated automatically and cannot be edited directly' });
          return;
        }
        const content = normalizeLf(body.content);
        assertNoSecrets(content, rel);
        const abs = resolveInside(vaultDir, rel, 'UI doc save');
        assertNoSymlinkEscape(vaultDir, abs, 'UI doc save');
        if (fs.existsSync(abs)) {
          const stat = fs.statSync(abs);
          if (!stat.isFile()) {
            sendJson(res, 415, { error: `Target is not a regular file: ${rel}` });
            return;
          }
          if (fs.readFileSync(abs).includes(0)) {
            sendJson(res, 415, { error: `Binary file cannot be edited as text: ${rel}` });
            return;
          }
        }

        const result = await enqueueMutation(async () => {
          try {
            const status = await writeWithRollback(abs, content, () =>
              runCompilePipeline({
                vaultDir,
                workspaceDir,
                project: options.project,
                homeDir,
                refreshCatalog: false,
              }),
            );
            return { ok: true as const, status };
          } catch (validationErr) {
            return {
              ok: false as const,
              error: redactErrorPaths(
                validationErr instanceof Error ? validationErr.message : String(validationErr),
                vaultDir,
                homeDir,
              ),
            };
          }
        });

        if (!result.ok) {
          sendJson(res, 422, { error: `Save rolled back: ${result.error}` });
          return;
        }
        broadcast('doc-updated');
        sendJson(res, 200, { ok: true, path: rel, status: result.status });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/recall') {
        const q = (url.searchParams.get('q') ?? '').trim();
        const cfg = loadVaultConfig(vaultDir);
        const project = options.project ?? cfg.defaultProject;
        const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit') ?? '5') || 5));
        const memory = loadProjectMemory(vaultDir, project);
        const hits = q ? recall(buildRecallUnits(memory), q, { limit }) : [];
        sendJson(res, 200, { project, query: q, hits });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/lens') {
        const compiled = await runCompilePipeline({
          vaultDir,
          workspaceDir,
          project: options.project,
          homeDir,
          refreshCatalog: false,
        });
        const writes = compiled.writes.map((w) => {
          const m = measureWrite(w, compiled.ir.config.tokenEstimator);
          return {
            path: w.path,
            harness: w.harness,
            kind: w.kind,
            bytes: m.bytes,
            lines: m.lines,
            tokens: m.tokens,
            content: typeof w.content === 'string' ? w.content : `<binary ${w.content.byteLength} bytes>`,
          };
        });
        sendJson(res, 200, { project: compiled.ir.project, writes, budget: compiled.budget });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/conflicts') {
        const cfg = loadVaultConfig(vaultDir);
        const readPreview = (abs: string, missingLabel: string): string => {
          if (!fs.existsSync(abs)) return missingLabel;
          const buf = fs.readFileSync(abs);
          return buf.includes(0) ? `<binary ${buf.byteLength} bytes>` : normalizeLf(buf.toString('utf8'));
        };
        const conflicts = loadConflicts(cfg.vault.id, homeDir).map((c) => {
          const localAbs = resolveInside(vaultDir, c.relPath, 'Conflict local');
          assertNoSymlinkEscape(vaultDir, localAbs, 'Conflict local');
          const localPreview = readPreview(localAbs, '<missing locally>');
          const remotePreview = readPreview(c.remoteCopyPath, '<missing remote snapshot>');
          return { ...c, localPreview, remotePreview };
        });
        sendJson(res, 200, { vaultId: cfg.vault.id, conflicts });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/conflicts/resolve') {
        const body = await readJsonBody(req);
        const relPath = String(body.relPath ?? '');
        const keep = body.keep === 'remote' ? 'remote' : body.keep === 'local' ? 'local' : null;
        if (!relPath || !keep) {
          sendJson(res, 400, { error: 'Expected { relPath, keep: "local" | "remote" }' });
          return;
        }
        const resolved = await enqueueMutation(() =>
          resolveDriveConflict({ vaultDir, relPath, keep, device, homeDir }),
        );
        broadcast('conflict-resolved');
        sendJson(res, 200, resolved);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/sync') {
        const syncOutcome = await enqueueMutation(async () => {
          const compiled = await runCompilePipeline({
            vaultDir,
            workspaceDir,
            project: options.project,
            homeDir,
            refreshCatalog: true,
          });
          if (!compiled.ok) {
            return { ok: false as const, diagnostics: compiled.allDiagnostics };
          }
          const writeRes = await applyPlannedWrites(workspaceDir, compiled.writes, { scope: 'project', homeDir });
          return { ok: true as const, writeRes };
        });
        if (!syncOutcome.ok) {
          sendJson(res, 422, { error: 'Compile/budget errors blocked sync', diagnostics: syncOutcome.diagnostics });
          return;
        }
        broadcast('synced');
        sendJson(res, 200, { ok: true, ...syncOutcome.writeRes });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${url.pathname}` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      sendJson(res, 400, { error: redactErrorPaths(msg, vaultDir, homeDir) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4377, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (options.port ?? 4377);
  boundPort = port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    csrfToken,
    close: async () => {
      clearInterval(sseHeartbeat);
      for (const client of sseClients) client.end();
      sseClients.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
