import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { defaultVaultConfig } from '../src/core/config.js';
import { addTopicEntry } from '../src/core/memory.js';
import {
  buildGitStagePaths,
  generateCommitMsgHook,
  generatePreCommitHook,
  installGitHooks,
  planHybridOwnership,
  validateCommitMessage,
} from '../src/sync/git-layer.js';
import { APP_JS, INDEX_HTML } from '../src/ui/assets.js';
import { STRICT_CSP, redactErrorPaths, startUiServer } from '../src/ui/server.js';

test('Local Web UI enforces strict CSP, CSRF token, Plane A boundary, secret blocking, and live sync', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-ui-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-ui-home-'));
  initVault({ vaultDir: vault, project: 'demo', sync: 'local' });
  addTopicEntry({
    vaultDir: vault,
    project: 'demo',
    topic: 'ui',
    text: 'Korsa UI binds strictly to loopback with zero inline scripts.',
    actor: 'cli:test',
  });

  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0, device: 'test-box' });
  try {
    // 1. Static SPA assets carry strict CSP & security headers.
    const indexRes = await fetch(`${ui.url}/`);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('content-security-policy'), STRICT_CSP);
    assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');

    const jsRes = await fetch(`${ui.url}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') ?? '', /javascript/);

    // Static assets must never contain inline style="" or on*="" handlers under strict CSP.
    assert.doesNotMatch(INDEX_HTML, /\s(?:style|on[a-z]+)=/i);
    assert.doesNotMatch(APP_JS, /\bstyle:\s*['"]/);

    // Cross-origin mutation must be rejected (403).
    const badOrigin = await fetch(`${ui.url}/api/sync`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'X-Korsa-Token': ui.csrfToken },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);

    // 2. Overview returns CSRF token, budget metrics, and diagnostics.
    const overview = (await (await fetch(`${ui.url}/api/overview`)).json()) as {
      csrfToken: string;
      project: string;
      drift: { ok: boolean };
    };
    assert.equal(overview.project, 'demo');
    assert.equal(overview.csrfToken, ui.csrfToken);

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

test('Optional Git layer computes deterministic hybrid tier ownership and installs safe hooks', () => {
  const gdriveCfg = defaultVaultConfig({ sync: 'gdrive' });
  const pDrive = planHybridOwnership(gdriveCfg);
  assert.equal(pDrive.gitEnabled, false);
  assert.deepEqual(pDrive.gitTiers, []);
  assert.deepEqual(pDrive.gdriveTiers, ['core', 'projects', 'shared', 'skills']);

  const hybridCfg = defaultVaultConfig({ sync: 'hybrid' });
  const pHybrid = planHybridOwnership(hybridCfg);
  assert.equal(pHybrid.gitEnabled, true);
  assert.deepEqual(pHybrid.gitTiers, ['shared', 'skills']);
  assert.deepEqual(pHybrid.gdriveTiers, ['core', 'projects']);
  assert.deepEqual(buildGitStagePaths(pHybrid), ['korsa.yaml', 'shared', 'skills']);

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
