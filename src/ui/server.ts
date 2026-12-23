import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig } from '../core/config.js';
import { defaultDeviceSlug } from '../core/paths.js';
import { MAX_DOC_BYTES } from '../core/vault-doc.js';
import { readUiPreferences } from '../core/settings-store.js';
import { startAutoSync } from '../sync/auto-sync.js';
import { installedVersion } from '../core/version.js';
import type { OAuthFetchLike } from '../sync/gdrive-oauth.js';
import type { RunCommand } from '../core/autostart.js';
import { createBrowserAccess, createCode, proveRunning } from './access.js';
import { API_ROUTES, ApiError, BODY_LIMITS, describeError, type ApiContext } from './api.js';
import { createGoogleLogin } from './google-login.js';
import { loadStaticAssets } from './static.js';

export const STRICT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export interface UiServerOptions {
  vaultDir: string;
  workspaceDir?: string;
  project?: string;
  homeDir?: string;
  port?: number;
  device?: string;
  /** Replaces the network of Google in tests. */
  fetchImpl?: OAuthFetchLike;
  /** Replaces the scheduler of the operating system in tests. */
  runCommand?: RunCommand;
  /** Runs when `korsa ui stop` or a restart asks this server to end. Without it both are refused. */
  onStop?: (restart: boolean) => void;
  /** Replaces the version on disk in tests. */
  installedVersion?: () => string | undefined;
}

export interface RunningUiServer {
  url: string;
  port: number;
  /** Gives one browser access, once. */
  loginUrl: string;
  csrfToken: string;
  close: () => Promise<void>;
}

export const DEFAULT_UI_PORT = 4377;

/** A 2 MB document grows when it is escaped as JSON. */
const MAX_BODY_BYTES = 2 * MAX_DOC_BYTES;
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

function sendJson(res: http.ServerResponse, status: number, payload: unknown, etag?: string): void {
  setSecurityHeaders(res);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...(etag ? { etag } : {}) });
  res.end(`${JSON.stringify(payload)}\n`);
}

function sendHtml(res: http.ServerResponse, status: number, html: string | Buffer, cookie?: string): void {
  setSecurityHeaders(res);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...(cookie ? { 'set-cookie': cookie } : {}) });
  res.end(html);
}

/** Puts the saved look on <html>, so the first paint already has the right theme and size. */
function renderPage(page: Buffer, homeDir: string): string {
  const look = readUiPreferences(homeDir);
  const attributes = `data-theme="${look['ui.theme']}" data-accent="${look['ui.accent']}" data-text="${look['ui.textSize']}" data-density="${look['ui.density']}"`;
  return page.toString('utf8').replace('<html lang="en">', `<html lang="en" ${attributes}>`);
}

function readJsonBody(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > limit) {
        // The rest is read and dropped, so that the browser gets the answer instead of a broken connection.
        chunks.length = 0;
        reject(new ApiError(413, 'failed', `Request body exceeds the limit of ${limit} bytes`));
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
  const access = createBrowserAccess(homeDir);
  const assets = loadStaticAssets();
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
  let boundPort = options.port ?? DEFAULT_UI_PORT;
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

  const api: ApiContext = {
    vaultDir,
    workspaceDir,
    homeDir,
    // Read each time, because the Settings page can rename the device.
    get device() {
      return defaultDeviceSlug(options.device, loadMachineConfig(homeDir).deviceId);
    },
    csrfToken,
    project: options.project,
    google: createGoogleLogin(homeDir, () => broadcast('sync-changed'), options.fetchImpl),
    sync: () => ({ vaultDir, homeDir, device: api.device, fetchImpl: options.fetchImpl }),
    autostart: {
      get port() {
        return boundPort;
      },
      extraArgs: [
        ...(options.workspaceDir && workspaceDir !== vaultDir ? ['--workspace', workspaceDir] : []),
        ...(options.homeDir && homeDir !== path.resolve(os.homedir()) ? ['--home', homeDir] : []),
        ...(options.project ? ['--project', options.project] : []),
        ...(options.device ? ['--device-id', options.device] : []),
      ],
      run: options.runCommand,
    },
    installedVersion: options.installedVersion ?? installedVersion,
    restart: options.onStop && (() => options.onStop?.(true)),
    enqueue: enqueueMutation,
    broadcast,
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (!isAllowedHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: 'Forbidden Host header (DNS rebinding guard)' });
        return;
      }

      const allowed = access.isAllowed(req.headers.cookie);
      if (method === 'GET' && url.pathname === '/login') {
        if (!access.claim(url.searchParams.get('code'), 'login', boundPort) && !allowed) {
          sendHtml(res, 401, renderPage(assets.get('/locked.html')!.body, homeDir));
          return;
        }
        // Not a redirect: browsers hold back a SameSite=Strict cookie when another app or page started the visit.
        sendHtml(res, 200, '<!DOCTYPE html><html lang="en"><title>korsa</title><meta http-equiv="refresh" content="0;url=/"><a href="/">Open the dashboard</a></html>', access.cookie);
        return;
      }
      if (method === 'GET' && url.pathname === '/running') {
        sendJson(res, 200, proveRunning(access.key, boundPort, url.searchParams.get('nonce') ?? '', vaultDir));
        return;
      }
      if (method === 'POST' && url.pathname === '/stop') {
        const { onStop } = options;
        if (!onStop || !access.claim(url.searchParams.get('code'), 'stop', boundPort)) {
          sendJson(res, 403, { error: 'Missing or invalid stop code' });
          return;
        }
        res.once('finish', () => onStop(false));
        sendJson(res, 200, { ok: true });
        return;
      }
      if (!allowed && url.pathname.startsWith('/api/')) {
        sendJson(res, 401, { code: 'locked', error: 'This browser has no access. Open the link that "korsa ui" prints.' });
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

      const asset = method === 'GET' ? assets.get(url.pathname) : undefined;
      if (asset && url.pathname === '/') {
        if (allowed) sendHtml(res, 200, renderPage(asset.body, homeDir), access.cookie);
        else sendHtml(res, 401, renderPage(assets.get('/locked.html')!.body, homeDir));
        return;
      }
      if (asset) {
        setSecurityHeaders(res);
        res.writeHead(200, { 'content-type': asset.contentType });
        res.end(asset.body);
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

      const route = `${method} ${url.pathname}`;
      if (Object.hasOwn(API_ROUTES, route)) {
        const body = method === 'GET' ? {} : await readJsonBody(req, BODY_LIMITS[route]);
        const result = await API_ROUTES[route](api, { query: url.searchParams, body, ifMatch: req.headers['if-match'] });
        if (result.after) res.once('finish', result.after);
        if (result.download) {
          setSecurityHeaders(res);
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${result.download.name}"` });
          res.end(result.download.content);
          return;
        }
        sendJson(res, 200, result.body, result.etag);
        return;
      }

      sendJson(res, 404, { error: `Not found: ${url.pathname}` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const { status, code, extra } = describeError(e);
      sendJson(res, status, { ...extra, code, error: redactErrorPaths(msg, vaultDir, homeDir) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? DEFAULT_UI_PORT, '127.0.0.1', () => resolve());
  });

  // Only now: a server that found its port in use must not sync in the background.
  const autoSync = startAutoSync(api.sync, () => broadcast('sync-changed'));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (options.port ?? DEFAULT_UI_PORT);
  boundPort = port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    loginUrl: `http://127.0.0.1:${port}/login?code=${createCode(access.key, 'login', port)}`,
    csrfToken,
    close: async () => {
      clearInterval(sseHeartbeat);
      autoSync.stop();
      for (const client of sseClients) client.end();
      sseClients.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
