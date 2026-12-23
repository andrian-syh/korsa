import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomicWriteFileSync } from '../core/fs-atomic.js';
import { resolvePlaneBPaths } from '../core/paths.js';

const COOKIE = 'korsa_key';
const KEY_RE = /^[a-f0-9]{64}$/;
/** 400 days, the longest a browser keeps a cookie. Opening the dashboard starts it again. */
const MAX_AGE_SECONDS = 34_560_000;

function sameSecret(a: string, b: string): boolean {
  const digest = (text: string) => crypto.createHash('sha256').update(text).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/** The key of this device. It survives a restart, so a bookmark keeps working. */
function loadKey(homeDir: string): string {
  const { uiKeyFile } = resolvePlaneBPaths({ homeDir });
  const stored = fs.existsSync(uiKeyFile) ? fs.readFileSync(uiKeyFile, 'utf8').trim() : '';
  if (KEY_RE.test(stored)) return stored;
  const key = crypto.randomBytes(32).toString('hex');
  atomicWriteFileSync(uiKeyFile, `${key}\n`, 0o600);
  return key;
}

/**
 * Decides which browser may use the dashboard. Loopback is open to every user of the computer, so the
 * address alone proves nothing. A link that works once trades its code for a cookie with the device key.
 */
export function createBrowserAccess(homeDir: string) {
  const key = loadKey(homeDir);
  let code: string | null = crypto.randomBytes(24).toString('hex');
  return {
    loginPath: `/login?code=${code}`,
    cookie: `${COOKIE}=${key}; Path=/; Max-Age=${MAX_AGE_SECONDS}; HttpOnly; SameSite=Strict`,
    claim(given: string | null): boolean {
      if (code === null || given === null || !sameSecret(given, code)) return false;
      code = null;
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
