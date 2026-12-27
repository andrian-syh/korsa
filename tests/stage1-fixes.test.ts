import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { initVault } from '../src/cli/init.js';
import { vaultValidator } from '../src/cli/pipeline.js';
import { enforceBudgets } from '../src/core/budget.js';
import { listChanges, undoChange } from '../src/core/changes.js';
import { defaultVaultConfig, loadVaultConfig } from '../src/core/config.js';
import { absTargetPath, applyPlannedWrites, sha256 } from '../src/core/fs-atomic.js';
import { listVersions } from '../src/core/history.js';
import { changeSetting } from '../src/core/settings-store.js';
import { saveVaultDoc } from '../src/core/vault-doc.js';
import { deleteVaultItem, restoreVaultItem } from '../src/core/vault-files.js';
import { VAULT_LOCK_FILE } from '../src/core/vault-lock.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { buildAntigravityPlugin, evaluateAntigravityHook } from '../src/plugins/antigravity.js';
import { buildClaudeCodePlugin, evaluateClaudeHook } from '../src/plugins/claude-code.js';
import { evaluateCodexHook } from '../src/plugins/codex.js';
import { GoogleDriveClient } from '../src/sync/gdrive-api.js';
import { syncVaultWithGoogleDrive } from '../src/sync/gdrive-engine.js';
import { loadStaticAssets, readLogoSvg } from '../src/ui/static.js';
import { FakeGoogleDriveServer } from './helpers/fake-drive.js';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-s1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function makeVault(t: TestContext, sync: ('gdrive' | 'git')[] = []) {
  const vaultDir = tempDir(t);
  const homeDir = tempDir(t);
  initVault({ vaultDir, project: 'demo', sync });
  return { vaultDir, homeDir };
}

