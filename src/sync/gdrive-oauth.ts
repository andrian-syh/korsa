import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { atomicWriteFileSync } from '../core/fs-atomic.js';
import { resolvePlaneBPaths } from '../core/paths.js';
import type { DriveSpaceMode } from '../core/types.js';

export const GDRIVE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GDRIVE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GDRIVE_DEVICE_CODE_URL = 'https://oauth2.googleapis.com/device/code';
export const GDRIVE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

export const SCOPE_DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
export const SCOPE_DRIVE_APPDATA = 'https://www.googleapis.com/auth/drive.appdata';

/**
 * Public Desktop OAuth Client ID for official Korsa releases (Option A — non-sensitive drive.file scope).
 * Override via KORSA_GDRIVE_CLIENT_ID / --client-id (BYOC escape hatch).
 */
export const OFFICIAL_GDRIVE_CLIENT_ID = '';

export interface StoredDriveAuth {
  version: 1;
  clientId: string;
  /** Google refuses a Desktop client without its secret, although its documents call the secret optional. */
  clientSecret?: string;
  scope: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  tokenType: string;
  accountEmail?: string;
}

export interface OAuthFetchLike {
  (input: string, init?: RequestInit): Promise<Response>;
}

export interface DeviceCodePrompt {
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

export function scopeForDriveSpace(space: DriveSpaceMode = 'drive'): string {
  return space === 'appDataFolder' ? SCOPE_DRIVE_APPDATA : SCOPE_DRIVE_FILE;
}

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

export function resolveOAuthClientCredentials(options?: {
  clientId?: string;
  clientSecret?: string;
  env?: NodeJS.ProcessEnv;
  stored?: StoredDriveAuth | null;
}): { clientId: string; clientSecret?: string } {
  const env = options?.env ?? process.env;
  const clientId =
    options?.clientId?.trim() ||
    env.KORSA_GDRIVE_CLIENT_ID?.trim() ||
    options?.stored?.clientId?.trim() ||
    OFFICIAL_GDRIVE_CLIENT_ID;
  const clientSecret =
    options?.clientSecret?.trim() ||
    env.KORSA_GDRIVE_CLIENT_SECRET?.trim() ||
    options?.stored?.clientSecret?.trim() ||
    undefined;

  if (!clientId) {
    throw new Error(
      'Missing Google Drive OAuth Client ID. Pass --client-id <id> and --client-secret <secret>, or set KORSA_GDRIVE_CLIENT_ID and KORSA_GDRIVE_CLIENT_SECRET.',
    );
  }
  return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}

export function loadStoredDriveAuth(homeDir?: string): StoredDriveAuth | null {
  const { authFile } = resolvePlaneBPaths({ homeDir });
  if (!fs.existsSync(authFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(authFile, 'utf8')) as Partial<StoredDriveAuth>;
    if (
      parsed.version !== 1 ||
      typeof parsed.clientId !== 'string' ||
      typeof parsed.refreshToken !== 'string' ||
      typeof parsed.accessToken !== 'string'
    ) {
      return null;
    }
    return parsed as StoredDriveAuth;
  } catch {
    return null;
  }
}

export function saveStoredDriveAuth(auth: StoredDriveAuth, homeDir?: string): string {
  const { authFile } = resolvePlaneBPaths({ homeDir });
  atomicWriteFileSync(authFile, `${JSON.stringify(auth, null, 2)}\n`, 0o600);
  return authFile;
}

export function clearStoredDriveAuth(homeDir?: string): boolean {
  const { authFile } = resolvePlaneBPaths({ homeDir });
  if (!fs.existsSync(authFile)) return false;
  fs.unlinkSync(authFile);
  return true;
}

const OAUTH_TIMEOUT_MS = 20_000;
const inFlightRefresh = new Map<string, Promise<StoredDriveAuth>>();

async function postForm(
  url: string,
  params: Record<string, string>,
  fetchImpl: OAuthFetchLike,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const body = new URLSearchParams(params);
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

/**
 * Tier 1 & Tier 3 OAuth: Loopback 127.0.0.1 ephemeral-port authorization code flow with PKCE S256 + state CSRF check.
 */
export async function loginWithLoopbackPkce(options: {
  clientId: string;
  clientSecret?: string;
  scope: string;
  homeDir?: string;
  timeoutMs?: number;
  fetchImpl?: OAuthFetchLike;
  onAuthorizeUrl: (url: string) => void | Promise<void>;
}): Promise<StoredDriveAuth> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const { verifier, challenge } = generatePkcePair();
  const state = crypto.randomBytes(16).toString('hex');

  const code = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.closeAllConnections?.();
      server.close();
      fn();
    };

