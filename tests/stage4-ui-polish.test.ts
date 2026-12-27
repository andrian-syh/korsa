import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { initVault } from '../src/cli/init.js';
import { addTopicEntry } from '../src/core/memory.js';
import { listChanges } from '../src/core/changes.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { renderMcpAppHtml } from '../src/ui/mcp-app.js';
import { loadStaticAssets } from '../src/ui/static.js';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-s4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

const assets = loadStaticAssets();
const assetText = (url: string) => assets.get(url)!.body.toString('utf8');

test('U1: Memory search uses CSS.highlights with ::highlight(korsa-match), TreeWalker, clearHighlights, and <mark> fallback', () => {
  const baseCss = assetText('/css/base.css');
  assert.match(baseCss, /::highlight\(korsa-match\)\s*\{/);
  assert.match(baseCss, /::highlight\(korsa-match\)[^}]*text-decoration:\s*underline/);

  const memJs = assetText('/js/views/memory.js');
  assert.match(memJs, /'highlights' in CSS && typeof Highlight !== 'undefined'/);
  assert.match(memJs, /document\.createTreeWalker/);
  assert.match(memJs, /if \(m\[0\]\.length === 0\) re\.lastIndex \+= 1;/);
  assert.match(memJs, /CSS\.highlights\.delete\('korsa-match'\)/);
  assert.match(memJs, /if \(!query\) clearHighlights\(\)/);
  assert.match(memJs, /CSS\.highlights\.set\('korsa-match', new Highlight/);
  assert.match(memJs, /h\('mark'/);
  assert.match(memJs, /'aria-keyshortcuts': '\/'/);

  const mainJs = assetText('/js/main.js');
  assert.match(mainJs, /memory\.clearHighlights\(\)/);
});

test('U2: Antigravity Inspector surfaces Recent Changes and 1-hop Connections without adding model tokens', async (t) => {
  const root = tempDir(t);
  const homeDir = path.join(root, 'home');
  const vaultDir = path.join(root, 'vault');
  fs.mkdirSync(homeDir, { recursive: true });
  initVault({ vaultDir, project: 'app', targets: ['antigravity'], homeDir });

  // Establish seen baseline then add facts in open project AND a closed project.
  listChanges({ vaultDir, homeDir });
  const a = addTopicEntry({ vaultDir, project: 'app', topic: 'auth', actor: 'cli:test', text: 'Tokens expire in 1 hour.' });
  addTopicEntry({
    vaultDir,
    project: 'app',
    topic: 'api',
    actor: 'cli:test',
    text: `Check \`auth#${a.id}\` before issuing cookies.`,
  });
  addTopicEntry({ vaultDir, project: 'secret-proj', topic: 'hidden', actor: 'cli:test', text: 'Closed project fact.' });

  // Tool counts must stay unchanged (9 for claude-code, 15 for antigravity).
  const ccTools = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { vaultDir, homeDir, project: 'app', device: 'test', harness: 'claude-code' },
  );
  assert.equal(((ccTools?.result as { tools: unknown[] }).tools ?? []).length, 9);

  const agyTools = await handleMcpRequest(
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { vaultDir, homeDir, project: 'app', device: 'test', harness: 'antigravity' },
  );
  assert.equal(((agyTools?.result as { tools: unknown[] }).tools ?? []).length, 15);

  // Default korsa_app_overview includes recent changes for open projects only, and project-rooted 1-hop links.
  const ovRes = await handleMcpRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'korsa_app_overview', arguments: {} } },
    { vaultDir, homeDir, project: 'app', device: 'test', harness: 'antigravity' },
  );
  const ov = (ovRes?.result as { structuredContent: Record<string, any> }).structuredContent;
  assert.ok(ov.changesCount >= 2);
  assert.ok(Array.isArray(ov.changes) && ov.changes.some((c: { path: string }) => c.path === 'projects/app/topics/auth.md'));
  assert.ok(!ov.changes.some((c: { path: string }) => c.path.includes('secret-proj')));
  assert.equal(ov.connections.center.ref, 'project:app');
  assert.ok(ov.connections.connections.some((c: { node: { ref: string } }) => c.node.ref === 'topic:auth'));

  // Non-string ref is rejected (-32602), and unknown ref falls back cleanly to project:<project>.
  const badRef = await handleMcpRequest(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'korsa_app_overview', arguments: { ref: 123 } } },
    { vaultDir, homeDir, project: 'app', device: 'test', harness: 'antigravity' },
  );
  assert.equal(badRef?.error?.code, -32602);
  const missingRef = await handleMcpRequest(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'korsa_app_overview', arguments: { ref: 'topic:does-not-exist' } } },
    { vaultDir, homeDir, project: 'app', device: 'test', harness: 'antigravity' },
  );
  assert.equal((missingRef?.result as { structuredContent: Record<string, any> }).structuredContent.connections.center.ref, 'project:app');

  // Passing ref recenters the 1-hop graph inside korsa_app_overview.
  const refRes = await handleMcpRequest(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'korsa_app_overview', arguments: { ref: `auth#${a.id}` } } },
    { vaultDir, homeDir, project: 'app', device: 'test', harness: 'antigravity' },
  );
  const recentered = (refRes?.result as { structuredContent: Record<string, any> }).structuredContent;
  assert.equal(recentered.connections.center.ref, `auth#${a.id}`);
  assert.ok(
    recentered.connections.connections.some(
      (c: { direction: string; node: { path: string } }) => c.direction === 'in' && c.node.path === 'projects/app/topics/api.md',
    ),
  );

  // Inspector HTML contains Changes and Links tabs without inline innerHTML.
  const html = renderMcpAppHtml();
  assert.match(html, /data-tab="changes"/);
  assert.match(html, /data-tab="links"/);
  assert.match(html, /function renderChanges\(/);
  assert.match(html, /function renderLinks\(/);
  assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML/);
});