test('B1: changeSetting waits for vault lock when modifying korsa.yaml', (t) => {
  const { vaultDir, homeDir } = makeVault(t);
  const lockPath = path.join(vaultDir, VAULT_LOCK_FILE);
  // Simulate a live separate-host lock within STALE_MS so changeSetting must acquire and retry.
  fs.writeFileSync(lockPath, JSON.stringify({ host: 'other-host.invalid', platform: process.platform, pid: 999999, id: 'busy-test' }));
  let lockedSaw = false;
  const origRead = fs.readFileSync;
  fs.readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (!lockedSaw && String(p) === lockPath) {
      lockedSaw = true;
      fs.unlinkSync(lockPath);
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    }
    return (origRead as (...args: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readFileSync;
  try {
    assert.equal(changeSetting({ vaultDir, homeDir }, 'vault.name', 'locked-name'), 'written');
  } finally {
    fs.readFileSync = origRead;
  }
  assert.equal(lockedSaw, true, 'changeSetting must acquire .korsa.lock for vault settings');
  assert.equal(loadVaultConfig(vaultDir).vault.name, 'locked-name');
});

test('B2: global writes reject parent directory symlinks and out-of-root paths', async (t) => {
  const home = tempDir(t);
  const outside = tempDir(t);
  const linkParent = path.join(home, '.claude', 'rules');
  fs.mkdirSync(path.dirname(linkParent), { recursive: true });
  try {
    fs.symlinkSync(outside, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('symlinks/junctions are not permitted in this environment');
    return;
  }
  const write = {
    path: path.join(linkParent, 'rule.md'),
    scope: 'global' as const,
    harness: 'claude-code' as const,
    kind: 'rule' as const,
    content: '# escaped\n',
  };
  assert.throws(() => absTargetPath(home, write, home), /Symlink rejected|escapes/);
  await assert.rejects(() => applyPlannedWrites(home, [write], { scope: 'global', homeDir: home }), /Symlink rejected|escapes/);
  assert.equal(fs.existsSync(path.join(outside, 'rule.md')), false);

  const foreign = { ...write, path: path.join(outside, 'direct.md') };
  assert.throws(() => absTargetPath(home, foreign, home), /outside global configuration folders/);

  // Dangling symlink at an env root must still be rejected.
  const brokenRoot = path.join(home, 'broken-codex');
  const missingTarget = path.join(outside, 'does-not-exist');
  const prevCodex = process.env.CODEX_HOME;
  try {
    fs.symlinkSync(missingTarget, brokenRoot, process.platform === 'win32' ? 'junction' : 'dir');
    process.env.CODEX_HOME = brokenRoot;
    assert.throws(() => absTargetPath(home, { ...write, path: path.join(brokenRoot, 'config.toml') }, home), /Symlink rejected/);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
    throw err;
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
  }
});

test('B3: Claude Code PreToolUse hook blocks MultiEdit and NotebookEdit on vault files', (t) => {
  const { vaultDir, homeDir } = makeVault(t);
  const built = buildClaudeCodePlugin({ vaultDir, project: 'demo', homeDir });
  const hooks = JSON.parse(fs.readFileSync(path.join(built.pluginDir, 'hooks', 'hooks.json'), 'utf8')) as {
    hooks: { PreToolUse: Array<{ matcher: string }> };
  };
  assert.match(hooks.hooks.PreToolUse[0].matcher, /MultiEdit/);
  assert.match(hooks.hooks.PreToolUse[0].matcher, /NotebookEdit/);

  const ctx = { vaultDir, project: 'demo', homeDir };
  const nb = evaluateClaudeHook(
    'PreToolUse',
    { tool_name: 'NotebookEdit', tool_input: { notebook_path: path.join(vaultDir, 'core', 'profile.md') } },
    ctx,
  ) as { hookSpecificOutput?: { permissionDecision?: string } };
  assert.equal(nb?.hookSpecificOutput?.permissionDecision, 'deny');
});

test('B4: Codex PreToolUse hook blocks direct file_path and path arguments', (t) => {
  const { vaultDir, homeDir } = makeVault(t);
  const ctx = { vaultDir, project: 'demo', homeDir };
  for (const tool_input of [
    { file_path: path.join(vaultDir, 'korsa.yaml') },
    { path: path.join(vaultDir, 'core', 'invariants.md') },
  ]) {
    const res = evaluateCodexHook('PreToolUse', { tool_input }, ctx) as { hookSpecificOutput?: { permissionDecision?: string } };
    assert.equal(res?.hookSpecificOutput?.permissionDecision, 'deny');
  }
  assert.equal(evaluateCodexHook('PreToolUse', { tool_input: { file_path: path.join(homeDir, 'outside.ts') } }, ctx), null);
});

test('B5: Antigravity PreToolUse hook forces ask on korsa_file_change direct and via call_mcp_tool', (t) => {
  const { vaultDir, homeDir } = makeVault(t);
  const built = buildAntigravityPlugin({ vaultDir, project: 'demo', homeDir });
  const hooks = JSON.parse(fs.readFileSync(path.join(built.pluginDir, 'hooks.json'), 'utf8')) as {
    korsa: { PreToolUse: Array<{ matcher: string }> };
  };
  assert.match(hooks.korsa.PreToolUse[0].matcher, /call_mcp_tool/);
  assert.match(hooks.korsa.PreToolUse[0].matcher, /korsa_file_change/);

  const ctx = { vaultDir, project: 'demo', homeDir };
  const direct = evaluateAntigravityHook(
    'PreToolUse',
    { toolCall: { name: 'mcp_korsa_vault_korsa_file_change', args: { action: 'save', path: 'shared/rules/a.md' } } },
    ctx,
  );
  assert.equal(direct.decision, 'force_ask');

  const wrapped = evaluateAntigravityHook(
    'PreToolUse',
    { toolCall: { name: 'call_mcp_tool', args: { ToolName: 'mcp_korsa_vault_korsa_file_change', Arguments: JSON.stringify({ action: 'delete', path: 'shared/rules/a.md' }) } } },
    ctx,
  );
  assert.equal(wrapped.decision, 'force_ask');
  assert.match(String(wrapped.reason), /delete "shared\/rules\/a\.md"/);
});

test('B7: Google Drive sync trashes the sole tracked non-settings file instead of restoring it', async (t) => {
  const vaultDir = tempDir(t);
  const homeDir = tempDir(t);
  const drive = new FakeGoogleDriveServer();
  const client = new GoogleDriveClient({ getAccessToken: async () => 'fake', fetchImpl: drive.fetchImpl, sleepMs: async () => {} });

  // Hybrid vault where Drive owns only core/ (and korsa.yaml) with one file inside core/.
  fs.mkdirSync(path.join(vaultDir, 'core'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, 'korsa.yaml'),
    [
      'version: 1',
      'vault:',
      '  id: vlt_solo_drive_01',
      '  name: solo',
      'defaultProject: demo',
      'storage:',
      '  providers:',
      '    gdrive:',
      '      enabled: true',
      '    git:',
      '      enabled: true',
      '  folders:',
      '    core: gdrive',
      '    projects: git',
      '    shared: git',
      '    skills: git',
      '',
    ].join('\n'),
  );
  const only = path.join(vaultDir, 'core', 'invariants.md');
  fs.writeFileSync(only, '# only\n');
  await syncVaultWithGoogleDrive({ vaultDir, homeDir, device: 'a', client });

  fs.rmSync(only);
  const second = await syncVaultWithGoogleDrive({ vaultDir, homeDir, device: 'a', client });
  assert.deepEqual(second.trashedRemote, ['core/invariants.md']);
  assert.deepEqual(second.downloaded, []);
  assert.equal(fs.existsSync(only), false);
});

test('B8: restoreVaultItem restores deleted skill siblings from deletion batch and recovers missing SKILL.md', async (t) => {
  const { vaultDir, homeDir } = makeVault(t);
  const skillMd = 'skills/deploy/SKILL.md';
  const helper = 'skills/deploy/run.sh';
  const ctx = { vaultDir, homeDir, validate: vaultValidator({ vaultDir, homeDir }, skillMd) };
  fs.mkdirSync(path.join(vaultDir, 'skills/deploy'), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, skillMd), '---\nname: deploy\ndescription: Deploy app\n---\n\n# V1\n');
  fs.writeFileSync(path.join(vaultDir, helper), 'echo v1\n');

  // Edit SKILL.md once so it has an older version T1 before deletion at T2.
  await saveVaultDoc({ ...ctx, relPath: skillMd, content: '---\nname: deploy\ndescription: Deploy app\n---\n\n# V2\n' });
  const olderId = listVersions(ctx, skillMd)[0].id;

  await deleteVaultItem(ctx, skillMd);
  assert.equal(fs.existsSync(path.join(vaultDir, helper)), false);

  // Subcase A: restoring helper alone brings back SKILL.md too.
  const sub = await restoreVaultItem(ctx, helper);
  assert.ok(sub.restored.includes(skillMd));
  assert.ok(sub.restored.includes(helper));
  assert.equal(fs.existsSync(path.join(vaultDir, skillMd)), true);

  // Subcase B: deleting again and restoring older SKILL.md version still restores sibling from deletion batch.
  await deleteVaultItem(ctx, skillMd);
  const old = await restoreVaultItem(ctx, skillMd, olderId);
  assert.ok(old.restored.includes(skillMd));
  assert.ok(old.restored.includes(helper));
  assert.match(fs.readFileSync(path.join(vaultDir, skillMd), 'utf8'), /# V1/);
  assert.equal(fs.existsSync(path.join(vaultDir, helper)), true);
});

test('B9: undoChange removes newly added sibling files along with SKILL.md', async (t) => {
  const { vaultDir, homeDir } = makeVault(t);
  const skillMd = 'skills/added/SKILL.md';
  const helper = 'skills/added/run.sh';
  const ctx = { vaultDir, homeDir, validate: vaultValidator({ vaultDir, homeDir }, skillMd) };
  // Baseline seen.json.
  assert.deepEqual(listChanges(ctx).changes, []);

  fs.mkdirSync(path.join(vaultDir, 'skills/added'), { recursive: true });
  const mdText = '---\nname: added\ndescription: Added skill\n---\n\n# Added\n';
  fs.writeFileSync(path.join(vaultDir, skillMd), mdText);
  fs.writeFileSync(path.join(vaultDir, helper), 'echo hi\n');

  await undoChange(ctx, skillMd, sha256(mdText));
  assert.equal(fs.existsSync(path.join(vaultDir, skillMd)), false);
  assert.equal(fs.existsSync(path.join(vaultDir, helper)), false);
});

test('B10: demoteAntigravityRule ignores description: in body and re-checks 24,000 B cap', () => {
  const cfg = defaultVaultConfig();
  cfg.targets = ['antigravity'];
  cfg.budgets = { ...cfg.budgets, antigravityMaxTokens: 100 };

  const body = `Rule body.\ndescription: inside body\n${'x'.repeat(23_900)}\n`;
  const write = {
    path: '.agents/rules/huge.md',
    scope: 'project' as const,
    harness: 'antigravity' as const,
    kind: 'always_on' as const,
    priority: 2 as const,
    ruleId: 'huge',
    description: 'A long description pushed over the 24000 byte limit after demotion.',
    metadata: { demotable: true },
    content: `---\ntrigger: always_on\n---\n\n${body}`,
  };
  assert.ok(Buffer.byteLength(write.content, 'utf8') <= 24_000, 'pre-demotion must be under cap');
  const { writes, report } = enforceBudgets([write], cfg);
  const demoted = String(writes[0].content);
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(demoted)?.[1] ?? '';
  assert.match(fm, /^trigger: model_decision$/m);
  assert.match(fm, /^description: /m, 'must add description to frontmatter even when body has description:');
  assert.ok(report.diagnostics.some((d) => d.code === 'AGY_FILE_BYTES_EXCEEDED'));
});

test('B13: readLogoSvg and loadStaticAssets fall back to assets/logo.svg when web dir lacks favicon.svg', (t) => {
  const emptyWeb = tempDir(t);
  fs.writeFileSync(path.join(emptyWeb, 'index.html'), '<!doctype html>');
  // Build fake src/ui/web nesting matching repo layout relative to assets/logo.svg.
  const repoCopy = tempDir(t);
  fs.mkdirSync(path.join(repoCopy, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(repoCopy, 'src', 'ui', 'web'), { recursive: true });
  fs.writeFileSync(path.join(repoCopy, 'assets', 'logo.svg'), '<svg id="fallback"></svg>');
  const nestedWeb = path.join(repoCopy, 'src', 'ui', 'web');
  assert.equal(readLogoSvg(nestedWeb).toString('utf8'), '<svg id="fallback"></svg>');
  const assets = loadStaticAssets(nestedWeb);
  assert.equal(assets.get('/favicon.svg')?.body.toString('utf8'), '<svg id="fallback"></svg>');
});

test('B14: MCP rejects non-string project argument even when only one project is open', async (t) => {
  const { vaultDir, homeDir } = makeVault(t);
  const res = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'korsa_recall', arguments: { query: 'demo', project: 123 } } },
    { vaultDir, project: 'demo', device: 'box', harness: 'mcp', homeDir },
  );
  const result = res?.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
  assert.equal(result?.isError, true);
  assert.match(result?.content?.[0]?.text ?? '', /"project" must be a string/);
});

test('B11 & B12: drafts prefix helpers and files view preserve stale notice', async () => {
  const draftsUrl = pathToFileURL(path.join(REPO_ROOT, 'src/ui/web/js/drafts.js')).href;
  const g = globalThis as unknown as { addEventListener?: (...args: unknown[]) => void };
  const prevAdd = g.addEventListener;
  g.addEventListener = () => {};
  try {
    const { getDraft, setDraft, hasDraftPrefix, dropDraftPrefix, moveDraftPrefix } = await import(draftsUrl) as {
      getDraft: (k: string) => { text: string; baseSha256?: string } | undefined;
      setDraft: (k: string, t: string, b?: string) => void;
      hasDraftPrefix: (p: string) => boolean;
      dropDraftPrefix: (p: string) => void;
      moveDraftPrefix: (f: string, t: string) => void;
    };
    setDraft('skills/old/a.md', 'alpha', 'h1');
    assert.equal(hasDraftPrefix('skills/old/'), true);
    assert.equal(hasDraftPrefix('skills/older/'), false);
    moveDraftPrefix('skills/old/', 'skills/new/');
    assert.equal(getDraft('skills/old/a.md'), undefined);
    assert.equal(getDraft('skills/new/a.md')?.text, 'alpha');
    dropDraftPrefix('skills/new/');
    assert.equal(hasDraftPrefix('skills/new/'), false);
  } finally {
    if (prevAdd === undefined) delete g.addEventListener;
    else g.addEventListener = prevAdd;
  }

  const filesJs = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/web/js/views/files.js'), 'utf8');
  assert.match(filesJs, /stale \? \[staleNotice\(\)\] : \[\]/);
});
