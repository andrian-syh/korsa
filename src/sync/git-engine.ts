// Two-way sync through a Git repository: commit, fetch, merge, push. It never forces a push, never touches
// what the user staged elsewhere, and changes the working tree only after the whole merge is known.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadVaultConfig, parseVaultConfig } from '../core/config.js';
import { normalizeLf } from '../core/frontmatter.js';
import { atomicWriteFileSync, sha256 } from '../core/fs-atomic.js';
import { keepVersions } from '../core/history.js';
import { mergeMemoryFile, refreshProjectCatalog } from '../core/memory.js';
import { assertNoSymlinkEscape, detectCaseCollisions, resolveInside, validatePortableRelPath } from '../core/paths.js';
import { isDerivedCatalogRelPath, isIgnoredName, isPlaneARelPath, isTextFile } from '../core/plane-a.js';
import { assertNoSecrets, assertNoSecretsInBytes, findSecrets } from '../core/secrets.js';
import { ownsVaultPath, planSync, VAULT_TIERS, type SyncPlan } from '../core/sync-plan.js';
import type { KorsaVaultConfig } from '../core/types.js';
import { removeVaultFile } from '../core/vault-doc.js';
import { withVaultLock } from '../core/vault-lock.js';
import { gitEnv, validateCommitMessage } from './git-layer.js';
import { acquireSyncLock, loadConflicts, loadSyncStatus, recordConflict, saveConflicts, SyncError, updateSyncStatus, type ConflictRecord, type OpenFiles } from './sync-store.js';

const LOCAL_TIMEOUT_MS = 60_000;
const NETWORK_TIMEOUT_MS = 120_000;
const MIN_GIT = [2, 38] as const;
const PUSH_ATTEMPTS = 3;
const DELETED = 'deleted';
/** Names the vault in its commits, because korsa.yaml can be with another provider. */
const VAULT_TRAILER = 'Korsa-Vault';
const EXECUTABLE_MODE = '100755';
const SYMLINK_MODE = '120000';
const SUBMODULE_MODE = '160000';

interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

interface GitOptions {
  input?: string | Buffer;
  env?: Record<string, string>;
  network?: boolean;
  /** Exit codes that are an answer and not a failure. */
  allow?: readonly number[];
}

