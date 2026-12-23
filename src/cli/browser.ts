import { spawn } from 'node:child_process';

/**
 * Opens a link that must stay private. Only on Windows: elsewhere other users can read it from the
 * process list before the browser has used it, so there the user opens the printed link.
 */
export function openInBrowser(url: string): void {
  if (process.platform !== 'win32' || !process.stdout.isTTY) return;
  const child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log('The browser did not open. Use the link above.'));
  child.unref();
}
