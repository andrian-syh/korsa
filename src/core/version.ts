import fs from 'node:fs';

export const KORSA_VERSION = '1.0.0-beta.10';

/** Version on disk, which differs from the running one after an update. */
export function installedVersion(): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version;
  } catch {
    // An update may be replacing the file right now.
    return undefined;
  }
}
