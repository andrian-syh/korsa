import crypto from 'node:crypto';
import type { DriveSpaceMode } from '../core/types.js';
import type { OAuthFetchLike } from './gdrive-oauth.js';

export const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
export const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const MAX_MULTIPART_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  modifiedTime?: string;
  md5Checksum?: string;
  /** Computed by Drive from the content, so it also shows an edit made in Drive itself. */
  sha256Checksum?: string;
  headRevisionId?: string;
  trashed?: boolean;
  appProperties?: Record<string, string>;
}

export interface DriveChangeItem {
  fileId: string;
  removed?: boolean;
  file?: DriveFileMeta;
}

export class DriveApiError extends Error {
  readonly status: number;
  readonly reason?: string;

  constructor(status: number, message: string, reason?: string) {
    super(message);
    this.name = 'DriveApiError';
    this.status = status;
    this.reason = reason;
  }
}

export class ExpiredPageTokenError extends DriveApiError {
  constructor(status: number, message: string) {
    super(status, message, 'expiredPageToken');
    this.name = 'ExpiredPageTokenError';
  }
}

export interface DriveClientOptions {
  getAccessToken: (forceRefresh?: boolean) => Promise<string>;
  space?: DriveSpaceMode;
  fetchImpl?: OAuthFetchLike;
  sleepMs?: (ms: number) => Promise<void>;
  maxRetries?: number;
  timeoutMs?: number;
}

const FILE_FIELDS = 'id,name,mimeType,parents,modifiedTime,md5Checksum,sha256Checksum,headRevisionId,trashed,appProperties';
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_REASONS = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'backendError', 'internalError']);

function escapeDriveQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Pure-fetch Google Drive API v3 client:
 * - Flat vaultId appProperties queries (no slow recursive folder walk)
 * - files.generateIds for idempotent creates
 * - Multipart single-request uploads (<= 5 MB)
 * - Delta Changes API with explicit ExpiredPageTokenError detection
 * - Exponential backoff + Retry-After on 429/5xx, and on network errors for repeatable requests
 */