test('U3 & U4: confirm dialog uses closedby, slash focuses search inputs, and stem-and-nodes motif renders cleanly', () => {
  const html = assetText('/');
  assert.match(html, /<dialog id="confirm" class="dialog" closedby="closerequest" aria-labelledby="confirm-title" aria-describedby="confirm-body">/);
  assert.doesNotMatch(html, /role="alertdialog"/);

  const domJs = assetText('/js/dom.js');
  assert.match(domJs, /dialog\.returnValue = ''/);
  assert.match(domJs, /export const stemMotif =/);
  assert.match(domJs, /'aria-hidden': 'true'/);
  assert.match(domJs, /stroke: 'currentColor'/);
  assert.match(domJs, /fill: 'currentColor'/);
  assert.match(domJs, /stemMotif\('empty-mark'\)/);

  const mainJs = assetText('/js/main.js');
  assert.match(mainJs, /document\.querySelector\('dialog\[open\]'\)/);
  assert.match(mainJs, /event\.key !== '\/'/);
  assert.match(mainJs, /\['input', 'textarea', 'select'\]\.includes\(target\.tagName\?\.toLowerCase\(\)\)\s*\|\|\s*target\.isContentEditable/);
  assert.match(mainJs, /input\[type="search"\]/);

  const overviewJs = assetText('/js/views/overview.js');
  assert.match(overviewJs, /stemMotif\('hero-motif'\)/);

  const viewsCss = assetText('/css/views.css');
  assert.match(viewsCss, /\.hero-motif\s*\{/);
  assert.match(viewsCss, /@media \(max-width: 56\.25em\), \(forced-colors: active\)\s*\{\s*\.hero-motif\s*\{\s*display:\s*none;\s*\}/);
  const compCss = assetText('/css/components.css');
  assert.match(compCss, /\.empty-mark\s*\{/);
});
