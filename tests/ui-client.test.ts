import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { SETTINGS } from '../src/core/settings.js';
import { loadStaticAssets, WEB_DIR } from '../src/ui/static.js';

const assets = loadStaticAssets();
const text = (url: string) => assets.get(url)!.body.toString('utf8');
const urls = (ext: string) => [...assets.keys()].filter((u) => u.endsWith(ext));

test('Dashboard files run under the strict CSP and every file they reference exists', () => {
  const html = text('/');
  assert.doesNotMatch(html, /\s(?:style|on[a-z]+)=/i);
  assert.doesNotMatch(html, /<style|<script(?![^>]*\ssrc=)/i);
  for (const [, ref] of html.matchAll(/(?:href|src)="(\/[^"]+)"/g)) assert.ok(assets.has(ref), `index.html: ${ref}`);

  const views = /const VIEWS = \{ ([^}]+) \}/.exec(text('/js/main.js'))![1].split(', ');
  const used = new Set([...views, 'ok', 'warn', 'error', 'info', 'off']);
  const icons = new Set([...text('/icons.svg').matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  for (const url of urls('.js')) {
    const js = text(url);
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|\bstyle:\s*['"]/, url);
    for (const [, ref] of js.matchAll(/from '(\.[^']+)'/g)) {
      assert.ok(assets.has(path.posix.join(path.posix.dirname(url), ref)), `${url}: ${ref}`);
    }
    for (const [, name] of js.matchAll(/\bicon\('([^']+)'/g)) used.add(name);
  }
  for (const url of urls('.css')) {
    for (const [, ref] of text(url).matchAll(/url\("([^"]+)"\)/g)) assert.ok(assets.has(ref), `${url}: ${ref}`);
    if (url !== '/css/tokens.css') assert.doesNotMatch(text(url), /#[0-9a-f]{3,8}\b/i, `${url} must use tokens, not raw colours`);
  }
  assert.deepEqual([...icons].sort(), [...used].sort(), 'icons.svg must hold exactly the icons in use');
  assert.ok(!assets.has('/fonts/LICENSE-plus-jakarta-sans.txt'));
});

test('Every theme and accent keeps WCAG AA contrast', () => {
  const css = text('/css/tokens.css');
  const read = (block: string) => new Map([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const base = read(css.slice(css.indexOf(':root {'), css.indexOf('\n  }\n')));
  const accents = [...css.matchAll(/data-accent="(\w+)"\] \{([^}]+)\}/g)].map((m) => [m[1], read(m[2])] as const);
  const known = SETTINGS.find((s) => s.key === 'ui.accent')!.type as { options: readonly string[] };
  assert.deepEqual(accents.map(([name]) => name).sort(), [...known.options].sort());

  for (const [accent, overrides] of accents) {
    for (const side of [0, 1]) checkContrast(new Map([...base, ...overrides]), side, `${accent} ${side ? 'dark' : 'light'}`);
  }
});

function checkContrast(vars: Map<string, string>, side: number, theme: string): void {
  const resolve = (name: string): string => evaluate(vars.get(name) ?? assert.fail(`unknown token ${name}`));
  const evaluate = (value: string): string => {
    const themed = /^light-dark\((#\w+), (#\w+)\)$/.exec(value);
    if (themed) return themed[1 + side];
    const mixed = /^color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, var\(--([\w-]+)\)\)$/.exec(value);
    if (mixed) {
      const [a, b] = [resolve(mixed[1]), resolve(mixed[3])];
      const share = Number(mixed[2]) / 100;
      const channel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
      return `#${[1, 3, 5].map((i) => Math.round(channel(a, i) * share + channel(b, i) * (1 - share)).toString(16).padStart(2, '0')).join('')}`;
    }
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
    for (const bg of backgrounds) assert.ok(ratio(fg, bg) >= min, `${theme}: ${fg} on ${bg}: ${ratio(fg, bg).toFixed(2)}`);
  };
  const surfaces = ['surface-page', 'surface-card', 'surface-selected', 'surface-hover'];
  atLeast(4.5, 'text', ...surfaces, 'ok-surface', 'warn-surface', 'danger-surface');
  atLeast(4.5, 'text-heading', ...surfaces);
  atLeast(4.5, 'text-muted', ...surfaces);
  atLeast(4.5, 'link', ...surfaces, 'warn-surface', 'ok-surface', 'danger-surface');
  atLeast(4.5, 'on-action', 'action', 'action-hover', 'danger-fill', 'danger-fill-hover');
  atLeast(4.5, 'surface-inverse', 'text-on-inverse', 'text-on-inverse-muted');
  atLeast(3, 'focus', ...surfaces);
  atLeast(4.5, 'text-on-inverse', 'surface-inverse');
  atLeast(4.5, 'text-on-inverse-muted', 'surface-inverse');
  atLeast(4.5, 'ok', 'surface-card', 'ok-surface');
  atLeast(4.5, 'warn', 'surface-card', 'warn-surface');
  atLeast(4.5, 'danger', 'surface-card', 'danger-surface');
  atLeast(3, 'border-control', ...surfaces);
}

test('The text size setting scales the page, because nothing else sizes the root', () => {
  const tokens = text('/css/tokens.css');
  assert.match(tokens, /:root\[data-text="larger"\] \{ font-size: 125%; \}/);
  assert.doesNotMatch(/:root \{([^]*?)\n  \}/.exec(tokens)![1], /--(?:text-\w+|space-\d|control-height|row-padding): [^;]*\dpx/);
  for (const url of urls('.css').filter((u) => u !== '/css/tokens.css')) {
    assert.doesNotMatch(text(url), /(?:html|:root)[^{}]*\{[^}]*font-size/, url);
    assert.doesNotMatch(text(url), /font-size: [\d.]+px/, url);
  }
});

test('Reduced motion stops everything that moves, from one place', () => {
  const css = text('/css/tokens.css');
  const reduced = /prefers-reduced-motion: reduce\) \{\s*:root \{([^}]+)\}/.exec(css)![1];
  for (const token of ['--move: 0s', '--enter-shift: 0px', '--enter-scale: 1', '--press-scale: 1']) assert.ok(reduced.includes(token), token);
  for (const url of urls('.css').filter((u) => u !== '/css/tokens.css')) {
    const rules = text(url).replace(/@media \(prefers-reduced-motion: no-preference\) \{.*\}/g, '');
    for (const [, value] of rules.matchAll(/(?:transition|animation): ([^;]+);/g)) {
      assert.doesNotMatch(value, /\d(?:ms|s)\b/, `${url}: use a motion token in "${value}"`);
      assert.doesNotMatch(value, /(?:transform|rotate|inset|block-size) var\(--(?!move)/, `${url}: movement must use --move in "${value}"`);
    }
  }
});

test('Every message key in the client exists, and every message is used', async () => {
  const messages = ((await import(pathToFileURL(path.join(WEB_DIR, 'js', 'locales', 'en.js')).href)) as { default: Record<string, unknown> }).default;
  const code = urls('.js').filter((u) => !u.includes('/locales/')).map(text).join('\n');
  const literal = new Set([...code.matchAll(/'([a-z]+(?:\.[A-Za-z-]+)+)'/g)].map((m) => m[1]).filter((k) => /^(nav|common|shell|error|compile|overview|severity|meter|badge|list|memory|files|output|sync|mode|agent|settings|form|scope|guide|update|project|changes|links)\./.test(k)));
  for (const key of literal) assert.ok(key in messages, `missing message ${key}`);
  // `prefix.${name}` keys are built from data, so a message counts as used when a template can produce it.
  const templates = [...code.matchAll(/`([a-z]+\.[^`]*\$\{[^`]*)`/g)].map((m) => new RegExp(`^${m[1].split(/\$\{[^}]*\}/).map((s) => s.replaceAll('.', '\\.')).join('.+')}$`));
  for (const key of Object.keys(messages)) assert.ok(literal.has(key) || templates.some((re) => re.test(key)), `unused message ${key}`);

  // Text a user reads belongs in the locale files.
  for (const url of urls('.js').filter((u) => u.startsWith('/js/views/') || u === '/js/main.js')) {
    for (const [, found] of text(url).replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '').matchAll(/'([A-Z][a-z]+(?: [a-z]+)*)'/g)) {
      assert.ok(['Remote', 'Local', 'Conflicts'].includes(found), `${url}: untranslated text "${found}"`);
    }
  }

  // Sync settings have their own page, and the default vault cannot change from inside a vault.
  for (const { key } of SETTINGS) assert.ok(`settings.${key}` in messages || /^(storage\.|defaultVaultDir$)/.test(key), `no label for ${key}`);
  for (const s of SETTINGS.filter((x) => x.key.startsWith('ui.') && x.type.kind === 'choice')) {
    for (const part of ['', '.help', ...(s.type as { options: readonly string[] }).options.map((o) => `.${o}`)]) assert.ok(`settings.${s.key}${part}` in messages, `${s.key}${part}`);
  }
});

test('Every folder group of the Files page has a name, and every name has a group', async () => {
  const messages = ((await import(pathToFileURL(path.join(WEB_DIR, 'js', 'locales', 'en.js')).href)) as { default: Record<string, unknown> }).default;
  const list = /const FOLDERS = \[(.+)\]/.exec(fs.readFileSync(path.join(WEB_DIR, 'js', 'views', 'files.js'), 'utf8'))?.[1] ?? '';
  const folders = [...list.matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  assert.ok(folders.includes('research'));
  const named = Object.keys(messages).filter((k) => k.startsWith('files.folder.')).map((k) => k.slice('files.folder.'.length));
  assert.deepEqual([...folders].sort(), named.sort());
});

test('A waiting checkbox keeps the focus, and ignores input until its change is done', async () => {
  const { onSwitch } = (await import(pathToFileURL(path.join(WEB_DIR, 'js', 'dom.js')).href)) as { onSwitch: (run: () => Promise<void>) => (event: { target: unknown }) => Promise<void> };
  const attrs = new Set<string>();
  const box = { checked: true, disabled: false, hasAttribute: (name: string) => attrs.has(name), setAttribute: (name: string) => attrs.add(name) };
  let runs = 0;
  const change = onSwitch(async () => { runs++; });
  await change({ target: box });
  box.checked = false;
  await change({ target: box });
  assert.deepEqual([runs, box.checked, box.disabled], [1, true, false]);
});

test('A hidden tab gives its live connection back', async (t) => {
  const open = new Set<object>();
  let changed = () => {};
  const page = { hidden: false, addEventListener: (_name: string, run: () => void) => { changed = run; } };
  Object.assign(globalThis, { document: page, EventSource: class { constructor() { open.add(this); } close() { open.delete(this); } } });
  t.after(() => { for (const name of ['document', 'EventSource']) delete (globalThis as Record<string, unknown>)[name]; });
  const { subscribe } = (await import(pathToFileURL(path.join(WEB_DIR, 'js', 'api.js')).href)) as { subscribe: (run: () => void) => void };
  const sizes: number[] = [];
  subscribe(() => {});
  for (const hidden of [false, true, false]) {
    page.hidden = hidden;
    changed();
    sizes.push(open.size);
  }
  assert.deepEqual(sizes, [1, 0, 1]);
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
  for (const probe of ['/../server.js', '/index.html', '/js/../../server.js']) assert.ok(!assets.has(probe));
});
