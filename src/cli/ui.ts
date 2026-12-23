import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig } from '../core/config.js';
import { startUiServer } from '../ui/server.js';
import { numberFlag, stringFlag, type ParsedArgs } from './args.js';

/**
 * Opens the one-time link. Only on Windows: elsewhere other users can read it from the process list
 * before the browser has used it, so there the user opens the printed link.
 */
function openInBrowser(url: string): void {
  if (process.platform !== 'win32' || !process.stdout.isTTY) return;
  const child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' });
  child.on('error', () => console.log('The browser did not open. Use the link above.'));
  child.unref();
}

export async function cmdUi(args: ParsedArgs): Promise<number> {
  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const workspaceDir = path.resolve(stringFlag(args.flags, 'workspace') ?? vaultDir);
  const project = stringFlag(args.flags, 'project');
  const port = numberFlag(args.flags, 'port') ?? 4377;
  const device = stringFlag(args.flags, 'device-id');

  const running = await startUiServer({ vaultDir, workspaceDir, project, homeDir, port, device });
  console.log(`Korsa UI running at ${running.url} (bound strictly to 127.0.0.1)`);
  console.log(`Open this link to give your browser access. It works once:\n  ${running.loginUrl}`);
  console.log('Press Ctrl+C to stop.');
  openInBrowser(running.loginUrl);

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      running.close().finally(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}