    const server = http.createServer((req, res) => {
      const host = (req.headers.host ?? '').trim().toLowerCase();
      if (host && !/^127\.0\.0\.1(?::\d+)?$/.test(host) && !/^localhost(?::\d+)?$/.test(host)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('Forbidden host');
        return;
      }
      // Any program on this computer can call this server, so nothing it sends may stop the sign-in.
      const reqUrl = URL.canParse(`http://127.0.0.1${req.url}`) ? new URL(`http://127.0.0.1${req.url}`) : null;
      if (reqUrl?.pathname !== '/callback') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
        return;
      }
      const errParam = reqUrl.searchParams.get('error');
      const returnedState = reqUrl.searchParams.get('state');
      const returnedCode = reqUrl.searchParams.get('code');

      const expectedBuf = Buffer.from(state, 'utf8');
      const actualBuf = Buffer.from(returnedState ?? '', 'utf8');
      const stateValid = expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);
      if (!stateValid || (!returnedCode && !errParam)) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body><h2>This is not the sign-in korsa is waiting for</h2><p>Return to the Google page, or start the sign-in again.</p></body></html>');
        return;
      }
      if (errParam || !returnedCode) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><body><h2>Korsa sign-in cancelled</h2><p>You can close this tab.</p></body></html>');
        finish(() => reject(new Error(`Google OAuth denied: ${errParam}`)));
        return;
      }

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h2>Korsa connected to Google Drive</h2><p>You may close this tab and return to korsa.</p></body></html>');
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      finish(() => resolve({ code: returnedCode, redirectUri: `http://127.0.0.1:${port}/callback` }));
    });

    const timer = setTimeout(() => {
      finish(() => reject(new Error('Google Drive OAuth login timed out waiting for browser callback')));
    }, timeoutMs);

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const authUrl = new URL(GDRIVE_AUTH_URL);
      authUrl.searchParams.set('client_id', options.clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', options.scope);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('state', state);
      Promise.resolve(options.onAuthorizeUrl(authUrl.toString())).catch((e) =>
        finish(() => reject(e instanceof Error ? e : new Error(String(e)))),
      );
    });

    server.on('error', (err) => finish(() => reject(err)));
  });

  const tokenParams: Record<string, string> = {
    code: code.code,
    client_id: options.clientId,
    redirect_uri: code.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: verifier,
  };
  if (options.clientSecret) tokenParams.client_secret = options.clientSecret;

  const { status, data } = await postForm(GDRIVE_TOKEN_URL, tokenParams, fetchImpl);
  if (status >= 400 || typeof data.access_token !== 'string') {
    throw new Error(`OAuth token exchange failed (${status}): ${String(data.error_description ?? data.error ?? 'unknown')}`);
  }
  if (typeof data.refresh_token !== 'string' || !data.refresh_token) {
    throw new Error('Google OAuth did not return a refresh_token; revoke Korsa app access and run "korsa cloud login" again.');
  }

  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;
  const auth: StoredDriveAuth = {
    version: 1,
    clientId: options.clientId,
    ...(options.clientSecret ? { clientSecret: options.clientSecret } : {}),
    scope: typeof data.scope === 'string' ? data.scope : options.scope,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
    tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
  };
  saveStoredDriveAuth(auth, options.homeDir);
  return auth;
}

/**
 * Tier 2 OAuth (Headless / SSH / WSL): RFC 8628 Google Device Authorization Grant.
 * Officially supports drive.file and drive.appdata scopes without needing localhost redirect.
 */
