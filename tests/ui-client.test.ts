import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadStaticAssets, WEB_DIR } from '../src/ui/static.js';

const assets = loadStaticAssets();
const text = (url: string) => assets.get(url)!.body.toString('utf8');
const urls = (ext: string) => [...assets.keys()].filter((u) => u.endsWith(ext));

test('Dashboard files run under the strict CSP and every file they reference exists', () => {
  const html = text('/');
  assert.doesNotMatch(html, /\s(?:style|on[a-z]+)=/i);
  assert.doesNotMatch(html, /<style|<script(?![^>]*\ssrc=)/i);
  for (const [, ref] of html.matchAll(/(?:href|src)="(\/[^"]+)"/g)) assert.ok(assets.has(ref), `index.html: ${ref}`);

  const icons = new Set([...text('/icons.svg').matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  for (const url of urls('.js')) {
    const js = text(url);
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|\bstyle:\s*['"]/, url);
    for (const [, ref] of js.matchAll(/from '(\.[^']+)'/g)) {
      assert.ok(assets.has(path.posix.join(path.posix.dirname(url), ref)), `${url}: ${ref}`);
    }
    for (const [, name] of js.matchAll(/(?:\bicon\(|iconName = )'([^']+)'/g)) assert.ok(icons.has(name), `${url}: icon ${name}`);
  }
  for (const url of urls('.css')) {
    for (const [, ref] of text(url).matchAll(/url\("([^"]+)"\)/g)) assert.ok(assets.has(ref), `${url}: ${ref}`);
    if (url !== '/css/tokens.css') assert.doesNotMatch(text(url), /#[0-9a-f]{3,8}\b/i, `${url} must use tokens, not raw colours`);
  }
  assert.ok(!assets.has('/fonts/LICENSE-inter.txt'));
});

test('Colour tokens keep WCAG AA contrast', () => {
  const vars = new Map([...text('/css/tokens.css').matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const resolve = (name: string): string => {
    const value = vars.get(name) ?? assert.fail(`unknown token ${name}`);
    const ref = /^var\(--([\w-]+)\)$/.exec(value);
    return ref ? resolve(ref[1]) : value;
  };
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(resolve(a)), luminance(resolve(b))].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const atLeast = (min: number, fg: string, ...backgrounds: string[]) => {
    for (const bg of backgrounds) assert.ok(ratio(fg, bg) >= min, `${fg} on ${bg}: ${ratio(fg, bg).toFixed(2)}`);
  };
  const surfaces = ['surface-page', 'surface-card', 'surface-selected', 'surface-hover'];
  atLeast(4.5, 'text', ...surfaces, 'ok-surface', 'warn-surface', 'danger-surface');
  atLeast(4.5, 'text-heading', ...surfaces);
  atLeast(4.5, 'text-muted', ...surfaces);
  atLeast(4.5, 'action', 'surface-page', 'surface-card');
  atLeast(4.5, 'on-action', 'action', 'action-hover', 'danger', 'danger-hover');
  atLeast(4.5, 'text-on-inverse', 'surface-inverse');
  atLeast(4.5, 'text-on-inverse-muted', 'surface-inverse');
  atLeast(4.5, 'ok', 'surface-card', 'ok-surface');
  atLeast(4.5, 'warn', 'surface-card', 'warn-surface');
  atLeast(4.5, 'danger', 'surface-card', 'danger-surface');
  atLeast(3, 'border-control', ...surfaces);
});

test('Line diff rebuilds both versions exactly', async () => {
  const { lineDiff } = (await import(pathToFileURL(path.join(WEB_DIR, 'js', 'diff.js')).href)) as {
    lineDiff: (a: string, b: string) => Array<{ type: string; text: string }> | null;
  };
  const cases = [
    ['', ''], ['a', 'a'], ['', 'a\nb'], ['a\nb\n', ''], ['a\nb\nc', 'a\nx\nc'],
    ['a\nb\nc\nd', 'b\nd\na'], ['x\nx\nx', 'x\nx'], ['1\n2\n3', '0\n1\n2\n3\n4'],
  ];
  for (const [before, after] of cases) {
    const diff = lineDiff(before, after)!;
    const side = (skip: string) => diff.filter((l) => l.type !== skip).map((l) => l.text).join('\n');
    assert.equal(side('+'), before);
    assert.equal(side('-'), after);
  }
  const lines = (tag: string) => Array.from({ length: 2100 }, (_, i) => `${tag}${i}`).join('\n');
  assert.equal(lineDiff(lines('a'), lines('b')), null);
});

test('Static assets come from a fixed map, so no request path reaches the file system', () => {
  assert.ok(fs.existsSync(path.join(WEB_DIR, 'index.html')));
  for (const probe of ['/../server.js', '/index.html', '/LICENSE-lucide.txt', '/js/../../server.js']) assert.ok(!assets.has(probe));
});
