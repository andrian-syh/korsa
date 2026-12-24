/** In-memory Google Drive v3 server shared by sync tests. */
import { createHash } from 'node:crypto';

interface StoredRemoteFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  modifiedTime: string;
  headRevisionId: string;
  trashed: boolean;
  appProperties: Record<string, string>;
  content: Buffer;
}

export class FakeGoogleDriveServer {
  files = new Map<string, StoredRemoteFile>();
  changes: Array<{ seq: number; fileId: string; removed: boolean }> = [];
  seq = 1;
  idCounter = 1;
  expireTokenOnce = false;
  fail429Once = false;

  private parseMultipart(contentType: string, body: Buffer): { meta: Record<string, unknown>; content: Buffer } {
    const m = /boundary=([^\s;]+)/.exec(contentType);
    if (!m) throw new Error(`Missing boundary in ${contentType}`);
    const sep = `--${m[1]}`;
    const raw = body.toString('latin1');
    const parts = raw.split(sep).slice(1, -1);
    const metaPart = parts[0].split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '');
    const dataPart = parts[1].split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n$/, '');
    return {
      meta: JSON.parse(Buffer.from(metaPart, 'latin1').toString('utf8')) as Record<string, unknown>,
      content: Buffer.from(dataPart, 'latin1'),
    };
  }

  private toMeta(f: StoredRemoteFile) {
    return {
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      parents: f.parents,
      modifiedTime: f.modifiedTime,
      headRevisionId: f.headRevisionId,
      sha256Checksum: createHash('sha256').update(f.content).digest('hex'),
      trashed: f.trashed,
      appProperties: f.appProperties,
    };
  }

  fetchImpl = async (input: string, init?: RequestInit): Promise<Response> => {
    if (this.fail429Once) {
      this.fail429Once = false;
      return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    }

    // Drive refuses a property whose key and value take more than 124 bytes together.
    const sent = init?.body === undefined ? '' : Buffer.isBuffer(init.body) ? init.body.toString('utf8') : String(init.body);
    const properties = JSON.parse(/"appProperties":(\{[^}]*\})/.exec(sent)?.[1] ?? '{}') as Record<string, string>;
    if (Object.entries(properties).some(([key, value]) => Buffer.byteLength(key + value) > 124)) {
      return new Response(JSON.stringify({ error: { message: 'The custom property is too long' } }), { status: 403, headers: { 'content-type': 'application/json' } });
    }

    const url = new URL(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.pathname.endsWith('/files/generateIds')) {
      const count = Number(url.searchParams.get('count') ?? '1');
      const ids = Array.from({ length: count }, () => `gen_${this.idCounter++}`);
      return new Response(JSON.stringify({ ids }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.pathname.endsWith('/changes/startPageToken')) {
      return new Response(JSON.stringify({ startPageToken: String(this.seq) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.pathname.endsWith('/changes')) {
      if (this.expireTokenOnce) {
        this.expireTokenOnce = false;
        return new Response(JSON.stringify({ error: { message: 'Invalid pageToken' } }), {
          status: 410,
          headers: { 'content-type': 'application/json' },
        });
      }
      const since = Number(url.searchParams.get('pageToken') ?? '1');
      const delta = this.changes.filter((c) => c.seq >= since).map((c) => {
        const f = this.files.get(c.fileId);
        return { fileId: c.fileId, removed: c.removed, file: f ? this.toMeta(f) : undefined };
      });
      return new Response(JSON.stringify({ newStartPageToken: String(this.seq), changes: delta }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Upload endpoints (multipart create/update).
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      const ct = new Headers(init?.headers).get('content-type') ?? '';
      const rawBuf = Buffer.isBuffer(init?.body) ? init.body : Buffer.from(String(init?.body ?? ''));
      const { meta, content } = this.parseMultipart(ct, rawBuf);
      const segments = url.pathname.split('/');
      const isPatch = method === 'PATCH';
      const fileId = isPatch ? decodeURIComponent(segments[segments.length - 1]) : String(meta.id ?? `file_${this.idCounter++}`);
      const existing = this.files.get(fileId);
      const rev = `rev_${this.seq}`;
      const record: StoredRemoteFile = {
        id: fileId,
        name: String(meta.name ?? existing?.name ?? fileId),
        mimeType: String(meta.mimeType ?? existing?.mimeType ?? 'application/octet-stream'),
        parents: (meta.parents as string[] | undefined) ?? existing?.parents,
        modifiedTime: new Date(Date.now() + this.seq * 1000).toISOString(),
        headRevisionId: rev,
        trashed: false,
        appProperties: {
          ...(existing?.appProperties ?? {}),
          ...((meta.appProperties as Record<string, string> | undefined) ?? {}),
        },
        content,
      };
      this.files.set(fileId, record);
      this.changes.push({ seq: this.seq++, fileId, removed: false });
      return new Response(JSON.stringify(this.toMeta(record)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Metadata / list / download / trash endpoints.
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const vaultMatch = /key='korsaVault' and value='([^']+)'/.exec(q);
      const rootMatch = /key='korsaVaultRoot' and value='([^']+)'/.exec(q);
      const list = [...this.files.values()].filter((f) => {
        if (f.trashed) return false;
        if (rootMatch) return f.appProperties.korsaVaultRoot === rootMatch[1];
        if (vaultMatch) return f.appProperties.korsaVault === vaultMatch[1];
        return true;
      });
      return new Response(JSON.stringify({ files: list.map((f) => this.toMeta(f)) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const id = `folder_${this.idCounter++}`;
      const rec: StoredRemoteFile = {
        id,
        name: String(meta.name ?? 'Korsa'),
        mimeType: String(meta.mimeType ?? 'application/vnd.google-apps.folder'),
        modifiedTime: new Date().toISOString(),
        headRevisionId: `rev_${this.seq}`,
        trashed: false,
        appProperties: (meta.appProperties as Record<string, string>) ?? {},
        content: Buffer.alloc(0),
      };
      this.files.set(id, rec);
      this.seq++;
      return new Response(JSON.stringify(this.toMeta(rec)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (fileMatch) {
      const fileId = decodeURIComponent(fileMatch[1]);
      const rec = this.files.get(fileId);
      if (!rec) return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
      if (method === 'GET' && url.searchParams.get('alt') === 'media') {
        return new Response(new Uint8Array(rec.content), { status: 200 });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify(this.toMeta(rec)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'PATCH') {
        const patch = JSON.parse(String(init?.body ?? '{}')) as { trashed?: boolean };
        if (patch.trashed !== undefined) rec.trashed = patch.trashed;
        this.changes.push({ seq: this.seq++, fileId, removed: Boolean(rec.trashed) });
        return new Response(JSON.stringify(this.toMeta(rec)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }

    return new Response(`Unhandled fake Drive route ${method} ${url.pathname}`, { status: 404 });
  };
}
