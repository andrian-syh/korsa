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

/** Paths below a folder. The recursive option of readdir needs Node.js 20.1, and korsa supports 20.0. */
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const abs = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(abs) : entry.isFile() ? [abs] : [];
});

/** Every servable file under `web/`, keyed by URL path. A request never reaches the file system. */
export function loadStaticAssets(webDir = WEB_DIR): Map<string, StaticAsset> {
  const assets = new Map<string, StaticAsset>();
  for (const abs of walk(webDir)) {
    const contentType = CONTENT_TYPES[path.extname(abs)];
    if (!contentType) continue;
    const url = `/${toPosixRelPath(path.relative(webDir, abs))}`;
    assets.set(url === '/index.html' ? '/' : url, { body: fs.readFileSync(abs), contentType });
  }
  return assets;
}