function git(cwd: string, args: readonly string[], { input, env, network = false, allow = [] }: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--literal-pathspecs', ...args], {
      cwd,
      windowsHide: true,
      timeout: network ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS,
      // Background work must fail with a reason instead of waiting for a password nobody sees.
      env: { ...gitEnv(), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', KORSA_SYNC: '1', ...env },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'ENOENT' ? new SyncError('git-missing', 'Git is not installed, or not on the PATH. Install Git 2.38 or later.') : e));
    // After a timeout, a helper such as git-remote-https can live on and hold the pipes open, and "close" would never come.
    child.on('exit', (code) => {
      if (code !== null) return;
      child.stdout.destroy();
      child.stderr.destroy();
    });
    child.on('close', (code) => {
      const stderr = Buffer.concat(err).toString('utf8').trim();
      if (code === 0 || allow.includes(code ?? -1)) resolve({ code: code ?? 0, stdout: Buffer.concat(out), stderr });
      else reject(gitError(args[args[0] === '-c' ? 2 : 0], stderr || (code === null ? 'it took too long' : Buffer.concat(out).toString('utf8').trim())));
    });
    // Git may stop reading early, and its exit code already says why.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

function gitError(command: string, stderr: string): SyncError {
  const text = withoutPassword(stderr);
  if (command === 'commit' && /failed to sign|cannot spawn \S*gpg|took too long/i.test(text)) {
    return new SyncError('signing', `Git could not finish the commit, most likely because it signs commits and the key is locked or missing. Unlock the key, or run "git config commit.gpgsign false" in the vault folder. ${text}`);
  }
  if (/could not resolve|unable to access|connection (timed out|refused|reset)|network is unreachable|took too long/i.test(text) && !/40[13]/.test(text)) {
    return new SyncError('offline', `Git cannot reach the remote: ${text}`);
  }
  if (/authentication failed|host key verification failed|could not read (username|password)|permission denied|terminal prompts disabled|repository not found|error: 40[13]/i.test(text)) {
    return new SyncError('auth', `The remote refused the sign-in of Git. Run "git ls-remote" once in a terminal in the vault folder to sign in, then try again. ${text}`);
  }
  if (/does not appear to be a git repository|repository .* does not exist/i.test(text)) {
    return new SyncError('not-found', 'There is no Git repository at the saved address. Check the address and whether it was moved');
  }
  return new SyncError('failed', `git ${command} failed: ${text}`);
}

const withoutPassword = (text: string) => text.replace(/(\/\/[^\s/:@]+):[^\s/@]+@/g, '$1:***@');
const text = async (cwd: string, args: readonly string[], options?: GitOptions) => (await git(cwd, args, options)).stdout.toString('utf8').trim();
/** Output of a command that uses exit code 1 for "there is none". */
const maybe = async (cwd: string, args: readonly string[]) => {
  const res = await git(cwd, args, { allow: [1, 2, 128] });
  return res.code === 0 ? res.stdout.toString('utf8').trim() : '';
};
/** Waits for every command, also after one failed: a Git process that still runs keeps its folder locked on Windows. */
const allDone = async <T extends readonly unknown[]>(commands: readonly [...T]) => {
  await Promise.allSettled(commands);
  return Promise.all(commands);
};
const fields = (stdout: Buffer) => stdout.toString('utf8').split('\0').filter(Boolean);

// --- Connection ---

export interface GitConnection {
  hasRepo: boolean;
  remote: string;
  branch: string;
  url: string;
}

/** Local facts only, so a page can show them without waiting for a network. */
export async function describeGit(vaultDir: string, config: KorsaVaultConfig): Promise<GitConnection> {
  const { remote, branch } = config.storage.providers.git;
  const hasRepo = fs.existsSync(path.join(vaultDir, '.git'));
  const url = hasRepo ? await maybe(vaultDir, ['remote', 'get-url', remote]).catch(() => '') : '';
  return { hasRepo, remote, branch, url: withoutPassword(url) };
}

function assertRemoteUrl(url: string): void {
  if (!url || url.startsWith('-') || /[\r\n\0]/.test(url) || /^ext::/i.test(url)) throw new SyncError('bad-url', 'This is not a repository address Git can use');
  if (withoutPassword(url) !== url || findSecrets(url).length > 0) {
    throw new SyncError('password-url', 'The address holds a password or token. Remove it, and let Git ask for the sign-in instead');
  }
}

/** Points the vault at a repository, and creates the local one when there is none yet. */
export async function connectGit(vaultDir: string, url: string): Promise<GitConnection> {
  const dir = path.resolve(vaultDir);
  const config = loadVaultConfig(dir);
  const { remote, branch } = config.storage.providers.git;
  assertRemoteUrl(url.trim());
  await assertGitVersion(dir);
  if (!fs.existsSync(path.join(dir, '.git'))) await git(dir, ['init', '-q', '-b', branch]);
  const known = await maybe(dir, ['remote', 'get-url', remote]);
  if (known !== url.trim()) {
    await git(dir, ['remote', known ? 'set-url' : 'add', remote, url.trim()]);
    // It describes the repository at the old address, and the new one can be empty.
    await maybe(dir, ['update-ref', '-d', `refs/remotes/${remote}/${branch}`]);
  }
  return describeGit(dir, config);
}

async function assertGitVersion(dir: string): Promise<void> {
  const [major, minor] = (/(\d+)\.(\d+)/.exec(await text(dir, ['--version'])) ?? []).slice(1).map(Number);
  if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1])) {
    throw new SyncError('git-old', `Git ${major}.${minor} is too old. Sync needs Git ${MIN_GIT.join('.')} or later`);
  }
}

/** Fails with the first thing that would stop a sync, and returns the commit of the remote branch, if any. */
export async function checkGit(vaultDir: string, config: KorsaVaultConfig): Promise<string | null> {
  const dir = path.resolve(vaultDir);
  const { remote, branch } = config.storage.providers.git;
  await assertGitVersion(dir);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    throw new SyncError('no-repo', 'The vault is not a Git repository yet. Enter the address of your repository, or run "korsa git connect <url>"');
  }
  // First, because it says why Git refuses a folder, such as one that belongs to another user.
  const gitDir = await gitDirOf(dir);
  const head = await maybe(dir, ['symbolic-ref', '--short', 'HEAD']);
  if (head !== branch) throw new SyncError('wrong-branch', `The repository is on ${head ? `branch "${head}"` : 'no branch'}, and sync uses "${branch}"`);
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].some((f) => fs.existsSync(path.join(gitDir, f)))) {
    throw new SyncError('unfinished', 'A merge or rebase is unfinished in this repository. Finish or abort it first');
  }
  const url = await maybe(dir, ['remote', 'get-url', remote]);
  if (!url) throw new SyncError('no-remote', `The repository has no remote named "${remote}"`);
  assertRemoteUrl(url);
  if (!(await maybe(dir, ['var', 'GIT_AUTHOR_IDENT']))) {
    throw new SyncError('no-identity', 'Git does not know your name and email. Set them with "git config --global user.name" and "user.email"');
  }
  const ref = `refs/heads/${branch}`;
  const found = await text(dir, [...(await sshOptions(dir)), 'ls-remote', '--heads', remote, ref], { network: true });
  return found ? found.split(/\s/)[0] : null;
}

const gitDirOf = async (dir: string): Promise<string> => path.resolve(dir, await text(dir, ['rev-parse', '--git-dir']));

