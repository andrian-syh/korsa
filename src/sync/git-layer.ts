import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadVaultConfig } from '../core/config.js';
import { atomicWriteFileSync } from '../core/fs-atomic.js';
import { assertNoSecrets } from '../core/secrets.js';
import type { KorsaVaultConfig } from '../core/types.js';

const execFileAsync = promisify(execFile);

export type VaultTier = 'core' | 'projects' | 'shared' | 'skills';

export interface HybridOwnershipPlan {
  syncMode: KorsaVaultConfig['storage']['sync'];
  gitEnabled: boolean;
  gitTiers: VaultTier[];
  gdriveTiers: VaultTier[];
  warnings: string[];
}

/**
 * Computes deterministic tier ownership between Google Drive and optional Git.
 * In `hybrid` mode, explicitly prevents overlapping ownership unless the user configured no split.
 */
export function planHybridOwnership(config: KorsaVaultConfig): HybridOwnershipPlan {
  const mode = config.storage.sync;
  const gitEnabled = Boolean(config.storage.git?.enabled || mode === 'git' || mode === 'hybrid');
  const allIncluded: VaultTier[] = config.storage.include.length > 0
    ? config.storage.include
    : ['core', 'projects', 'shared', 'skills'];
  const warnings: string[] = [];

  if (mode === 'local') {
    return { syncMode: mode, gitEnabled: false, gitTiers: [], gdriveTiers: [], warnings };
  }
  if (mode === 'gdrive') {
    return { syncMode: mode, gitEnabled: false, gitTiers: [], gdriveTiers: [...allIncluded], warnings };
  }
  if (mode === 'git') {
    const gitTiers = config.storage.git?.manageTiers?.length ? config.storage.git.manageTiers : [...allIncluded];
    return { syncMode: mode, gitEnabled: true, gitTiers: [...gitTiers], gdriveTiers: [], warnings };
  }

  // Hybrid mode: default split puts team-reviewed shared/ + skills/ in Git and private core/ + projects/ in Drive.
  const gitTiers: VaultTier[] = config.storage.git?.manageTiers?.length
    ? [...config.storage.git.manageTiers]
    : ['shared', 'skills'];
  const gitSet = new Set(gitTiers);
  const gdriveTiers = allIncluded.filter((t) => !gitSet.has(t));
  if (gdriveTiers.length === 0) {
    warnings.push('Hybrid mode has all tiers assigned to Git; consider setting storage.sync to "git" instead.');
  }
  return { syncMode: mode, gitEnabled, gitTiers, gdriveTiers, warnings };
}

/**
 * Generates a portable POSIX pre-commit hook script that runs `korsa check`
 * to block literal secrets, budget overflows, and workspace drift before commit.
 */
export function generatePreCommitHook(): string {
  return [
    '#!/bin/sh',
    '# Managed by Korsa (optional Git guard — blocks secrets & budget drift)',
    'set -eu',
    'if command -v korsa >/dev/null 2>&1; then',
    '  korsa check --vault "$(git rev-parse --show-toplevel)"',
    'fi',
    '',
  ].join('\n');
}

const CONVENTIONAL_RE = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._/-]+\))?!?: .+/;
const EXEMPT_SUBJECT_RE = /^(Merge |Revert "|fixup! |squash! |amend! )/;
const AI_ATTRIBUTION_RE = /^(Co-Authored-By:.*(Claude|GPT|OpenAI|Gemini|Copilot|Codex|Antigravity|Anthropic)|Generated with )/i;
const MAX_SUBJECT_LEN = 50;
const MAX_BODY_LINE_LEN = 72;

/**
 * Pure cross-OS commit message validator (Conventional Commits 1.0.0: subject <= 50,
 * blank line 2, body <= 72 with URL/single-token exemption, zero AI attribution).
 */
export function validateCommitMessage(rawMessage: string): string[] {
  const lines = rawMessage.replace(/\r\n/g, '\n').split('\n').filter((l) => !l.startsWith('#'));
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length === 0) return ['Commit message cannot be empty'];

  const errors: string[] = [];
  const subject = lines[0];

  if (!EXEMPT_SUBJECT_RE.test(subject)) {
    if (!CONVENTIONAL_RE.test(subject)) {
      errors.push('Subject must follow Conventional Commits (e.g. "feat(sync): add drive retry")');
    }
    if (subject.length > MAX_SUBJECT_LEN) {
      errors.push(`Subject is ${subject.length} chars (limit: ${MAX_SUBJECT_LEN})`);
    }
  }

  if (lines.length > 1 && lines[1].trim() !== '') {
    errors.push('Line 2 must be blank between subject and body');
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (AI_ATTRIBUTION_RE.test(line.trim())) {
      errors.push(`Line ${i + 1}: automated AI attribution trailer is forbidden`);
    }
    if (i >= 2 && line.length > MAX_BODY_LINE_LEN) {
      const hasWhitespace = /\s/.test(line.trim());
      const isUrl = /^https?:\/\/\S+$/.test(line.trim());
      if (hasWhitespace && !isUrl) {
        errors.push(`Line ${i + 1} is ${line.length} chars (body wrap limit: ${MAX_BODY_LINE_LEN})`);
      }
    }
  }

  return errors;
}

