import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { defaultVaultConfig } from '../src/core/config.js';
import { resolvePlaneBPaths } from '../src/core/paths.js';
import { planSync } from '../src/core/sync-plan.js';
import type { SyncProviderId } from '../src/core/types.js';
import { addTopicEntry } from '../src/core/memory.js';
import {
  buildGitStagePaths,
  generateCommitMsgHook,
  generatePreCommitHook,
  installGitHooks,
  validateCommitMessage,
} from '../src/sync/git-layer.js';
import { STRICT_CSP, redactErrorPaths, startUiServer } from '../src/ui/server.js';
import { signIn } from './helpers/sign-in.js';

test('Local Web UI enforces strict CSP, CSRF token, Plane A boundary, secret blocking, and live sync', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-ui-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-ui-home-'));
  initVault({ vaultDir: vault, project: 'demo' });
  addTopicEntry({
    vaultDir: vault,
    project: 'demo',
    topic: 'ui',
    text: 'Korsa UI binds strictly to loopback with zero inline scripts.',
    actor: 'cli:test',
  });

  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0, device: 'test-box' });
  const fetch = await signIn(ui);
  try {
    // 1. Static SPA assets carry strict CSP & security headers.
    const indexRes = await fetch(`${ui.url}/`);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('content-security-policy'), STRICT_CSP);
    assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');

    const jsRes = await fetch(`${ui.url}/js/main.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);

    // Cross-origin mutation must be rejected (403).
    const badOrigin = await fetch(`${ui.url}/api/sync`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'X-Korsa-Token': ui.csrfToken },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);

    // 2. The session returns the CSRF token; the overview returns project state.
    const session = (await (await fetch(`${ui.url}/api/session`)).json()) as { csrfToken: string };
    assert.equal(session.csrfToken, ui.csrfToken);
    const overview = (await (await fetch(`${ui.url}/api/overview`)).json()) as {
      project: string;
      drift: { ok: boolean };
    };
    assert.equal(overview.project, 'demo');

    // 3. Mutating endpoints reject missing CSRF token (HTTP 403).
    const noCsrf = await fetch(`${ui.url}/api/sync`, { method: 'POST', body: '{}' });
    assert.equal(noCsrf.status, 403);

    // 4. Sync with valid CSRF token succeeds and clears drift.
    const syncRes = await fetch(`${ui.url}/api/sync`, {
      method: 'POST',
      headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(syncRes.status, 200);
    assert.ok(fs.existsSync(path.join(vault, 'AGENTS.md')));

    // 5. PUT /api/doc rejects writes outside Plane A and rejects literal secrets.
    const outsideRes = await fetch(`${ui.url}/api/doc`, {
      method: 'PUT',
      headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'AGENTS.md', content: 'hacked' }),
    });
    assert.equal(outsideRes.status, 403);

    const fakeKey = ['sk-proj-', '1234567890abcdefghijklmnop'].join('');
    const secretRes = await fetch(`${ui.url}/api/doc`, {
      method: 'PUT',
      headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'core/profile.md', content: `key=${fakeKey}` }),
    });
    assert.equal(secretRes.status, 400);

    // Broken YAML frontmatter rolls back previous bytes and returns 422.
    const origProfile = fs.readFileSync(path.join(vault, 'core', 'profile.md'), 'utf8');
    const brokenRes = await fetch(`${ui.url}/api/doc`, {
      method: 'PUT',
      headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'core/profile.md', content: '---\nunterminated: [1, 2\n' }),
    });
    assert.equal(brokenRes.status, 422);
    assert.equal(fs.readFileSync(path.join(vault, 'core', 'profile.md'), 'utf8'), origProfile);

    // A save based on an older version is refused, and one based on the current version passes.
    const save = (content: string, etag: string) =>
      fetch(`${ui.url}/api/doc`, {
        method: 'PUT',
        headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json', 'If-Match': etag },
        body: JSON.stringify({ path: 'core/profile.md', content }),
      });
    const opened = await fetch(`${ui.url}/api/doc?path=core/profile.md`);
    const etag = opened.headers.get('etag') ?? '';
    const elsewhere = `${origProfile}\n- Written by another editor.\n`;
    fs.writeFileSync(path.join(vault, 'core', 'profile.md'), elsewhere);
    assert.equal((await save('- Mine.\n', etag)).status, 412);
    assert.equal(fs.readFileSync(path.join(vault, 'core', 'profile.md'), 'utf8'), elsewhere);
    const current = (await fetch(`${ui.url}/api/doc?path=core/profile.md`)).headers.get('etag') ?? '';
    const saved = await save(origProfile, current);
    assert.equal(saved.status, 200);
    assert.equal(
      saved.headers.get('etag'),
      (await fetch(`${ui.url}/api/doc?path=core/profile.md`)).headers.get('etag'),
    );

    // The saved look is on <html> before any script runs, and a damaged value cannot get into the page.
    const put = (body: unknown) =>
      fetch(`${ui.url}/api/settings`, {
        method: 'PUT',
        headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const htmlTag = async () => /<html[^>]*>/.exec(await (await fetch(`${ui.url}/`)).text())![0];
    assert.match(await htmlTag(), /data-theme="system" data-accent="cobalt" data-text="normal" data-density="comfortable"/);
    assert.equal((await put({ key: 'ui.theme', value: 'dark' })).status, 200);
    assert.match(await htmlTag(), /data-theme="dark"/);
    assert.equal((await put({ key: 'ui.theme', value: '"><script>' })).status, 400);
    assert.equal((await put({ key: 'ui.theme' })).status, 400);
    const deviceFile = resolvePlaneBPaths({ homeDir: home }).configFile;
    fs.writeFileSync(deviceFile, 'version: 1\nui:\n  theme: \'"><script>alert(1)</script>\'\n  accent: plum\n');
    assert.match(await htmlTag(), /data-theme="system" data-accent="plum"/);
    assert.equal((await put({ key: 'ui.accent', value: null })).status, 400);
    fs.writeFileSync(deviceFile, 'ui: [\n');
    assert.match(await htmlTag(), /data-theme="system" data-accent="cobalt"/);
    fs.rmSync(deviceFile);

    // The token and the file list stay available while the vault does not compile, so it can be repaired here.
    const goodConfig = fs.readFileSync(path.join(vault, 'korsa.yaml'), 'utf8');
    fs.writeFileSync(path.join(vault, 'korsa.yaml'), 'version: [\n');
    assert.equal((await fetch(`${ui.url}/api/overview`)).status, 400);
    assert.equal((await fetch(`${ui.url}/api/session`)).status, 200);
    assert.equal((await fetch(`${ui.url}/api/library`)).status, 200);
    fs.writeFileSync(path.join(vault, 'korsa.yaml'), goodConfig);

    // Error redactor hides local vault and home directories.
    assert.equal(redactErrorPaths(`Failed at ${vault}\\korsa.yaml and ${home}`, vault, home), 'Failed at .\\korsa.yaml and ~');

    // 6. Recall & Lens APIs return structured data.
    const recallData = (await (await fetch(`${ui.url}/api/recall?q=loopback`)).json()) as { hits: unknown[] };
    assert.ok(recallData.hits.length >= 1);

    const lensData = (await (await fetch(`${ui.url}/api/lens`)).json()) as { writes: Array<{ path: string }> };
    assert.ok(lensData.writes.some((w) => w.path === 'AGENTS.md'));
    assert.ok(lensData.writes.some((w) => w.path === 'CLAUDE.md'));
  } finally {
    await ui.close();
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Optional Git layer stages only its own folders and installs safe hooks', () => {
  const stage = (...sync: SyncProviderId[]) => buildGitStagePaths(planSync(defaultVaultConfig({ sync }).storage));
  assert.deepEqual(stage(), []);
  assert.deepEqual(stage('gdrive'), []);
  assert.deepEqual(stage('git'), ['korsa.yaml', 'core', 'projects', 'shared', 'skills']);
  assert.deepEqual(stage('gdrive', 'git'), ['shared', 'skills']);

  assert.match(generatePreCommitHook(), /korsa check/);
  assert.match(generateCommitMsgHook(), /korsa git check-commit/);

  // Pure Conventional Commits + anti-AI-attribution validator.
  assert.deepEqual(validateCommitMessage('feat(sync): add drive retry\n\nShort body line.'), []);
  assert.deepEqual(validateCommitMessage('Merge branch main into feat'), []);
  assert.deepEqual(
    validateCommitMessage('docs: link spec\n\nhttps://example.com/' + 'a'.repeat(80)),
    [],
  );
  assert.ok(validateCommitMessage('bad subject without type').length > 0);
  assert.ok(validateCommitMessage('feat: ' + 'x'.repeat(50)).some((e) => /limit: 50/.test(e)));
  assert.ok(validateCommitMessage('feat: ok\nmissing blank line').some((e) => /Line 2/.test(e)));
  assert.ok(
    validateCommitMessage('feat: ok\n\nCo-Authored-By: Claude <noreply@anthropic.com>').some((e) =>
      /AI attribution/.test(e),
    ),
  );

  // Hook installation fails cleanly when .git is absent, and succeeds when .git exists.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-git-hooks-'));
  try {
    assert.throws(() => installGitHooks(tmp), /No \.git directory/);
    fs.mkdirSync(path.join(tmp, '.git'));
    const hooks = installGitHooks(tmp);
    assert.ok(fs.existsSync(hooks.preCommit));
    assert.ok(fs.existsSync(hooks.commitMsg));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