/** SSH asks on the terminal itself, so it gets its own switch, unless the user configured SSH. */
async function sshOptions(dir: string): Promise<string[]> {
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || (await maybe(dir, ['config', 'core.sshCommand']))) return [];
  return ['-c', 'core.sshCommand=ssh -o BatchMode=yes'];
}

// --- Sync ---

export interface GitSyncReport {
  sent: string[];
  received: string[];
  merged: string[];
  conflicts: ConflictRecord[];
  message: string;
}

export interface GitSyncOptions {
  vaultDir: string;
  homeDir?: string;
  message?: string;
  dryRun?: boolean;
  /** Replaces the plan that the settings of the vault give. */
  plan?: SyncPlan;
}

interface Run {
  dir: string;
  homeDir?: string;
  vaultId: string;
  plan: SyncPlan;
  remote: string;
  branch: string;
}

/** People add .gitkeep on purpose, to keep an empty folder in Git. */
const isLeftover = (relPath: string) => !relPath.endsWith('/.gitkeep') && isIgnoredName(path.posix.basename(relPath));
const isOwn = (plan: SyncPlan, relPath: string) => isPlaneARelPath(relPath) && ownsVaultPath(plan, 'git', relPath) && !isDerivedCatalogRelPath(relPath) && !isLeftover(relPath);

function commitMessage(config: KorsaVaultConfig, custom?: string): string {
  const named = `chore(korsa): sync vault ${config.vault.name}`;
  const message = custom?.trim() || (named.length <= 50 ? named : 'chore(korsa): sync vault');
  assertNoSecrets(message, 'git commit message');
  const problems = validateCommitMessage(message);
  if (problems.length > 0) throw new Error(`Invalid commit message: ${problems.join('; ')}`);
  return message;
}

/** What Git owns in the vault, as paths for a Git command. */
const ownRoots = (plan: SyncPlan): string[] => [...plan.folders.git, ...(ownsVaultPath(plan, 'git', 'korsa.yaml') ? ['korsa.yaml'] : [])];

/** Files of Git's folders that differ from the last commit. Each is safe to commit. */
async function changedFiles({ dir, plan }: Run): Promise<string[]> {
  const { stdout } = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...ownRoots(plan)]);
  const files = fields(stdout).map((entry) => entry.slice(3)).filter((p) => isOwn(plan, p));
  for (const relPath of files) {
    validatePortableRelPath(relPath);
    const abs = resolveInside(dir, relPath, 'Vault sync file');
    assertNoSymlinkEscape(dir, abs, 'Vault sync file');
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new SyncError('failed', `"${relPath}" is a repository of its own, which sync cannot include`);
    if (stat) assertNoSecretsInBytes(fs.readFileSync(abs), relPath);
  }
  return files;
}

