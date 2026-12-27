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

function findLogoPath(webDir = WEB_DIR): string | undefined {
  const candidates = [
    path.join(webDir, 'favicon.svg'),
    path.resolve(webDir, '../../../assets/logo.svg'),
    path.resolve(webDir, '../../../../assets/logo.svg'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

/** Reads the single-source logo, falling back to `assets/logo.svg` when running directly from `src/`. */
export function readLogoSvg(webDir = WEB_DIR): Buffer {
  const logo = findLogoPath(webDir);
  if (!logo) throw new Error('Could not locate Korsa logo (favicon.svg or assets/logo.svg)');
  return fs.readFileSync(logo);
}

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
  if (!assets.has('/favicon.svg') && findLogoPath(webDir)) {
    assets.set('/favicon.svg', { body: readLogoSvg(webDir), contentType: CONTENT_TYPES['.svg'] });
  }
  return assets;
}
