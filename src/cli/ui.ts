import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { AUTOSTART_PROBLEMS, autostartState, disableAutostart, enableAutostart } from '../core/autostart.js';
import { loadMachineConfig } from '../core/config.js';
import { findRunningUi, loginUrlOf, stopRunningUi } from '../ui/running.js';
import { DEFAULT_UI_PORT, startUiServer, type RunningUiServer } from '../ui/server.js';
import { boolFlag, numberFlag, stringFlag, type ParsedArgs } from './args.js';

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

function cmdAutostart(action: string, target: { homeDir: string; vaultDir: string; port: number }, args: ParsedArgs): number {
  const { homeDir } = target;
  if (action === 'on') {
    const pathArgs = ['workspace', 'home'].flatMap((flag) => {
      const value = stringFlag(args.flags, flag);
      return value === undefined ? [] : [`--${flag}`, path.resolve(value)];
    });
    const plainArgs = ['project', 'device-id'].flatMap((flag) => {
      const value = stringFlag(args.flags, flag);
      return value === undefined ? [] : [`--${flag}`, value];
    });
    enableAutostart({ ...target, extraArgs: [...pathArgs, ...plainArgs] });
    console.log(`From the next login on, korsa serves "${target.vaultDir}" at http://127.0.0.1:${target.port}.`);
    return 0;
  }
  if (action === 'off') {
    disableAutostart(homeDir);
    console.log('korsa no longer starts at login. A dashboard that is running keeps running; "korsa ui stop" ends it.');
    return 0;
  }
  if (action !== 'status') throw new Error(`Unknown "korsa ui autostart" action "${action}". Expected: on | off | status`);
  const { enabled, problems, entry } = autostartState(homeDir);
  if (boolFlag(args.flags, 'json')) console.log(JSON.stringify({ enabled, problems, entry }, null, 2));
  else {
    console.log(entry ? `Start at login: on, "${entry.vaultDir}" at http://127.0.0.1:${entry.port}` : 'Start at login: off');
    for (const problem of problems) console.log(`  ${AUTOSTART_PROBLEMS[problem]}`);
  }
  return problems.length > 0 ? 1 : 0;
}

/** Starts the same command again in the background, now with the installed version. */
function startAgain(): void {
  const args = process.argv.slice(1).filter((arg) => arg !== '--no-open');
  const child = spawn(process.execPath, [...args, '--no-open'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', (err) => console.error(`Error: the dashboard did not start again. ${err.message}`));
  child.unref();
  console.log('The dashboard restarted in the background. "korsa ui stop" ends it.');
}

/** Says how to open a dashboard that already runs on the port, or why this one cannot start. */
async function useRunning(homeDir: string, port: number, vaultDir: string, open: boolean): Promise<number> {
  const running = await findRunningUi(homeDir, port, vaultDir);
  if (running === 'unknown') throw new Error(`Another program uses port ${port}. Choose another one with --port <number>.`);
  if (running === 'other-vault') {
    throw new Error(`korsa already serves another vault on port ${port}. Run "korsa ui stop" first, or choose another port with --port <number>.`);
  }
  const url = loginUrlOf(homeDir, port);
  console.log(`Korsa UI is already running at http://127.0.0.1:${port}`);
  console.log(`Open this link to give your browser access. It works once, for 10 minutes:\n  ${url}`);
  if (open) openInBrowser(url);
  return 0;
}

export async function cmdUi(args: ParsedArgs): Promise<number> {
  const homeDir = path.resolve(stringFlag(args.flags, 'home') ?? os.homedir());
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(args.flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const workspaceDir = path.resolve(stringFlag(args.flags, 'workspace') ?? vaultDir);
  const project = stringFlag(args.flags, 'project');
  const port = numberFlag(args.flags, 'port') ?? DEFAULT_UI_PORT;
  const device = stringFlag(args.flags, 'device-id');
  const open = !boolFlag(args.flags, 'no-open');

  const [sub, action = 'status'] = args.positional;
  if (sub === 'autostart') return cmdAutostart(action, { homeDir, vaultDir, port }, args);
  if (sub === 'stop') {
    const stopped = await stopRunningUi(homeDir, port);
    console.log(stopped ? `Stopped the dashboard on port ${port}.` : `No dashboard of yours runs on port ${port}.`);
    return stopped ? 0 : 1;
  }
  if (sub !== undefined) throw new Error(`Unknown ui subcommand "${sub}". Expected: autostart | stop`);

  let stop: (restart: boolean) => void = () => {};
  const stopped = new Promise<boolean>((resolve) => {
    stop = resolve;
  });
  let running: RunningUiServer;
  try {
    running = await startUiServer({ vaultDir, workspaceDir, project, homeDir, port, device, onStop: stop });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    return await useRunning(homeDir, port, vaultDir, open);
  }
  console.log(`Korsa UI running at ${running.url} (bound strictly to 127.0.0.1)`);
  console.log(`Open this link to give your browser access. It works once, for 10 minutes:\n  ${running.loginUrl}`);
  console.log('Press Ctrl+C to stop.');
  if (open) openInBrowser(running.loginUrl);

  process.once('SIGINT', () => stop(false));
  process.once('SIGTERM', () => stop(false));
  const restart = await stopped;
  await running.close();
  if (restart) startAgain();
  return 0;
}
