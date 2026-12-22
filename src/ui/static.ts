import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toPosixRelPath } from '../core/paths.js';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export interface StaticAsset {
  body: Buffer;
  contentType: string;
}

export const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');

/** Every servable file under `web/`, keyed by URL path. A request never reaches the file system. */
export function loadStaticAssets(webDir = WEB_DIR): Map<string, StaticAsset> {
  const assets = new Map<string, StaticAsset>();
  for (const entry of fs.readdirSync(webDir, { recursive: true, withFileTypes: true })) {
    const contentType = CONTENT_TYPES[path.extname(entry.name)];
    if (!entry.isFile() || !contentType) continue;
    const abs = path.join(entry.parentPath ?? entry.path, entry.name);
    const url = `/${toPosixRelPath(path.relative(webDir, abs))}`;
    assets.set(url === '/index.html' ? '/' : url, { body: fs.readFileSync(abs), contentType });
  }
  return assets;
}
