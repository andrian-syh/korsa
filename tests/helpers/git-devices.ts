import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, type TestContext } from 'node:test';
import { initVault } from '../../src/cli/init.js';
import { addTopicEntry } from '../../src/core/memory.js';
import type { SyncProviderId } from '../../src/core/types.js';
import { connectGit, syncWithGit } from '../../src/sync/git-engine.js';
import { SyncError } from '../../src/sync/sync-store.js';

// Real Git against a local bare repository, away from the configuration of the person who runs the tests.
export const gitHome = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-git-home-'));
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(gitHome, 'config');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Tester\n\temail = tester@example.com\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n');
after(() => fs.rmSync(gitHome, { recursive: true, force: true }));

export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const PROFILE = 'core/profile.md';
export const code = (expected: string) => (err: unknown) => err instanceof SyncError && (assert.equal(err.code, expected, err.message), true);

export function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-gs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export function device(t: TestContext, vaultDir: string, name: string) {
  const homeDir = tempDir(t);
  const file = (rel: string) => path.join(vaultDir, rel);
  const ctx = { vaultDir, homeDir, device: name };
  return {
    ctx, vaultDir, homeDir,
    read: (rel: string) => fs.readFileSync(file(rel), 'utf8'),
    has: (rel: string) => fs.existsSync(file(rel)),
    put: (rel: string, content: string) => { fs.mkdirSync(path.dirname(file(rel)), { recursive: true }); fs.writeFileSync(file(rel), content); },
    rm: (rel: string) => fs.rmSync(file(rel)),
    sync: () => syncWithGit({ vaultDir, homeDir }),
    git: (...args: string[]) => git(vaultDir, ...args),
    fact: (text: string) => addTopicEntry({ vaultDir, project: 'demo', topic: 'auth', text, actor: name }),
  };
}

export async function twoDevices(t: TestContext, sync: SyncProviderId[] = ['git']) {
  const bare = path.join(tempDir(t), 'remote.git');
  git(gitHome, 'init', '-q', '--bare', bare);
  const first = path.join(tempDir(t), 'a');
  initVault({ vaultDir: first, project: 'demo', sync });
  const a = device(t, first, 'a');
  await connectGit(first, bare);
  await a.sync();
  const second = path.join(tempDir(t), 'b');
  git(gitHome, 'clone', '-q', bare, second);
  const b = device(t, second, 'b');
  return { a, b, bare, remote: (rel: string) => git(bare, 'show', `main:${rel}`), log: () => git(bare, 'log', '--format=%s', 'main').split('\n') };
}

/** Lets one file arrive in a vault and then fails, as a full disk does. */
export async function withFullDisk(vaultDir: string, run: () => Promise<unknown>): Promise<void> {
  const rename = fs.renameSync;
  let arrived = 0;
  fs.renameSync = (from, to) => {
    const rel = path.relative(vaultDir, String(to));
    if (!rel.startsWith('..') && !rel.startsWith('.git') && ++arrived > 1) throw new Error('disk full');
    rename(from, to);
  };
  try {
    await run();
  } finally {
    fs.renameSync = rename;
  }
}

export function vaultIdOf(vaultDir: string): string {
  return /id: (\S+)/.exec(fs.readFileSync(path.join(vaultDir, 'korsa.yaml'), 'utf8'))![1];
}
