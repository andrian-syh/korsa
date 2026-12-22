import os from 'node:os';
import path from 'node:path';
import { loadMachineConfig } from '../core/config.js';
import { defaultDeviceSlug } from '../core/paths.js';
import { startUiServer } from '../ui/server.js';
import { numberFlag, stringFlag, type ParsedArgs } from './args.js';

export async function cmdUi(args: ParsedArgs): Promise<number> {
  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const workspaceDir = path.resolve(stringFlag(args.flags, 'workspace') ?? vaultDir);
  const project = stringFlag(args.flags, 'project');
  const port = numberFlag(args.flags, 'port') ?? 4377;
  const device = defaultDeviceSlug(stringFlag(args.flags, 'device-id'), machine.deviceId);

  const running = await startUiServer({ vaultDir, workspaceDir, project, homeDir, port, device });
  console.log(`Korsa UI running at ${running.url} (bound strictly to 127.0.0.1)`);
  console.log('Press Ctrl+C to stop.');

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      running.close().finally(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}