/** Files of Git's folders that are not on the remote branch as of the last sync. Local facts only, so a page can show them without a network. */
export async function openForGit(vaultDir: string, config: KorsaVaultConfig): Promise<OpenFiles> {
  const dir = path.resolve(vaultDir);
  if (!fs.existsSync(path.join(dir, '.git'))) return { waiting: [], left: [] };
  const plan = planSync(config.storage);
  const { remote, branch } = config.storage.providers.git;
  const [index, bases, tracking] = await allDone([text(dir, ['rev-parse', '--git-path', 'index']), loadBases(dir), revision(dir, `refs/remotes/${remote}/${branch}`)]);
  // A fetch moves the remote branch before its files arrive here, so only the commit both sides share tells what this device changed.
  const shared = tracking && (await maybe(dir, ['merge-base', 'HEAD', tracking]));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-index-'));
  try {
    // "git diff" refreshes the index and locks it meanwhile. On a copy it cannot stop another Git command.
    const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
    const stat = fs.statSync(path.resolve(dir, index), { throwIfNoEntry: false });
    if (stat) {
      fs.copyFileSync(path.resolve(dir, index), env.GIT_INDEX_FILE);
      // Git reads a file again when it is as new as the index, so the copy keeps the time.
      fs.utimesSync(env.GIT_INDEX_FILE, stat.atime, stat.mtime);
    }
    const list = async (...args: string[]) => fields((await git(dir, args, { env })).stdout).filter((p) => isOwn(plan, p));
    const others = ['ls-files', '--others', '--exclude-standard', '-z'];
    const [known, untracked, ignored] = await allDone([
      shared ? list('diff', '--name-only', '--no-renames', '-z', shared) : list('ls-files', '-z'),
      list(...others),
      list(...others, '--ignored', '--', ...ownRoots(plan)),
    ]);
    // In a folder that Git just got, a missing file is one that did not arrive yet.
    const waiting = [...new Set([...known, ...untracked])].filter((p) => bases?.[rootOf(p)] === undefined || fs.existsSync(path.join(dir, p)));
    return { waiting, left: ignored.map((relPath) => ({ relPath, reason: 'ignored' })) };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const revision = (dir: string, name: string) => maybe(dir, ['rev-parse', '--verify', '--quiet', name]);

/** Reads many blobs with one process, because starting Git for each file takes minutes on a large vault. */
async function readBlobs(dir: string, oids: Iterable<string>): Promise<Map<string, Buffer>> {
  const wanted = [...new Set(oids)];
  const blobs = new Map<string, Buffer>();
  if (wanted.length === 0) return blobs;
  const { stdout } = await git(dir, ['cat-file', '--batch'], { input: `${wanted.join('\n')}\n` });
  let at = 0;
  for (const oid of wanted) {
    const lineEnd = stdout.indexOf(10, at);
    const header = stdout.toString('utf8', at, lineEnd);
    const size = Number(/ blob (\d+)$/.exec(header)?.[1]);
    if (!Number.isInteger(size)) throw new SyncError('failed', `Git cannot read an object of the vault: ${header}`);
    blobs.set(oid, stdout.subarray(lineEnd + 1, lineEnd + 1 + size));
    at = lineEnd + 1 + size + 1;
  }
  return blobs;
}

interface Side {
  mode: string;
  oid: string;
}

/** Result of merging two commits without touching a file: a tree, and the paths Git could not decide. Without a shared history, every file counts as new on both sides. */
async function mergeTrees(dir: string, ours: string, theirs: string): Promise<{ tree: string; undecided: Map<string, { ours?: Side; theirs?: Side }> }> {
  // Without rename detection a renamed file is one removed and one added file, as in every other provider.
  const { stdout } = await git(dir, ['-c', 'merge.renames=false', 'merge-tree', '--write-tree', '--allow-unrelated-histories', '-z', '--no-messages', ours, theirs], { allow: [1] });
  const [tree, ...entries] = fields(stdout);
  const undecided = new Map<string, { ours?: Side; theirs?: Side }>();
  for (const entry of entries) {
    const m = /^(\d+) ([a-f0-9]+) ([123])\t([\s\S]+)$/.exec(entry);
    if (!m) continue;
    const clash = /^([\s\S]+)~[a-f0-9]{40,64}(?:_\d+)?$/.exec(m[4]);
    if (clash) throw new SyncError('name-clash', `"${clash[1]}" is a file on one device and a folder on another. Rename or remove one of them, then sync again`);
    const sides = undecided.get(m[4]) ?? {};
    if (m[3] === '2') sides.ours = { mode: m[1], oid: m[2] };
    if (m[3] === '3') sides.theirs = { mode: m[1], oid: m[2] };
    undecided.set(m[4], sides);
  }
  return { tree, undecided };
}

/** Changes a tree through an index of its own, and returns the new tree. */
async function changeTree(dir: string, tree: string, change: (env: Record<string, string>) => Promise<unknown>): Promise<string> {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
    await git(dir, ['read-tree', tree], { env });
    await change(env);
    return await text(dir, ['write-tree'], { env });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Writes decided files into a tree. */
async function editTree(dir: string, tree: string, decisions: ReadonlyMap<string, Side | null>): Promise<string> {
  if (decisions.size === 0) return tree;
  const input = [...decisions].map(([p, side]) => (side ? `${side.mode} ${side.oid}\t${p}\0` : `0 ${'0'.repeat(tree.length)}\t${p}\0`)).join('');
  return changeTree(dir, tree, (env) => git(dir, ['update-index', '-z', '--add', '--index-info'], { env, input }));
}

const listed = (files: readonly string[]) => files.map((p) => `${p}\0`).join('');
const FROM_INPUT = ['--pathspec-from-file=-', '--pathspec-file-nul'];

/** Puts files as they are on disk into an index. */
async function stage(dir: string, files: readonly string[], env?: Record<string, string>): Promise<void> {
  const present = files.filter((p) => fs.existsSync(path.join(dir, p)));
  const gone = files.filter((p) => !present.includes(p));
  if (present.length > 0) await git(dir, ['add', '-A', ...FROM_INPUT], { env, input: listed(present) });
  // "git add" fails for a deleted file that is no longer in the index.
  if (gone.length > 0) await git(dir, ['update-index', '--remove', '-z', '--stdin'], { env, input: listed(gone) });
}

const emptyTree = (dir: string) => text(dir, ['mktree'], { input: '' });
const commitTree = (dir: string, tree: string, parents: readonly string[], message: string) =>
  text(dir, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message]);
const moveBranch = ({ dir, branch }: Run, next: string, head: string) =>
  git(dir, ['update-ref', '-m', 'korsa: sync', `refs/heads/${branch}`, next, head || '0'.repeat(next.length)]);

// --- Folders that change their owner ---

/** For korsa.yaml and each folder that another provider owns: the last commit that this device and the remote shared when Git last owned it, or '' when it never did. */
type Bases = Record<string, string>;

const rootOf = (relPath: string): string => relPath.split('/')[0];
const pick = (bases: Bases, wanted: (root: string) => boolean): Bases => Object.fromEntries(Object.entries(bases).filter(([root]) => wanted(root)));

/** Lies in the repository, because a copy of the vault has files and commits of its own. */
const basesFile = async (dir: string) => path.join(await gitDirOf(dir), 'korsa-folders.json');

async function loadBases(dir: string): Promise<Bases | null> {
  const file = await basesFile(dir);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Bases;
  } catch {
    return null;
  }
}

const saveBases = async (dir: string, bases: Bases) => atomicWriteFileSync(await basesFile(dir), `${JSON.stringify(bases, null, 2)}\n`);

/**
 * Merges the files here into folders that Git owns again. Commits of other devices moved HEAD on while another
 * provider wrote these files, so a plain commit would put older files over newer ones. The merge starts from
 * the last version both had, and without one every difference becomes a union or a conflict.
 */
async function takeOver(run: Run, head: string, bases: Bases, files: readonly string[], message: readonly string[]): Promise<MergeOutcome & { sent: string[] }> {
  const { dir } = run;
  const before = new Map<string, Side | null>();
  for (const [root, commit] of Object.entries(bases)) {
    const from = (commit && (await revision(dir, `${commit}^{tree}`))) || (await emptyTree(dir));
    const raw = fields((await git(dir, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--full-index', from, head, '--', root])).stdout);
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [mode, , oid] = raw[i].slice(1).split(' ');
      before.set(raw[i + 1], /^0+$/.test(oid) ? null : { mode, oid });
    }
  }
  const headTree = await revision(dir, `${head}^{tree}`);
  const local = await changeTree(dir, headTree, (env) => stage(dir, files, env));
  // Commits that no branch keeps give the merge its starting point.
  const base = await commitTree(dir, await editTree(dir, headTree, before), [], 'base');
  const { tree, merged, conflicts } = await decide(run, await commitTree(dir, local, [base], 'here'), await commitTree(dir, headTree, [base], 'git'));
  if (conflicts.length > 0) return { head, sent: [], received: [], merged: [], conflicts };
  await stage(dir, files);
  const received = (await checkOut(run, local, tree)).filter((p) => !merged.includes(p));
  if (tree === headTree) return { head, sent: [], received, merged, conflicts };
  const next = await text(dir, ['commit-tree', tree, '-p', head, ...message.flatMap((m) => ['-m', m])]);
  await moveBranch(run, next, head);
  const sent = fields((await git(dir, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', head, next])).stdout).filter((p) => !merged.includes(p));
  return { head: next, sent, received, merged, conflicts };
}

/** Whether every file that Git has for this vault is missing here. That is a lost folder and never a wish to delete the vault. A single file can be deleted on purpose. */
async function lostEveryFile({ dir, plan }: Run, head: string): Promise<boolean> {
  const tracked = fields((await git(dir, ['ls-tree', '-r', '-z', '--name-only', head])).stdout).filter((p) => p !== 'korsa.yaml' && isOwn(plan, p));
  return tracked.length > 1 && !tracked.some((p) => fs.existsSync(path.join(dir, p)));
}

/** A repository without a shared history may join only when nothing says that it holds another vault. */
async function assertSameVault({ dir, vaultId }: Run, theirs: string): Promise<void> {
  const settings = await maybe(dir, ['show', `${theirs}:korsa.yaml`]);
  const signed = await maybe(dir, ['log', '-1', `--grep=^${VAULT_TRAILER}: `, `--format=%(trailers:key=${VAULT_TRAILER},valueonly)`, theirs]);
  const other = [settings && parseVaultConfig(settings).vault.id, signed].find((id) => id && id !== vaultId);
  if (other) throw new SyncError('unrelated', `The repository holds another vault (${other}). Use an empty repository for this one, or copy korsa.yaml of the other vault into an empty folder and run "korsa setup --vault <folder>" to open that one here`);
}

interface MergeOutcome {
  head: string;
  received: string[];
  merged: string[];
  conflicts: ConflictRecord[];
}

/** Merges two commits. Memory files merge by themselves, and every other double change is recorded as a conflict. */
async function decide(run: Run, ours: string, theirs: string): Promise<{ tree: string; merged: string[]; conflicts: ConflictRecord[] }> {
  const { dir, homeDir, vaultId, plan } = run;
  const { tree, undecided } = await mergeTrees(dir, ours, theirs);
  const known = new Map(loadConflicts(vaultId, homeDir).filter((c) => c.provider === 'git').map((c) => [c.relPath, c]));
  const rejected = loadSyncStatus(vaultId, homeDir).git?.rejected ?? {};
  const decisions = new Map<string, Side | null>();
  const conflicts: ConflictRecord[] = [];
  const merged: string[] = [];
  const blobs = await readBlobs(dir, [...undecided.values()].flatMap((s) => [s.ours?.oid, s.theirs?.oid].filter((oid) => oid !== undefined)));
  for (const [relPath, sides] of undecided) {
    if (!isPlaneARelPath(relPath)) throw new SyncError('foreign-conflict', `"${relPath}" is not a vault file and changed on both sides. Merge the repository yourself, then sync again`);
    const remoteId = sides.theirs?.oid ?? DELETED;
    const own = isOwn(plan, relPath);
    // Folders of another provider are only carried along, so their version in Git is the newest one there.
    if (!own) {
      decisions.set(relPath, sides.theirs ?? null);
      continue;
    }
    if (rejected[relPath] === remoteId) {
      decisions.set(relPath, sides.ours ?? null);
      continue;
    }
    const local = sides.ours ? blobs.get(sides.ours.oid)! : null;
    const remote = sides.theirs ? blobs.get(sides.theirs.oid)! : null;
    const union = local && remote ? mergeMemoryFile(relPath, local, remote) : null;
    if (union !== null && sides.ours) {
      decisions.set(relPath, { mode: sides.ours.mode, oid: await text(dir, ['hash-object', '-w', '--stdin'], { input: union }) });
      merged.push(relPath);
      continue;
    }
    if (remote) assertNoSecretsInBytes(remote, `remote:${relPath}`);
    conflicts.push(recordConflict({
      existing: known.get(relPath), provider: 'git', vaultId, relPath, reason: 'Both local and remote modified since last sync',
      localSha256: local ? sha256(local) : '', remoteId, remote, homeDir,
    }));
  }
  return { tree: conflicts.length > 0 ? tree : await editTree(dir, tree, decisions), merged, conflicts };
}

async function mergeRemote(run: Run, head: string, theirs: string): Promise<MergeOutcome> {
  const { dir } = run;
  const none = { received: [], merged: [], conflicts: [] };
  const isAncestor = async (a: string, b: string) => (await git(dir, ['merge-base', '--is-ancestor', a, b], { allow: [1] })).code === 0;
  if (!head) {
    await assertSameVault(run, theirs);
    const received = await checkOut(run, await emptyTree(dir), await revision(dir, `${theirs}^{tree}`));
    await moveBranch(run, theirs, head);
    return { ...none, head: theirs, received };
  }
  if (head === theirs || (await isAncestor(theirs, head))) return { head, ...none };
  if (!(await maybe(dir, ['merge-base', head, theirs]))) await assertSameVault(run, theirs);

  const { tree, merged, conflicts } = await decide(run, head, theirs);
  if (conflicts.length > 0) return { ...none, head, conflicts };
  const received = await checkOut(run, head, tree);
  const next = (await isAncestor(head, theirs)) ? theirs : await commitTree(dir, tree, [head, theirs], 'chore(korsa): merge vault changes');
  await moveBranch(run, next, head);
  return { head: next, received: received.filter((p) => !merged.includes(p)), merged, conflicts: [] };
}

/** Brings the working tree and the index from one commit to a tree. Checks everything before the first write. */
async function checkOut({ dir, homeDir, plan }: Run, from: string, tree: string): Promise<string[]> {
  const raw = fields((await git(dir, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--full-index', from, tree])).stdout);
  const changes: Array<{ relPath: string; abs: string; mode: string; oldOid?: string; newOid?: string }> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, oldOid, newOid] = raw[i].slice(1).split(' ');
    const relPath = raw[i + 1];
    // A vault folder of another provider moves on in Git, and its files here stay as they are.
    if (isPlaneARelPath(relPath) && !isOwn(plan, relPath)) continue;
    if (mode === SYMLINK_MODE || mode === SUBMODULE_MODE) throw new SyncError('failed', `The remote holds "${relPath}" as a link, which korsa never follows`);
    validatePortableRelPath(relPath);
    const abs = resolveInside(dir, relPath, 'Vault sync file');
    assertNoSymlinkEscape(dir, abs, 'Vault sync file');
    const oid = (value: string) => (/^0+$/.test(value) ? undefined : value);
    changes.push({ relPath, abs, mode, oldOid: oid(oldOid), newOid: oid(newOid) });
  }
  const blobs = await readBlobs(dir, changes.flatMap((c) => [c.oldOid, c.newOid].filter((oid) => oid !== undefined)));
  const blob = (oid: string | undefined) => (oid === undefined ? null : blobs.get(oid)!);

  // Where case does not matter, the new name of a file opens the file that still has the old one.
  const removed = new Map(changes.filter((c) => !c.newOid).map((c) => [c.relPath.toLowerCase(), c]));
  const oldNameOf = (c: { relPath: string; abs: string; oldOid?: string }) => {
    const old = c.oldOid ? undefined : removed.get(c.relPath.toLowerCase());
    return old && isSameFile(old.abs, c.abs) ? old : undefined;
  };

  const writes: Array<{ relPath: string; abs: string; content: Buffer | null; current: Buffer | null }> = [];
  for (const change of changes) {
    const { relPath, abs, newOid } = change;
    const old = oldNameOf(change);
    const current = fs.existsSync(abs) ? fs.readFileSync(abs) : null;
    const content = blob(newOid);
    if (content && isPlaneARelPath(relPath)) assertNoSecretsInBytes(content, `remote:${relPath}`);
    if (!old && sameText(relPath, current, content)) continue;
    if (!sameText(relPath, current, blob(old?.oldOid ?? change.oldOid))) {
      throw new SyncError('changed', `"${relPath}" changed on this device during the sync, or is not committed. Sync again, or commit it first`);
    }
    writes.push({ relPath, abs, content, current });
  }
  const tracked = fields((await git(dir, ['ls-tree', '-r', '-z', '--name-only', tree])).stdout);
  detectCaseCollisions(tracked.filter((p) => isOwn(plan, p)));

  // Fails when the user staged something the merge also changes, and leaves other staged files alone.
  await git(dir, ['read-tree', '-m', from, tree]);
  const changedSince = withVaultLock(dir, () => {
    // Other processes could write while Git ran. A new fact joins the merged topic and is sent by the next sync.
    for (const w of writes) {
      const now = fs.existsSync(w.abs) ? fs.readFileSync(w.abs) : null;
      if (now === null || w.current === null ? now === w.current : now.equals(w.current)) continue;
      const union = now && w.content ? mergeMemoryFile(w.relPath, now, w.content) : null;
      if (union === null) return w.relPath;
      w.current = now;
      w.content = Buffer.from(union, 'utf8');
    }
    keepVersions({ vaultDir: dir, homeDir }, writes.flatMap((w) => (w.current && isPlaneARelPath(w.relPath) ? [{ relPath: w.relPath, content: w.current }] : [])));
    for (const { abs, content } of writes) if (!content) removeWithEmptyFolders(dir, abs);
    for (const { abs, content } of writes) if (content) atomicWriteFileSync(abs, content);
    // Without its mode a script would count as changed here, and the devices would send it back and forth.
    if (process.platform !== 'win32') for (const { abs, mode, newOid } of changes) if (newOid) setExecutable(abs, mode === EXECUTABLE_MODE);
    return null;
  });
  if (changedSince !== null) {
    await git(dir, ['read-tree', '-m', tree, from]);
    throw new SyncError('changed', `"${changedSince}" changed on this device during the sync. Sync again`);
  }
  await git(dir, ['update-index', '-q', '--refresh'], { allow: [1] });
  return writes.map((w) => w.relPath);
}

function setExecutable(abs: string, on: boolean): void {
  const { mode } = fs.statSync(abs);
  // Whoever may read the file may then run it, as after a checkout by Git.
  fs.chmodSync(abs, on ? mode | ((mode & 0o444) >> 2) : mode & ~0o111);
}

function isSameFile(a: string, b: string): boolean {
  const [x, y] = [a, b].map((file) => fs.statSync(file, { bigint: true, throwIfNoEntry: false }));
  return x !== undefined && y !== undefined && x.ino === y.ino && x.dev === y.dev;
}

/** Git may check out text with CRLF, which is not a change. */
function sameText(relPath: string, a: Buffer | null, b: Buffer | null): boolean {
  if (!a || !b) return a === b;
  return a.equals(b) || (isTextFile(relPath, a) && normalizeLf(a.toString('utf8')) === normalizeLf(b.toString('utf8')));
}

function removeWithEmptyFolders(root: string, abs: string): void {
  removeVaultFile(root, abs);
  for (let dir = path.dirname(abs); dir !== root; dir = path.dirname(dir)) {
    if (!fs.existsSync(dir)) continue;
    if (fs.readdirSync(dir).length > 0) return;
    fs.rmdirSync(dir);
  }
}

/** A push publishes every commit that is not on the remote yet, also those the user made. Of a merge it reads only what the merge itself changed. */
async function assertNoSecretsInCommits(dir: string, range: string[]): Promise<void> {
  const log = await text(dir, ['log', '-p', '--diff-merges=remerge', '--text', '--no-textconv', '--no-color', '--no-ext-diff', '--format=commit %h', ...range]);
  for (const part of log.split(/^(?=commit [a-f0-9]+$)/m)) {
    const added = part.split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n').replaceAll('\0', '');
    const hits = findSecrets(added);
    if (hits.length > 0) {
      throw new SyncError('secret', `The unpublished ${part.slice(0, part.indexOf('\n'))} holds a secret (${hits.join(', ')}). Remove it from that commit before you sync`);
    }
  }
}

export async function syncWithGit(options: GitSyncOptions): Promise<GitSyncReport> {
  const dir = path.resolve(options.vaultDir);
  const config = loadVaultConfig(dir);
  const plan = options.plan ?? planSync(config.storage);
  if (!plan.active.includes('git')) throw new SyncError('off', 'Git sync is off. Turn it on with "korsa config set storage.providers.git.enabled true".');
  const message = commitMessage(config, options.message);
  const signed = [message, `${VAULT_TRAILER}: ${config.vault.id}`];
  const { remote, branch } = config.storage.providers.git;
  const run: Run = { dir, homeDir: options.homeDir, vaultId: config.vault.id, plan, remote, branch };
  const tracking = `refs/remotes/${remote}/${branch}`;

  const unlock = acquireSyncLock(run.vaultId, options.homeDir);
  try {
    let remoteHead = await checkGit(dir, config);
    const all = await changedFiles(run);
    let head = await revision(dir, 'HEAD');

    // Before anything moves HEAD, note what this device has of the folders that another provider owns.
    const known = await loadBases(dir);
    const bases: Bases = { ...known };
    const owned = ownRoots(plan);
    // Not HEAD: a commit that never reached the remote is an edit of this device, which a merge has to see.
    const shared = known && head ? await maybe(dir, ['merge-base', 'HEAD', tracking]) : '';
    for (const root of [...VAULT_TIERS, 'korsa.yaml']) if (!owned.includes(root)) bases[root] ??= shared;
    // Saved below, so that a restore that stops halfway goes on instead of sending the rest as deleted.
    if (head && (await lostEveryFile(run, head))) for (const folder of plan.folders.git) bases[folder] = '';
    const taken = head ? pick(bases, (root) => owned.includes(root)) : {};
    const isTaken = (p: string) => taken[rootOf(p)] !== undefined;
    if (options.dryRun) return { sent: all.filter((p) => !isTaken(p) || fs.existsSync(path.join(dir, p))), received: [], merged: [], conflicts: [], message };
    await saveBases(dir, bases);

    const changed = all.filter((p) => !isTaken(p));
    let sent: string[] = [];
    if (changed.length > 0) {
      await stage(dir, changed);
      // Line ends that Git converts, or a new file that was staged and then deleted, leave nothing to commit.
      const staged = new Set(fields((await git(dir, ['diff', '--cached', '--name-only', '--no-renames', '-z'])).stdout));
      sent = changed.filter((p) => staged.has(p));
      // --only leaves whatever the user staged outside these files out of the commit, and staged.
      if (sent.length > 0) await git(dir, ['commit', '-q', '--only', ...signed.flatMap((m) => ['-m', m]), ...FROM_INPUT], { input: listed(sent) });
      head = await revision(dir, 'HEAD');
    }
    const report: GitSyncReport = { sent, received: [], merged: [], conflicts: [], message };
    if (all.some(isTaken)) {
      const outcome = await takeOver(run, head, taken, all.filter(isTaken), signed);
      report.conflicts = outcome.conflicts;
      saveConflicts(run.vaultId, 'git', outcome.conflicts, options.homeDir);
      if (outcome.conflicts.length > 0) return report;
      head = outcome.head;
      report.sent.push(...outcome.sent);
      report.received.push(...outcome.received);
      report.merged.push(...outcome.merged);
    }
    await saveBases(dir, pick(bases, (root) => !owned.includes(root)));

    for (let attempt = 1; ; attempt++) {
      if (remoteHead) {
        await git(dir, [...(await sshOptions(dir)), 'fetch', '-q', '--no-tags', remote, `+refs/heads/${branch}:${tracking}`], { network: true });
        const theirs = await revision(dir, tracking);
        const outcome = await mergeRemote(run, head, theirs);
        report.conflicts = outcome.conflicts;
        saveConflicts(run.vaultId, 'git', outcome.conflicts, options.homeDir);
        if (outcome.conflicts.length > 0) return report;
        head = outcome.head;
        report.received.push(...outcome.received);
        report.merged.push(...outcome.merged);
        remoteHead = theirs;
      }
      if (!head || head === remoteHead) break;
      await assertNoSecretsInCommits(dir, remoteHead ? [`${remoteHead}..${head}`] : [head]);
      try {
        await git(dir, [...(await sshOptions(dir)), 'push', '-q', remote, `${head}:refs/heads/${branch}`], { network: true });
        await git(dir, ['update-ref', tracking, head]);
        break;
      } catch (err) {
        // Another device pushed in between: fetch and merge its commit, then try again.
        const raced = err instanceof SyncError && /\[rejected\]|fetch first|non-fast-forward|cannot lock ref/i.test(err.message);
        if (!raced || attempt === PUSH_ATTEMPTS) throw err;
        remoteHead = await checkGit(dir, config);
      }
    }
    // A sync of the settings alone has not merged the files these choices are about.
    if (!options.plan) updateSyncStatus(run.vaultId, 'git', { rejected: {} }, options.homeDir);
    for (const project of new Set([...report.received, ...report.merged].flatMap((p) => /^projects\/([^/]+)\//.exec(p)?.[1] ?? []))) {
      // The last file of a project may just have been removed.
      if (fs.existsSync(path.join(dir, 'projects', project))) refreshProjectCatalog(dir, project);
    }
    return report;
  } finally {
    unlock();
  }
}
