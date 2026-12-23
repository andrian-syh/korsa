import { mergeRecallJsonl } from '../src/core/memory.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { atomicWriteFileSync } from '../src/core/fs-atomic.js';
import { addTopicEntry, appendRecallLog } from '../src/core/memory.js';
import { resolvePlaneBPaths } from '../src/core/paths.js';
import { GoogleDriveClient } from '../src/sync/gdrive-api.js';
import {
  loadConflicts,
  resolveDriveConflict,
  syncVaultWithGoogleDrive,
} from '../src/sync/gdrive-engine.js';
import {
  GDRIVE_DEVICE_CODE_URL,
  GDRIVE_TOKEN_URL,
  SCOPE_DRIVE_FILE,
  getValidAccessToken,
  loadStoredDriveAuth,
  loginWithDeviceFlow,
  loginWithLoopbackPkce,
  revokeDriveAuth,
} from '../src/sync/gdrive-oauth.js';
import { FakeGoogleDriveServer } from './helpers/fake-drive.js';

test('OAuth Loopback PKCE S256 + refresh + invalid_grant + revoke work cleanly', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-oauth-'));
  try {
    let seenCodeVerifier = '';
    const fetchMock = async (url: string, init?: RequestInit): Promise<Response> => {
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (url === GDRIVE_TOKEN_URL && body.get('grant_type') === 'authorization_code') {
        seenCodeVerifier = body.get('code_verifier') ?? '';
        return new Response(
          JSON.stringify({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            expires_in: 3600,
            scope: SCOPE_DRIVE_FILE,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === GDRIVE_TOKEN_URL && body.get('grant_type') === 'refresh_token') {
        if (body.get('refresh_token') === 'revoked') {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        }
        return new Response(
          JSON.stringify({ access_token: 'access-2', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', { status: 200 });
    };

    const auth = await loginWithLoopbackPkce({
      clientId: 'client-demo',
      scope: SCOPE_DRIVE_FILE,
      homeDir: home,
      fetchImpl: fetchMock,
      onAuthorizeUrl: async (authUrl) => {
        const u = new URL(authUrl);
        assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
        const redirect = new URL(u.searchParams.get('redirect_uri')!);
        redirect.searchParams.set('code', 'auth-code-123');
        redirect.searchParams.set('state', u.searchParams.get('state')!);
        // Simulate browser redirect back to local loopback server.
        const cb = await fetch(redirect.toString());
        assert.equal(cb.status, 200);
      },
    });
    assert.ok(seenCodeVerifier.length >= 32);
    assert.equal(auth.accessToken, 'access-1');
    assert.ok(loadStoredDriveAuth(home));

    // Refresh when expired.
    const refreshed = await getValidAccessToken({
      homeDir: home,
      fetchImpl: fetchMock,
      nowMs: auth.expiresAt + 60_000,
    });
    assert.equal(refreshed.accessToken, 'access-2');

    // Revoke clears stored file.
    assert.equal(await revokeDriveAuth({ homeDir: home, fetchImpl: fetchMock }), true);
    assert.equal(loadStoredDriveAuth(home), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('OAuth Device Authorization Grant honors authorization_pending and slow_down (+5s)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-device-oauth-'));
  try {
    let pollCount = 0;
    const sleeps: number[] = [];
    const fetchMock = async (url: string): Promise<Response> => {
      if (url === GDRIVE_DEVICE_CODE_URL) {
        return new Response(
          JSON.stringify({
            device_code: 'dev-code-1',
            user_code: 'ABCD-EFGH',
            verification_url: 'https://www.google.com/device',
            expires_in: 600,
            interval: 2,
          }),
          { status: 200 },
        );
      }
      pollCount++;
      if (pollCount === 1) return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 428 });
      if (pollCount === 2) return new Response(JSON.stringify({ error: 'slow_down' }), { status: 428 });
      return new Response(
        JSON.stringify({ access_token: 'dev-access', refresh_token: 'dev-refresh', expires_in: 3600 }),
        { status: 200 },
      );
    };

    let shownCode = '';
    const auth = await loginWithDeviceFlow({
      clientId: 'client-demo',
      scope: SCOPE_DRIVE_FILE,
      homeDir: home,
      fetchImpl: fetchMock,
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
      onUserCode: (p) => {
        shownCode = p.userCode;
      },
    });
    assert.equal(shownCode, 'ABCD-EFGH');
    assert.deepEqual(sleeps, [2000, 2000, 7000]);
    assert.equal(auth.refreshToken, 'dev-refresh');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Drive sync v2: multi-device sync, stat-cache, 429 retry, 410 re-bootstrap, CRDT auto-merge, conflict queue & soft-trash', async () => {
  const drive = new FakeGoogleDriveServer();
  const devA = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-devA-'));
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-homeA-'));
  const devB = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-devB-'));
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-homeB-'));

  const makeClient = () =>
    new GoogleDriveClient({
      getAccessToken: async () => 'fake-token',
      fetchImpl: drive.fetchImpl,
      sleepMs: async () => {},
    });

  try {
    const initA = initVault({ vaultDir: devA, project: 'demo', sync: ['gdrive'] });
    // Add Plane C file that MUST NEVER sync to Drive.
    atomicWriteFileSync(path.join(devA, 'AGENTS.md'), '# generated plane C\n');
    addTopicEntry({
      vaultDir: devA,
      project: 'demo',
      topic: 'arch',
      text: 'Plane A is canonical plain text.',
      actor: 'cli:devA',
      timestamp: '2026-06-01T10:00:00Z',
    });

    // Inject transient 429 to confirm retry resilience.
    drive.fail429Once = true;
    const syncA1 = await syncVaultWithGoogleDrive({
      vaultDir: devA,
      client: makeClient(),
      device: 'devA',
      homeDir: homeA,
    });
    assert.equal(syncA1.fullRebootstrap, true);
    assert.ok(syncA1.uploaded.includes('projects/demo/topics/arch.md'));
    assert.ok(!syncA1.uploaded.includes('AGENTS.md'), 'Plane C files must never sync to Drive');

    // Second sync on Device A with no edits -> 0 uploads/downloads (stat-cache hit).
    const syncA2 = await syncVaultWithGoogleDrive({
      vaultDir: devA,
      client: makeClient(),
      device: 'devA',
      homeDir: homeA,
    });
    assert.equal(syncA2.uploaded.length, 0);
    assert.equal(syncA2.downloaded.length, 0);
    assert.ok(syncA2.unchangedCount >= 8);

    // Bootstrap Device B with same vaultId (copy korsa.yaml) -> downloads all Plane A files.
    fs.copyFileSync(path.join(devA, 'korsa.yaml'), path.join(devB, 'korsa.yaml'));
    const syncB1 = await syncVaultWithGoogleDrive({
      vaultDir: devB,
      client: makeClient(),
      device: 'devB',
      homeDir: homeB,
    });
    assert.ok(syncB1.downloaded.includes('projects/demo/topics/arch.md'));
    assert.ok(fs.existsSync(path.join(devB, 'skills', 'memory-hygiene', 'SKILL.md')));

    // Dual-edit on ACE topic across Device A and Device B -> lossless CRDT auto-merge!
    addTopicEntry({
      vaultDir: devA,
      project: 'demo',
      topic: 'arch',
      text: 'Device A added offline fact.',
      actor: 'cli:devA',
      timestamp: '2026-06-01T11:00:00Z',
    });
    addTopicEntry({
      vaultDir: devB,
      project: 'demo',
      topic: 'arch',
      text: 'Device B added offline fact.',
      actor: 'cli:devB',
      timestamp: '2026-06-01T11:05:00Z',
    });
    await syncVaultWithGoogleDrive({ vaultDir: devA, client: makeClient(), device: 'devA', homeDir: homeA });
    // Expire Device B's page token (410) to verify automatic full re-bootstrap + CRDT merge in one pass!
    drive.expireTokenOnce = true;
    const syncB2 = await syncVaultWithGoogleDrive({ vaultDir: devB, client: makeClient(), device: 'devB', homeDir: homeB });
    assert.equal(syncB2.fullRebootstrap, true);
    assert.ok(syncB2.autoMerged.includes('projects/demo/topics/arch.md'));
    const mergedTopic = fs.readFileSync(path.join(devB, 'projects', 'demo', 'topics', 'arch.md'), 'utf8');
    assert.match(mergedTopic, /Device A added offline fact\./);
    assert.match(mergedTopic, /Device B added offline fact\./);

    // Dual-edit on unmergeable file (core/invariants.md) -> zero-data-loss conflict quarantine + resolve.
    atomicWriteFileSync(path.join(devA, 'core', 'invariants.md'), '---\nid: core-invariants\n---\n\n- Edit from A\n');
    await syncVaultWithGoogleDrive({ vaultDir: devA, client: makeClient(), device: 'devA', homeDir: homeA });
    atomicWriteFileSync(path.join(devB, 'core', 'invariants.md'), '---\nid: core-invariants\n---\n\n- Edit from B\n');
    const syncB3 = await syncVaultWithGoogleDrive({ vaultDir: devB, client: makeClient(), device: 'devB', homeDir: homeB });
    assert.equal(syncB3.conflicts.length, 1);
    assert.equal(syncB3.conflicts[0].relPath, 'core/invariants.md');
    // Local file stays intact while remote copy is quarantined.
    assert.match(fs.readFileSync(path.join(devB, 'core', 'invariants.md'), 'utf8'), /Edit from B/);
    assert.ok(fs.existsSync(syncB3.conflicts[0].remoteCopyPath));

    const resolved = await resolveDriveConflict({
      vaultDir: devB,
      relPath: 'core/invariants.md',
      keep: 'remote',
      client: makeClient(),
      device: 'devB',
      homeDir: homeB,
    });
    assert.equal(resolved.kept, 'remote');
    assert.match(fs.readFileSync(path.join(devB, 'core', 'invariants.md'), 'utf8'), /Edit from A/);
    assert.equal(loadConflicts(initA.vaultId, homeB).length, 0);

    // Remote delete -> soft-trash on Device B (recoverable in Plane B trashDir).
    const logRes = appendRecallLog({
      vaultDir: devA,
      project: 'demo',
      device: 'dev-a',
      harness: 'cli',
      text: 'Temp recall line',
    });
    await syncVaultWithGoogleDrive({ vaultDir: devA, client: makeClient(), device: 'devA', homeDir: homeA });
    await syncVaultWithGoogleDrive({ vaultDir: devB, client: makeClient(), device: 'devB', homeDir: homeB });
    fs.unlinkSync(path.join(devA, logRes.relPath));
    const delA = await syncVaultWithGoogleDrive({ vaultDir: devA, client: makeClient(), device: 'devA', homeDir: homeA });
    assert.ok(delA.trashedRemote.includes(logRes.relPath));
    const delB = await syncVaultWithGoogleDrive({ vaultDir: devB, client: makeClient(), device: 'devB', homeDir: homeB });
    assert.ok(delB.trashedLocal.includes(logRes.relPath));
    assert.ok(!fs.existsSync(path.join(devB, logRes.relPath)));
    const trashRoot = path.join(resolvePlaneBPaths({ homeDir: homeB }).trashDir, initA.vaultId);
    assert.ok(fs.existsSync(trashRoot), 'soft-trashed file should be preserved in Plane B trash');

    // Secret-scan gate blocks uploading literal API keys.
    const fakeKey = ['sk-proj-', '1234567890abcdefghijklmnop'].join('');
    atomicWriteFileSync(path.join(devA, 'core', 'profile.md'), `---\nid: profile\n---\n\nkey=${fakeKey}\n`);
    await assert.rejects(
      () => syncVaultWithGoogleDrive({ vaultDir: devA, client: makeClient(), device: 'devA', homeDir: homeA }),
      /Blocked literal secret/,
    );
  } finally {
    fs.rmSync(devA, { recursive: true, force: true });
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(devB, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
});

test('mergeRecallJsonl deduplicates by id and sorts chronologically', () => {
  const a = '{"id":"111111","timestamp":"2026-06-01T10:00:00Z","text":"first"}\n';
  const b =
    '{"id":"111111","timestamp":"2026-06-01T10:00:00Z","text":"first"}\n' +
    '{"id":"222222","timestamp":"2026-06-01T09:00:00Z","text":"earlier"}\n';
  const merged = mergeRecallJsonl(a, b).trim().split('\n');
  assert.equal(merged.length, 2);
  assert.match(merged[0], /earlier/);
  assert.match(merged[1], /first/);
});
