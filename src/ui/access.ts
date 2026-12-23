import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../core/fs-atomic.js';
import { resolvePlaneBPaths } from '../core/paths.js';

const COOKIE = 'korsa_key';
const KEY_RE = /^[a-f0-9]{64}$/;
/** 400 days, the longest a browser keeps a cookie. Opening the dashboard starts it again. */
const MAX_AGE_SECONDS = 34_560_000;
const CODE_LIFETIME_MS = 10 * 60_000;

type Purpose = 'login' | 'stop';

function sameSecret(a: string, b: string): boolean {
  const digest = (text: string) => crypto.createHash('sha256').update(text).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/** The key of this device. It survives a restart, so a bookmark keeps working. */
export function loadKey(homeDir: string): string {
  const { uiKeyFile } = resolvePlaneBPaths({ homeDir });
  const stored = fs.existsSync(uiKeyFile) ? fs.readFileSync(uiKeyFile, 'utf8').trim() : '';
  if (KEY_RE.test(stored)) return stored;
  const key = crypto.randomBytes(32).toString('hex');
  atomicWriteFileSync(uiKeyFile, `${key}\n`, 0o600);
  return key;
}

const sign = (key: string, ...parts: string[]) => crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');

/**
 * A code that works once for one purpose on one port. Whoever can read the key can make one, so a
 * second `korsa ui` can let a browser into a dashboard that is already running.
 */
export function createCode(key: string, purpose: Purpose, port: number): string {
  const issued = `${Date.now()}.${crypto.randomBytes(16).toString('hex')}`;
  return `${issued}.${sign(key, purpose, String(port), issued)}`;
}

/** Proves that the holder of the key listens on this port, and whether it serves this vault. Reveals neither. */
export function proveRunning(key: string, port: number, nonce: string, vaultDir: string): { korsa: string; vault: string } {
  const resolved = path.resolve(vaultDir);
  const vault = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return { korsa: sign(key, 'running', String(port), nonce), vault: sign(key, 'vault', String(port), nonce, vault) };
}

/**
 * Decides which browser may use the dashboard. Loopback is open to every user of the computer, so the
 * address alone proves nothing. A link that works once trades its code for a cookie with the device key.
 */
export function createBrowserAccess(homeDir: string) {
  const key = loadKey(homeDir);
  const startedAt = Date.now();
  const used = new Set<string>();
  return {
    key,
    cookie: `${COOKIE}=${key}; Path=/; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`,
    claim(given: string | null, purpose: Purpose, port: number): boolean {
      const [time = '', nonce = '', mac = ''] = (given ?? '').split('.');
      if (!sameSecret(mac, sign(key, purpose, String(port), `${time}.${nonce}`)) || used.has(mac)) return false;
      // Codes from before the start may have been used in the run before this one.
      if (Number(time) < startedAt || Date.now() - Number(time) > CODE_LIFETIME_MS) return false;
      used.add(mac);
      return true;
    },
    isAllowed(cookieHeader: string | undefined): boolean {
      return (cookieHeader ?? '').split(';').some((part) => {
        const [name, value = ''] = part.trim().split('=');
        return name === COOKIE && sameSecret(value, key);
      });
    },
  };
}
