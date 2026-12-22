import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { expandAntigravityGlobs } from '../src/adapters/antigravity.js';
import { evaluateAntigravityHook } from '../src/plugins/antigravity.js';
import { syncClaudeNativeMemoryPointer } from '../src/adapters/claude-native-memory.js';
import { evaluateClaudeHook } from '../src/plugins/claude-code.js';
import { isCliEntrypoint, runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { runCompilePipeline } from '../src/cli/pipeline.js';
import { connectHarnessMcp } from '../src/cli/connect.js';
import { handleMcpRequest } from '../src/mcp/server.js';
import { loadVaultConfig } from '../src/core/config.js';
import { formatMarkdownWithFrontmatter, parseFrontmatter } from '../src/core/frontmatter.js';
import { applyPlannedWrites, atomicWriteFileSync } from '../src/core/fs-atomic.js';
import { addTopicEntry, appendRecallLog, mergeTopicMarkdown } from '../src/core/memory.js';
import { assertNoSymlinkEscape, validatePortableSegment } from '../src/core/paths.js';
import { isDerivedCatalogRelPath } from '../src/core/plane-a.js';
import { spotlightWrap } from '../src/core/recall.js';
import { GoogleDriveClient, MAX_MULTIPART_UPLOAD_BYTES } from '../src/sync/gdrive-api.js';
import {
  loadConflicts,
  loadDriveSyncState,
  resolveDriveConflict,
  syncVaultWithGoogleDrive,
} from '../src/sync/gdrive-engine.js';
import {
  GDRIVE_TOKEN_URL,
  SCOPE_DRIVE_FILE,
  getValidAccessToken,
  saveStoredDriveAuth,
} from '../src/sync/gdrive-oauth.js';
import { installGitHooks, syncOptionalGit } from '../src/sync/git-layer.js';
import { startUiServer } from '../src/ui/server.js';

test('Audit: CLI entrypoint resolves symlinks, config validates vault.id & estimator, paths reject control chars & directories', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-s1-'));
  try {
    // 1. isCliEntrypoint with real file and symlink (gracefully skip symlink check if OS denies).
    const realScript = path.join(tmp, 'cli.js');
    fs.writeFileSync(realScript, '// cli');
    const url = pathToFileURL(fs.realpathSync(realScript)).href;
    assert.equal(isCliEntrypoint(realScript, url), true);
    assert.equal(isCliEntrypoint(undefined, url), false);
    const linkScript = path.join(tmp, 'cli-link.js');
    let linked = false;
    try {
      fs.symlinkSync(realScript, linkScript, 'file');
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      assert.equal(isCliEntrypoint(linkScript, url), true);
    }

    // 2. loadVaultConfig rejects traversal vault.id and invalid tokenEstimator values.
    const badVault = path.join(tmp, 'bad-vault');
    fs.mkdirSync(badVault);
    fs.writeFileSync(path.join(badVault, 'korsa.yaml'), 'version: 1\nvault:\n  id: "../evil"\n  name: bad\n');
    assert.throws(() => loadVaultConfig(badVault), /Invalid vault\.id/);

    fs.writeFileSync(
      path.join(badVault, 'korsa.yaml'),
      'version: 1\ntokenEstimator:\n  bytesDivisor: 0\n',
    );
    assert.throws(() => loadVaultConfig(badVault), /bytesDivisor/);

    // 3. validatePortableSegment rejects ASCII control characters.
    assert.throws(() => validatePortableSegment('bad\nname.md'), /Forbidden character/);
    assert.throws(() => validatePortableSegment('bad\tname.md'), /Forbidden character/);

    // 4. atomicWriteFileSync refuses to overwrite an existing directory.
    const dirTarget = path.join(tmp, 'dir-target');
    fs.mkdirSync(dirTarget);
    assert.throws(() => atomicWriteFileSync(dirTarget, 'oops'), /directory/i);

    // 5. assertNoSymlinkEscape catches dangling symlinks when OS allows creating them.
    const dangling = path.join(tmp, 'dangling.md');
    let danglingCreated = false;
    try {
      fs.symlinkSync(path.join(tmp, 'nonexistent-target.md'), dangling, 'file');
      danglingCreated = true;
    } catch {
      danglingCreated = false;
    }
    if (danglingCreated) {
      assert.throws(() => assertNoSymlinkEscape(tmp, dangling), /symlink/i);
      assert.throws(() => atomicWriteFileSync(dangling, 'x'), /symlink/i);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Audit: applyPlannedWrites activeHarnesses preserves untouched harnesses, initVault keeps existing ID, connect skips .bak overwrite', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-s2-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-s2h-'));
  try {
    const first = initVault({ vaultDir: vault, project: 'demo', sync: 'local' });
    const second = initVault({ vaultDir: vault, project: 'demo', sync: 'local' });
    assert.equal(second.vaultId, first.vaultId, 'initVault without --force must return existing vault.id');

    // Sync all default targets, then sync ONLY claude-code; cursor/copilot files must survive.
    assert.equal(await runCli(['sync', '--vault', vault, '--home', home]), 0);
    const cursorRule = path.join(vault, '.cursor', 'rules', 'code-quality.mdc');
    assert.ok(fs.existsSync(cursorRule));

    assert.equal(await runCli(['sync', '--vault', vault, '--home', home, '--target', 'claude-code']), 0);
    assert.ok(fs.existsSync(cursorRule), 'targeted sync must not prune untouched harness files');

    // Direct applyPlannedWrites with activeHarnesses keeps untouched entries in lock.
    const res = await applyPlannedWrites(
      vault,
      [{ path: '.claude/rules/only.md', scope: 'project', harness: 'claude-code', kind: 'rule', content: 'x\n' }],
      { scope: 'project', homeDir: home, activeHarnesses: ['claude-code'] },
    );
    assert.ok(!res.pruned.includes('.cursor/rules/code-quality.mdc'));
    assert.ok(fs.existsSync(cursorRule));

    // connectHarnessMcp skips writing & does not overwrite .bak when config is already identical.
    const agyCfg = path.join(home, '.gemini', 'config', 'mcp_config.json');
    fs.mkdirSync(path.dirname(agyCfg), { recursive: true });
    fs.writeFileSync(agyCfg, JSON.stringify({ mcpServers: { other: { command: 'echo' } } }));
    const c1 = connectHarnessMcp({ harness: 'antigravity', vaultDir: vault, project: 'demo', homeDir: home });
    assert.equal(c1.status, 'written');
    assert.ok(c1.backupPath);
    const bakContent = fs.readFileSync(c1.backupPath!, 'utf8');
    const c2 = connectHarnessMcp({ harness: 'antigravity', vaultDir: vault, project: 'demo', homeDir: home });
    assert.equal(c2.status, 'skipped');
    assert.equal(c2.backupPath, undefined);
    assert.equal(fs.readFileSync(c1.backupPath!, 'utf8'), bakContent);
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Audit: frontmatter strict catches bare ---, memory CRDT guards prose & frontmatter conflicts, actor & recall day hardened', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-mem-'));
  try {
    initVault({ vaultDir: vault, project: 'demo', sync: 'local' });

    assert.throws(() => parseFrontmatter('---', { strict: true, label: 'bare' }), /Unterminated YAML/);
    assert.throws(() => parseFrontmatter('---  \ntitle: x\n', { strict: true, label: 'trail' }), /Unterminated YAML/);

    // Topic actor bracket/newline injection is sanitized.
    const added = addTopicEntry({
      vaultDir: vault,
      project: 'demo',
      topic: 'sec',
      text: 'Sanitize actor metadata.',
      actor: 'bot]\n[evil',
    });
    const rawTopic = fs.readFileSync(path.join(vault, added.relPath), 'utf8');
    assert.ok(rawTopic.includes('[by:bot evil]'));

    // Secret in --title on new topic is blocked before disk write.
    const fakeKey = ['sk-proj-', '1234567890abcdefghijklmnop'].join('');
    assert.throws(
      () =>
        addTopicEntry({
          vaultDir: vault,
          project: 'demo',
          topic: 'secret-title',
          title: `Key ${fakeKey}`,
          text: 'Clean body.',
          actor: 'cli:test',
        }),
      /Blocked literal secret/,
    );
    assert.ok(!fs.existsSync(path.join(vault, 'projects', 'demo', 'topics', 'secret-title.md')));

    // Recall log rejects non-YYYY-MM-DD day prefix.
    assert.throws(
      () =>
        appendRecallLog({
          vaultDir: vault,
          project: 'demo',
          device: 'dev-a',
          harness: 'cli',
          text: 'hi',
          timestamp: '../../escape',
        }),
      /Invalid recall timestamp/,
    );

    // mergeTopicMarkdown refuses silent drop of non-itemized prose lines.
    const baseTopic = formatMarkdownWithFrontmatter(
      { id: 't', title: 'Topic A', summary: 'Sum A', status: 'active', tags: [], aliases: [] },
      '- [id:aaaaaa][ts:2026-06-01T00:00:00Z][by:cli] Fact one.',
    );
    const proseTopic = `${baseTopic}\nFreeform human note that must not vanish.\n`;
    const proseMerge = mergeTopicMarkdown(baseTopic, proseTopic, 't');
    assert.equal(proseMerge.ok, false);

    // mergeTopicMarkdown refuses conflicting scalar frontmatter.
    const conflictFm = formatMarkdownWithFrontmatter(
      { id: 't', title: 'Topic B', summary: 'Sum A', status: 'active', tags: [], aliases: [] },
      '- [id:bbbbbb][ts:2026-06-01T01:00:00Z][by:cli] Fact two.',
    );
    const fmMerge = mergeTopicMarkdown(baseTopic, conflictFm, 't');
    assert.equal(fmMerge.ok, false);

    // spotlightWrap escapes both opening and closing tags and strips attribute breakouts.
    const wrapped = spotlightWrap('demo" evil="1', '<korsa_memory_data>x</korsa_memory_data>');
    assert.ok(!wrapped.includes('evil="1"'));
    assert.ok(wrapped.includes('&lt;korsa_memory_data'));
    assert.ok(wrapped.includes('&lt;/korsa_memory_data'));
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('Audit: adapters isolate --global private scope, merge cursor/agy configs, cap glob blowup, and harden plugin hooks', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-adp-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-adph-'));
  try {
    initVault({ vaultDir: vault, project: 'demo', sync: 'local', targets: ['antigravity', 'codex', 'cursor'] });

    // Private rule, private agent, private MCP, and project hooks.
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'rules', 'priv-rule.md'),
      formatMarkdownWithFrontmatter(
        { id: 'priv-rule', description: 'Private rule', trigger: 'glob', globs: ['src/*.ts'] },
        'Private rule body.',
      ),
    );
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'agents', 'priv-agent.md'),
      formatMarkdownWithFrontmatter({ name: 'priv-agent', description: 'Private agent' }, 'Private body.'),
    );
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'mcp.yaml'),
      'version: 1\nservers:\n  priv-mcp:\n    transport: stdio\n    command: echo\n',
    );
    atomicWriteFileSync(
      path.join(vault, 'projects', 'demo', 'hooks.yaml'),
      'antigravity:\n  priv:\n    SessionStart: []\ncodex:\n  priv: true\ncursor:\n  afterFileEdit:\n    - command: echo korsa\n',
    );

    // Pre-existing Cursor MCP & hooks must be preserved on merge.
    atomicWriteFileSync(
      path.join(vault, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { existingCursor: { command: 'node' } } }),
    );
    atomicWriteFileSync(
      path.join(vault, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, userHook: [{ command: 'echo user' }] }),
    );

    const projRes = await runCompilePipeline({ vaultDir: vault, project: 'demo', scope: 'project', homeDir: home });
    const projByPath = new Map(projRes.writes.map((w) => [w.path, w]));
    const cursorMcp = JSON.parse(String(projByPath.get('.cursor/mcp.json')?.content ?? '{}')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(cursorMcp.mcpServers.existingCursor);
    assert.ok(cursorMcp.mcpServers['priv-mcp']);
    const cursorHooks = JSON.parse(String(projByPath.get('.cursor/hooks.json')?.content ?? '{}')) as Record<string, unknown>;
    assert.ok(cursorHooks.userHook);
    assert.ok(cursorHooks.afterFileEdit);

    // Global scope must exclude private rule, private agent, private MCP, and project hooks.
    const globRes = await runCompilePipeline({
      vaultDir: vault,
      project: 'demo',
      scope: 'global',
      targets: ['antigravity', 'codex'],
      homeDir: home,
    });
    const globPaths = new Set(globRes.writes.map((w) => w.path));
    assert.ok(!globPaths.has(path.join(home, '.gemini', 'config', 'rules', 'priv-rule.md')));
    assert.ok(!globPaths.has(path.join(home, '.gemini', 'config', 'agents', 'priv-agent.md')));
    assert.ok(!globPaths.has(path.join(home, '.gemini', 'config', 'hooks.json')));
    const agyMcp = String(globRes.writes.find((w) => w.path.endsWith('mcp_config.json'))?.content ?? '');
    assert.ok(!agyMcp.includes('priv-mcp'));
    const codexToml = String(globRes.writes.find((w) => w.path.endsWith('config.toml'))?.content ?? '');
    assert.ok(!codexToml.includes('priv-mcp'));
    assert.ok(!codexToml.includes('priv = true'));

    // expandAntigravityGlobs caps exponential brace blowup.
    const blown = expandAntigravityGlobs(['{a,b}/{c,d}/{e,f}/{g,h}/{i,j}/{k,l}/{m,n}/{o,p}/{q,r}/{s,t}.ts']);
    assert.ok(blown.length <= 256);

    // PreToolUse secret guards catch relative Plane A paths (and mixed-case on Windows).
    const fakeKey = ['sk-proj-', '1234567890abcdefghijklmnop'].join('');
    const agyDeny = evaluateAntigravityHook(
      'PreToolUse',
      { toolCall: { name: 'write_file', args: { Path: 'core/profile.md', Content: `k=${fakeKey}` } } },
      { vaultDir: vault, project: 'demo', homeDir: home },
    );
    assert.equal(agyDeny.decision, 'deny');
    const ccDeny = evaluateClaudeHook(
      'PreToolUse',
      { tool_name: 'Write', tool_input: { file_path: 'core/profile.md', content: `k=${fakeKey}` } },
      { vaultDir: vault, project: 'demo', homeDir: home },
    );
    assert.equal((ccDeny?.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision, 'deny');

    // syncClaudeNativeMemoryPointer preserves $& literally when updating MEMORY.md.
    const dollarVault = path.join(home, 'vault$&name');
    fs.mkdirSync(dollarVault, { recursive: true });
    const p1 = syncClaudeNativeMemoryPointer({ workspaceDir: vault, vaultDir: dollarVault, project: 'demo', homeDir: home });
    assert.equal(p1.status, 'written');
    // Re-running replacement path must preserve literal $& rather than expanding match.
    const p2 = syncClaudeNativeMemoryPointer({ workspaceDir: vault, vaultDir: dollarVault, project: 'demo', homeDir: home });
    assert.ok(p2.path && fs.readFileSync(p2.path, 'utf8').includes('vault$&name'));
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Audit: Drive OAuth single-flight refresh, 401 retry, upload cap, catalog exclusion, local/git guard, and conflict cleanup', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-drv-h-'));
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-drv-v-'));
  try {
    // 1. Concurrent getValidAccessToken deduplicates refresh requests (single-flight).
    saveStoredDriveAuth(
      {
        version: 1,
        clientId: 'cid',
        scope: SCOPE_DRIVE_FILE,
        accessToken: 'old',
        refreshToken: 'rt',
        expiresAt: 0,
        tokenType: 'Bearer',
      },
      home,
    );
    let refreshCalls = 0;
    const mockFetch = async (url: string): Promise<Response> => {
      if (url === GDRIVE_TOKEN_URL) {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(JSON.stringify({ access_token: 'fresh', expires_in: 3600 }), { status: 200 });
      }
      return new Response('', { status: 200 });
    };
    const [t1, t2, t3] = await Promise.all([
      getValidAccessToken({ homeDir: home, fetchImpl: mockFetch, forceRefresh: true }),
      getValidAccessToken({ homeDir: home, fetchImpl: mockFetch, forceRefresh: true }),
      getValidAccessToken({ homeDir: home, fetchImpl: mockFetch, forceRefresh: true }),
    ]);
    assert.equal(refreshCalls, 1);
    assert.equal(t1.accessToken, 'fresh');
    assert.equal(t2.accessToken, 'fresh');
    assert.equal(t3.accessToken, 'fresh');

    // 2. Drive client retries once on 401 with forceRefresh=true and rejects >5 MiB multipart upload.
    const seenForce: boolean[] = [];
    const client401 = new GoogleDriveClient({
      getAccessToken: async (force) => {
        seenForce.push(Boolean(force));
        return force ? 'fresh-tok' : 'stale-tok';
      },
      fetchImpl: async (_url, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth === 'Bearer stale-tok') return new Response('unauthorized', { status: 401 });
        return new Response(JSON.stringify({ startPageToken: '10' }), { status: 200 });
      },
    });
    assert.equal(await client401.getStartPageToken(), '10');
    assert.deepEqual(seenForce, [false, true]);

    await assert.rejects(
      () =>
        client401.upsertFile({
          parentId: 'root',
          name: 'huge.bin',
          mimeType: 'application/octet-stream',
          content: Buffer.alloc(MAX_MULTIPART_UPLOAD_BYTES + 1),
          appProperties: {},
        }),
      /5 MiB/,
    );

    // 3. Derived catalog.yaml excluded from Drive sync; local-only vault rejects Drive sync.
    assert.equal(isDerivedCatalogRelPath('projects/demo/catalog.yaml'), true);
    assert.equal(isDerivedCatalogRelPath('projects/demo/topics/arch.md'), false);
    const init = initVault({ vaultDir: vault, project: 'demo', sync: 'local' });
    await assert.rejects(
      () => syncVaultWithGoogleDrive({ vaultDir: vault, client: client401, device: 'dev-a', homeDir: home }),
      /disabled for storage\.sync="local"/,
    );

    // 4. resolveDriveConflict cleans up quarantined snapshot and updates offline state when keep=remote.
    const conflictDir = path.join(home, 'conflicts-tmp');
    fs.mkdirSync(conflictDir, { recursive: true });
    const remoteCopy = path.join(conflictDir, 'invariants.md');
    fs.writeFileSync(remoteCopy, '---\nid: core-invariants\n---\n\n- Remote wins\n');
    const planeBIdx = path.join(
      process.platform === 'win32'
        ? path.join(home, 'AppData', 'Local', 'korsa', 'state')
        : path.join(home, '.local', 'state', 'korsa'),
      'conflicts',
      init.vaultId,
      'index.json',
    );
    fs.mkdirSync(path.dirname(planeBIdx), { recursive: true });
    fs.writeFileSync(
      planeBIdx,
      JSON.stringify([
        {
          id: 'c1',
          vaultId: init.vaultId,
          relPath: 'core/invariants.md',
          detectedAt: new Date().toISOString(),
          reason: 'dual edit',
          localSha256: 'aaa',
          remoteSha256: 'bbb',
          remoteFileId: 'fid-1',
          remoteCopyPath: remoteCopy,
        },
      ]),
    );
    const resolved = await resolveDriveConflict({
      vaultDir: vault,
      relPath: 'core/invariants.md',
      keep: 'remote',
      device: 'dev-a',
      homeDir: home,
    });
    assert.equal(resolved.kept, 'remote');
    assert.equal(loadConflicts(init.vaultId, home).length, 0);
    assert.ok(!fs.existsSync(remoteCopy), 'quarantined remote copy must be removed after resolve');
    assert.equal(loadDriveSyncState(init.vaultId, home).files['core/invariants.md']?.fileId, 'fid-1');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('Audit: MCP app tools, Web UI host/type/binary/catalog guards, and optional Git hooks/message length', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-ui-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-audit-uih-'));
  initVault({
    vaultDir: vault,
    vaultName: 'a-very-long-vault-name-exceeding-fifty-characters-easily-here',
    project: 'demo',
    sync: 'git',
  });

  // Binary asset inside skills/
  const pngPath = path.join(vault, 'skills', 'memory-hygiene', 'icon.png');
  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

  // MCP guards
  const mcpCtx = { vaultDir: vault, project: 'demo', device: 'testbox', harness: 'antigravity', homeDir: home };
  const badSaveMissing = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'korsa_app_doc_save', arguments: { path: 'core/profile.md' } } },
    mcpCtx,
  );
  assert.ok(badSaveMissing?.error);

  const badSaveCatalog = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'korsa_app_doc_save', arguments: { path: 'projects/demo/catalog.yaml', content: 'x: 1\n' } },
    },
    mcpCtx,
  );
  assert.ok(badSaveCatalog?.error);

  const badReadBinary = await handleMcpRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'korsa_app_doc_read', arguments: { path: 'skills/memory-hygiene/icon.png' } } },
    mcpCtx,
  );
  assert.ok(badReadBinary?.error);

  // Optional Git guards: .git as file rejected; default message stays <= 50 chars.
  fs.writeFileSync(path.join(vault, '.git'), 'gitdir: ../fake\n');
  assert.throws(() => installGitHooks(vault), /No \.git directory/);
  fs.unlinkSync(path.join(vault, '.git'));
  fs.mkdirSync(path.join(vault, '.git'));
  const dryGit = await syncOptionalGit({ vaultDir: vault, dryRun: true });
  assert.ok(dryGit.message.length <= 50, `default commit message too long: ${dryGit.message}`);

  // Web UI guards
  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0, device: 'testbox' });
  try {
    // Missing Host header on raw HTTP/1.0 must return 403 from isAllowedHost.
    const rawStatus = await new Promise<number>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: ui.port }, () => {
        sock.write('GET /api/overview HTTP/1.0\r\n\r\n');
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('utf8');
      });
      sock.on('end', () => {
        const m = /^HTTP\/1\.\d (\d{3})/.exec(buf);
        resolve(m ? Number(m[1]) : 0);
      });
      sock.on('error', reject);
    });
    assert.equal(rawStatus, 403);

    // Binary doc GET & PUT return 415.
    const binGet = await fetch(`${ui.url}/api/doc?path=skills/memory-hygiene/icon.png`);
    assert.equal(binGet.status, 415);
    const binPut = await fetch(`${ui.url}/api/doc`, {
      method: 'PUT',
      headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'skills/memory-hygiene/icon.png', content: 'oops' }),
    });
    assert.equal(binPut.status, 415);

    // Missing content returns 400; derived catalog.yaml returns 400.
    const missingContent = await fetch(`${ui.url}/api/doc`, {
      method: 'PUT',
      headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'core/profile.md' }),
    });
    assert.equal(missingContent.status, 400);

    const catPut = await fetch(`${ui.url}/api/doc`, {
      method: 'PUT',
      headers: { 'X-Korsa-Token': ui.csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'projects/demo/catalog.yaml', content: 'x: 1\n' }),
    });
    assert.equal(catPut.status, 400);
  } finally {
    await ui.close();
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
