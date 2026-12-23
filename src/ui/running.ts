import crypto from 'node:crypto';
import { createCode, loadKey, proveRunning } from './access.js';

const TIMEOUT_MS = 3000;

/** What listens on a port: this vault, another vault of this user, or a program korsa does not know. */
export type RunningUi = 'same-vault' | 'other-vault' | 'unknown';

const address = (port: number) => `http://127.0.0.1:${port}`;

export const loginUrlOf = (homeDir: string, port: number): string => `${address(port)}/login?code=${createCode(loadKey(homeDir), 'login', port)}`;

/** Asks for proof before anything is sent, because another user's program could listen on the port. */
export async function findRunningUi(homeDir: string, port: number, vaultDir: string): Promise<RunningUi> {
  const nonce = crypto.randomBytes(16).toString('hex');
  try {
    const res = await fetch(`${address(port)}/running?nonce=${nonce}`, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const answer = (await res.json()) as { korsa?: unknown; vault?: unknown };
    const expected = proveRunning(loadKey(homeDir), port, nonce, vaultDir);
    if (answer.korsa !== expected.korsa) return 'unknown';
    return answer.vault === expected.vault ? 'same-vault' : 'other-vault';
  } catch {
    return 'unknown';
  }
}

/** Stops the dashboard on this port. Returns false when none of this user runs there. */
export async function stopRunningUi(homeDir: string, port: number): Promise<boolean> {
  if ((await findRunningUi(homeDir, port, '')) === 'unknown') return false;
  const res = await fetch(`${address(port)}/stop?code=${createCode(loadKey(homeDir), 'stop', port)}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  return res.ok;
}