export async function loginWithDeviceFlow(options: {
  clientId: string;
  clientSecret?: string;
  scope: string;
  homeDir?: string;
  fetchImpl?: OAuthFetchLike;
  sleepMs?: (ms: number) => Promise<void>;
  onUserCode: (prompt: DeviceCodePrompt) => void | Promise<void>;
}): Promise<StoredDriveAuth> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleepMs ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const start = await postForm(
    GDRIVE_DEVICE_CODE_URL,
    { client_id: options.clientId, scope: options.scope },
    fetchImpl,
  );
  if (start.status >= 400 || typeof start.data.device_code !== 'string' || typeof start.data.user_code !== 'string') {
    throw new Error(
      `Device authorization request failed (${start.status}): ${String(start.data.error_description ?? start.data.error ?? 'unknown')}`,
    );
  }

  const deviceCode = start.data.device_code;
  const userCode = start.data.user_code;
  const verificationUrl = String(start.data.verification_url ?? start.data.verification_uri ?? 'https://www.google.com/device');
  const expiresIn = typeof start.data.expires_in === 'number' ? start.data.expires_in : 1800;
  let intervalSec = typeof start.data.interval === 'number' ? Math.max(1, start.data.interval) : 5;

  await options.onUserCode({ userCode, verificationUrl, expiresIn, interval: intervalSec });

  const deadline = Date.now() + expiresIn * 1000;
  while (Date.now() < deadline) {
    await sleep(intervalSec * 1000);
    const pollParams: Record<string, string> = {
      client_id: options.clientId,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    };
    if (options.clientSecret) pollParams.client_secret = options.clientSecret;

    const poll = await postForm(GDRIVE_TOKEN_URL, pollParams, fetchImpl);
    if (poll.status === 200 && typeof poll.data.access_token === 'string') {
      const tokenExpiresIn = typeof poll.data.expires_in === 'number' ? poll.data.expires_in : 3600;
      const auth: StoredDriveAuth = {
        version: 1,
        clientId: options.clientId,
        ...(options.clientSecret ? { clientSecret: options.clientSecret } : {}),
        scope: typeof poll.data.scope === 'string' ? poll.data.scope : options.scope,
        accessToken: poll.data.access_token,
        refreshToken: String(poll.data.refresh_token ?? ''),
        expiresAt: Date.now() + Math.max(60, tokenExpiresIn - 60) * 1000,
        tokenType: typeof poll.data.token_type === 'string' ? poll.data.token_type : 'Bearer',
      };
      if (!auth.refreshToken) {
        throw new Error('Device OAuth flow succeeded but no refresh_token was returned');
      }
      saveStoredDriveAuth(auth, options.homeDir);
      return auth;
    }

    const errCode = String(poll.data.error ?? '');
    if (errCode === 'authorization_pending') continue;
    if (errCode === 'slow_down') {
      intervalSec += 5;
      continue;
    }
    if (errCode === 'access_denied') {
      throw new Error('Google Drive device authorization was denied by user');
    }
    if (errCode === 'expired_token') {
      throw new Error('Google Drive device authorization code expired; run "korsa cloud login --device" again');
    }
    throw new Error(`Device authorization failed (${poll.status}): ${String(poll.data.error_description ?? errCode)}`);
  }

  throw new Error('Google Drive device authorization timed out');
}

export async function getValidAccessToken(options?: {
  homeDir?: string;
  fetchImpl?: OAuthFetchLike;
  nowMs?: number;
  forceRefresh?: boolean;
}): Promise<StoredDriveAuth> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const nowMs = options?.nowMs ?? Date.now();
  const stored = loadStoredDriveAuth(options?.homeDir);
  if (!stored) {
    throw new Error('Not signed in to Google Drive. Run "korsa cloud login" (or "korsa cloud login --device" on headless machines).');
  }

  if (!options?.forceRefresh && stored.expiresAt > nowMs + 30_000) {
    return stored;
  }

  const key = resolvePlaneBPaths({ homeDir: options?.homeDir }).authFile;
  const existing = inFlightRefresh.get(key);
  if (existing) {
    return existing;
  }

  const refreshPromise = (async () => {
    const refreshParams: Record<string, string> = {
      client_id: stored.clientId,
      refresh_token: stored.refreshToken,
      grant_type: 'refresh_token',
    };
    if (stored.clientSecret) refreshParams.client_secret = stored.clientSecret;

    const { status, data } = await postForm(GDRIVE_TOKEN_URL, refreshParams, fetchImpl);
    if (status >= 400 || typeof data.access_token !== 'string') {
      const errCode = String(data.error ?? '');
      if (errCode === 'invalid_grant') {
        throw new Error('Google Drive refresh token expired or revoked (invalid_grant). Run "korsa cloud login" to reconnect.');
      }
      throw new Error(`Failed to refresh Google Drive token (${status}): ${String(data.error_description ?? errCode)}`);
    }

    const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;
    const updated: StoredDriveAuth = {
      ...stored,
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : stored.refreshToken,
      expiresAt: nowMs + Math.max(60, expiresIn - 60) * 1000,
    };
    saveStoredDriveAuth(updated, options?.homeDir);
    return updated;
  })();

  inFlightRefresh.set(key, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    inFlightRefresh.delete(key);
  }
}

export async function revokeDriveAuth(options?: {
  homeDir?: string;
  fetchImpl?: OAuthFetchLike;
}): Promise<boolean> {
  const stored = loadStoredDriveAuth(options?.homeDir);
  if (!stored) return false;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    await postForm(GDRIVE_REVOKE_URL, { token: stored.refreshToken || stored.accessToken }, fetchImpl);
  } catch {
    // Best-effort remote revocation; always clear local credentials.
  }
  return clearStoredDriveAuth(options?.homeDir);
}