export class GoogleDriveClient {
  private readonly getAccessToken: (forceRefresh?: boolean) => Promise<string>;
  private readonly space: DriveSpaceMode;
  private readonly fetchImpl: OAuthFetchLike;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  constructor(options: DriveClientOptions) {
    this.getAccessToken = options.getAccessToken;
    this.space = options.space ?? 'drive';
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepMs = options.sleepMs ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxRetries = options.maxRetries ?? 4;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    let delayMs = 250;
    let refreshedOn401 = false;
    let forceNextToken = false;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const token = await this.getAccessToken(forceNextToken);
      forceNextToken = false;
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${token}`);

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          ...init,
          headers,
          signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        // A lost POST response may hide a completed create, so only repeatable requests retry.
        if (init.method === 'POST' || attempt === this.maxRetries) throw err;
        await this.sleepMs(delayMs);
        delayMs = Math.min(delayMs * 2, 8000);
        continue;
      }
      if (res.ok) return res;

      if (res.status === 401 && !refreshedOn401) {
        refreshedOn401 = true;
        forceNextToken = true;
        continue;
      }

      const text = await res.text();
      let reason: string | undefined;
      let msg = text;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string; errors?: Array<{ reason?: string }> } };
        msg = parsed.error?.message ?? text;
        reason = parsed.error?.errors?.[0]?.reason;
      } catch {
        // Keep raw body message.
      }

      const isRetryable =
        RETRYABLE_STATUSES.has(res.status) || (res.status === 403 && reason !== undefined && RETRYABLE_REASONS.has(reason));
      if (isRetryable && attempt < this.maxRetries) {
        const rawRetryAfter = res.headers.get('retry-after');
        let wait = 0;
        if (rawRetryAfter !== null && rawRetryAfter.trim() !== '') {
          const secs = Number(rawRetryAfter);
          if (Number.isFinite(secs) && secs >= 0) {
            wait = secs * 1000;
          } else {
            const parsedDate = Date.parse(rawRetryAfter);
            if (!Number.isNaN(parsedDate)) {
              wait = Math.max(0, parsedDate - Date.now());
            }
          }
        }
        if (rawRetryAfter === null || rawRetryAfter.trim() === '') {
          wait = Math.round(delayMs * (0.8 + Math.random() * 0.4));
        }
        await this.sleepMs(wait);
        delayMs = Math.min(delayMs * 2, 8000);
        continue;
      }

      throw new DriveApiError(res.status, `Drive API error (${res.status}): ${msg}`, reason);
    }
    throw new DriveApiError(500, 'Drive API request exhausted retries');
  }

  async ensureRootFolder(vaultId: string, folderName: string, existingFolderId?: string): Promise<string> {
    if (this.space === 'appDataFolder') return 'appDataFolder';

    if (existingFolderId) {
      try {
        const res = await this.request(
          `${DRIVE_API_BASE}/files/${encodeURIComponent(existingFolderId)}?fields=id,trashed,mimeType`,
        );
        const meta = (await res.json()) as Partial<DriveFileMeta>;
        if (meta.id && !meta.trashed && meta.mimeType === FOLDER_MIME) {
          return meta.id;
        }
      } catch (e) {
        if (!(e instanceof DriveApiError && e.status === 404)) throw e;
      }
    }

    const q = [
      `mimeType = '${FOLDER_MIME}'`,
      'trashed = false',
      `appProperties has { key='korsaVaultRoot' and value='${escapeDriveQueryValue(vaultId)}' }`,
    ].join(' and ');
    const listUrl = `${DRIVE_API_BASE}/files?spaces=${this.space}&fields=files(id,name)&q=${encodeURIComponent(q)}&pageSize=10`;
    const listRes = await this.request(listUrl);
    const listed = (await listRes.json()) as { files?: DriveFileMeta[] };
    if (listed.files && listed.files.length > 0) {
      return listed.files[0].id;
    }

    const createRes = await this.request(`${DRIVE_API_BASE}/files?fields=id`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: folderName,
        mimeType: FOLDER_MIME,
        appProperties: { korsaVaultRoot: vaultId },
      }),
    });
    const created = (await createRes.json()) as { id: string };
    return created.id;
  }

  async generateIds(count: number): Promise<string[]> {
    const safeCount = Math.max(1, Math.min(1000, count));
    const url = `${DRIVE_API_BASE}/files/generateIds?count=${safeCount}&space=${this.space}`;
    const res = await this.request(url);
    const body = (await res.json()) as { ids?: string[] };
    return body.ids ?? [];
  }

  /** Flat paginated listing of all non-trashed vault files by korsaVault appProperty. */
  async listVaultFiles(vaultId: string): Promise<DriveFileMeta[]> {
    const out: DriveFileMeta[] = [];
    let pageToken: string | undefined;
    const q = [
      'trashed = false',
      `mimeType != '${FOLDER_MIME}'`,
      `appProperties has { key='korsaVault' and value='${escapeDriveQueryValue(vaultId)}' }`,
    ].join(' and ');

    do {
      const params = new URLSearchParams({
        spaces: this.space,
        q,
        pageSize: '1000',
        fields: `nextPageToken,files(${FILE_FIELDS})`,
      });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await this.request(`${DRIVE_API_BASE}/files?${params.toString()}`);
      const body = (await res.json()) as { nextPageToken?: string; files?: DriveFileMeta[] };
      if (body.files) out.push(...body.files);
      pageToken = body.nextPageToken;
    } while (pageToken);

    return out;
  }

  async getStartPageToken(): Promise<string> {
    const res = await this.request(`${DRIVE_API_BASE}/changes/startPageToken`);
    const body = (await res.json()) as { startPageToken: string };
    return body.startPageToken;
  }

  async listChanges(pageToken: string): Promise<{ changes: DriveChangeItem[]; newStartPageToken: string }> {
    const changes: DriveChangeItem[] = [];
    let cursor: string | undefined = pageToken;
    let newStartPageToken = pageToken;

    while (cursor) {
      const params = new URLSearchParams({
        pageToken: cursor,
        spaces: this.space,
        pageSize: '1000',
        includeRemoved: 'true',
        fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
      });
      let res: Response;
      try {
        res = await this.request(`${DRIVE_API_BASE}/changes?${params.toString()}`);
      } catch (e) {
        if (
          e instanceof DriveApiError &&
          (e.status === 410 || e.status === 404 || (e.status === 400 && /pageToken|invalid/i.test(e.message)))
        ) {
          throw new ExpiredPageTokenError(e.status, e.message);
        }
        throw e;
      }

      const body = (await res.json()) as {
        nextPageToken?: string;
        newStartPageToken?: string;
        changes?: DriveChangeItem[];
      };
      if (body.changes) changes.push(...body.changes);
      if (body.newStartPageToken) newStartPageToken = body.newStartPageToken;
      cursor = body.nextPageToken;
    }

    return { changes, newStartPageToken };
  }

  async getFile(fileId: string): Promise<DriveFileMeta> {
    const res = await this.request(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(FILE_FIELDS)}`);
    return (await res.json()) as DriveFileMeta;
  }

  async downloadFile(fileId: string): Promise<Buffer> {
    const res = await this.request(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`);
    const contentLength = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      throw new DriveApiError(413, `Drive file "${fileId}" exceeds max download size (${MAX_DOWNLOAD_BYTES} bytes)`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new DriveApiError(413, `Drive file "${fileId}" exceeds max download size (${MAX_DOWNLOAD_BYTES} bytes)`);
    }
    return buf;
  }

  async upsertFile(options: {
    fileId?: string;
    preGeneratedId?: string;
    parentId: string;
    name: string;
    mimeType: string;
    content: Buffer;
    appProperties: Record<string, string>;
  }): Promise<DriveFileMeta> {
    if (options.content.byteLength > MAX_MULTIPART_UPLOAD_BYTES) {
      throw new DriveApiError(
        413,
        `File "${options.name}" (${options.content.byteLength} bytes) exceeds 5 MiB Drive multipart upload limit`,
      );
    }
    const boundary = `korsa_${crypto.randomBytes(12).toString('hex')}`;
    const metadata: Record<string, unknown> = {
      name: options.name,
      mimeType: options.mimeType,
      appProperties: options.appProperties,
    };
    const isUpdate = Boolean(options.fileId);
    if (!isUpdate) {
      metadata.parents = [options.parentId];
      if (options.preGeneratedId) metadata.id = options.preGeneratedId;
    }

    const head = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: ${options.mimeType}\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([head, options.content, tail]);

    const url = isUpdate
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(options.fileId!)}?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`;

    const res = await this.request(url, {
      method: isUpdate ? 'PATCH' : 'POST',
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      body,
    });
    return (await res.json()) as DriveFileMeta;
  }

  async trashFile(fileId: string): Promise<void> {
    await this.request(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,trashed`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
  }
}

/**
 * Bounded concurrency pool (default 4) to maximize throughput without triggering Drive per-user QPS caps.
 * After a failure it starts no new item and waits for running ones, so callers can release locks safely.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, concurrency);
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        cursor = items.length;
        throw err;
      }
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => next());
  const failed = (await Promise.allSettled(runners)).find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}