/**
 * Generates a commit-msg validator script that delegates to `korsa git check-commit`
 * and falls back to a POSIX AI-attribution guard when `korsa` is not on PATH.
 */
export function generateCommitMsgHook(): string {
  return [
    '#!/bin/sh',
    '# Managed by Korsa (optional Git commit-msg hygiene guard)',
    'set -eu',
    'MSG_FILE="$1"',
    'if command -v korsa >/dev/null 2>&1; then',
    '  korsa git check-commit "$MSG_FILE"',
    '  exit $?',
    'fi',
    'if grep -Eiq "^(Co-Authored-By:.*(Claude|GPT|Gemini|Copilot|Codex|Antigravity)|Generated with )" "$MSG_FILE"; then',
    '  echo "Blocked commit message containing automated AI attribution trailer." >&2',
    '  exit 1',
    'fi',
    '',
  ].join('\n');
}

export function installGitHooks(vaultDir: string): { preCommit: string; commitMsg: string } {
  const gitDir = path.join(path.resolve(vaultDir), '.git');
  if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) {
    throw new Error(`No .git directory found at "${gitDir}". Git is strictly optional in Korsa — initialize a Git repo first if you want Git hooks.`);
  }
  const hooksDir = path.join(gitDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const preCommit = path.join(hooksDir, 'pre-commit');
  const commitMsg = path.join(hooksDir, 'commit-msg');
  for (const hook of [preCommit, commitMsg]) {
    if (fs.existsSync(hook) && !fs.readFileSync(hook, 'utf8').includes('# Managed by Korsa')) {
      throw new Error(`Refusing to overwrite existing Git hook "${hook}". Call "korsa check" from it, or remove it first.`);
    }
  }
  atomicWriteFileSync(preCommit, generatePreCommitHook());
  atomicWriteFileSync(commitMsg, generateCommitMsgHook());
  if (process.platform !== 'win32') {
    fs.chmodSync(preCommit, 0o755);
    fs.chmodSync(commitMsg, 0o755);
  }
  return { preCommit, commitMsg };
}

export function buildGitStagePaths(plan: HybridOwnershipPlan): string[] {
  const paths = new Set<string>(['korsa.yaml']);
  for (const tier of plan.gitTiers) paths.add(tier);
  return [...paths];
}

export async function runGit(vaultDir: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', [...args], {
    cwd: path.resolve(vaultDir),
    windowsHide: true,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

export async function getOptionalGitStatus(vaultDir: string): Promise<{
  hasGitDir: boolean;
  ownership: HybridOwnershipPlan;
  branch?: string;
  dirtyFiles?: string[];
}> {
  const resolved = path.resolve(vaultDir);
  const config = loadVaultConfig(resolved);
  const ownership = planHybridOwnership(config);
  const hasGitDir = fs.existsSync(path.join(resolved, '.git'));
  if (!hasGitDir) {
    return { hasGitDir: false, ownership };
  }
  const branchRes = await runGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ({ stdout: 'unknown', stderr: '' }));
  const statusRes = await runGit(resolved, ['status', '--porcelain']).catch(() => ({ stdout: '', stderr: '' }));
  const dirtyFiles = statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean) : [];
  return { hasGitDir: true, ownership, branch: branchRes.stdout, dirtyFiles };
}

export async function syncOptionalGit(options: {
  vaultDir: string;
  message?: string;
  dryRun?: boolean;
}): Promise<{ staged: string[]; committed: boolean; message: string }> {
  const resolved = path.resolve(options.vaultDir);
  const config = loadVaultConfig(resolved);
  const ownership = planHybridOwnership(config);
  if (!ownership.gitEnabled) {
    throw new Error('Optional Git layer is disabled in korsa.yaml (set storage.sync to "git" or "hybrid", or storage.git.enabled: true).');
  }
  if (!fs.existsSync(path.join(resolved, '.git'))) {
    throw new Error(`No .git directory at "${resolved}".`);
  }

  const stagePaths = buildGitStagePaths(ownership).filter((p) => fs.existsSync(path.join(resolved, p)));
  const rawDefault = `chore(korsa): sync vault ${config.vault.name}`;
  const defaultMsg = rawDefault.length <= 50 ? rawDefault : 'chore(korsa): sync vault';
  const message = options.message?.trim() || defaultMsg;
  assertNoSecrets(message, 'git commit message');
  const msgErrors = validateCommitMessage(message);
  if (msgErrors.length > 0) {
    throw new Error(`Invalid commit message: ${msgErrors.join('; ')}`);
  }
  if (options.dryRun) {
    return { staged: stagePaths, committed: false, message };
  }

  if (stagePaths.length > 0) {
    await runGit(resolved, ['add', '--', ...stagePaths]);
  }
  const diff = await runGit(resolved, ['diff', '--cached', '--name-only']);
  if (!diff.stdout) {
    return { staged: stagePaths, committed: false, message };
  }
  await runGit(resolved, ['commit', '-m', message]);
  return { staged: stagePaths, committed: true, message };
}
