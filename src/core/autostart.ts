import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './fs-atomic.js';
import { resolvePlaneAPaths, resolvePlaneBPaths } from './paths.js';

/** What the operating system starts at login. Kept in Plane B to notice when a part of it has moved. */
export interface AutostartEntry {
  nodePath: string;
  cliPath: string;
  vaultDir: string;
  port: number;
  /** Further `korsa ui` options the user gave, such as `--project demo`. */
  extraArgs: string[];
}

export type AutostartProblem = 'node-missing' | 'korsa-missing' | 'vault-missing';
export interface AutostartState {
  enabled: boolean;
  problems: AutostartProblem[];
  entry?: AutostartEntry;
}

export type RunCommand = (cmd: readonly string[]) => { ok: boolean; out: string };

export interface AutostartPlan {
  id: string;
  /** The file the scheduler reads. Windows copies it, so there it is removed again. */
  file: { path: string; content: string | Buffer; keep: boolean };
  enable: string[][];
  disable: string[][];
  /** Undefined when the file alone registers the program. */
  query?: string[];
}

export const AUTOSTART_PROBLEMS: Record<AutostartProblem, string> = {
  'node-missing': 'Node.js is no longer where it was. Run "korsa ui autostart on" again.',
  'korsa-missing': 'korsa is no longer where it was. Run "korsa ui autostart on" again.',
  'vault-missing': 'The vault is no longer where it was. Run "korsa ui autostart on --vault <dir>".',
};

const runCommand: RunCommand = (cmd) => {
  const res = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return { ok: res.status === 0, out: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() || (res.error?.message ?? '') };
};

const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Builds the file and commands of one platform. Pure, so every platform is tested everywhere. */
export function planAutostart(entry: AutostartEntry, host: { platform: NodeJS.Platform; homeDir: string; user: string }): AutostartPlan {
  const { platform, homeDir, user } = host;
  // Task names are shared by all users of a computer, and a test home must not replace the real entry.
  const id = `korsa-ui-${crypto.createHash('sha256').update(path.resolve(homeDir)).digest('hex').slice(0, 8)}`;
  const command = [entry.nodePath, entry.cliPath, 'ui', '--vault', entry.vaultDir, '--port', String(entry.port), '--no-open', ...entry.extraArgs];

  if (platform === 'win32') {
    const file = path.join(resolvePlaneBPaths({ homeDir, platform }).stateDir, `${id}.xml`);
    // conhost --headless keeps a console window from staying open.
    const args = ['--headless', ...command].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
    const task = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts the korsa dashboard for ${xml(entry.vaultDir)}</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(user)}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author"><Exec><Command>conhost.exe</Command><Arguments>${xml(args)}</Arguments></Exec></Actions>
</Task>
`;
    return {
      id,
      // Task Scheduler expects UTF-16 with a byte order mark.
      file: { path: file, content: Buffer.from(`\ufeff${task}`, 'utf16le'), keep: false },
      enable: [['schtasks', '/Create', '/F', '/TN', id, '/XML', file]],
      disable: [['schtasks', '/Delete', '/F', '/TN', id]],
      query: ['schtasks', '/Query', '/TN', id],
    };
  }

  if (platform === 'darwin') {
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${id}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;
    // launchd loads every file in this folder at login, so no command is needed.
    return { id, file: { path: path.join(homeDir, 'Library', 'LaunchAgents', `${id}.plist`), content, keep: true }, enable: [], disable: [] };
  }

  const unit = `${id}.service`;
  // systemd expands % and $ in a command line.
  const quote = (a: string) => `"${a.replace(/(["\\])/g, '\\$1').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
  const content = `[Unit]
Description=korsa dashboard

[Service]
ExecStart=${command.map(quote).join(' ')}
# A restart after an update hands over to a new process, which must survive.
KillMode=process

[Install]
WantedBy=default.target
`;
  return {
    id,
    file: { path: path.join(homeDir, '.config', 'systemd', 'user', unit), content, keep: true },
    enable: [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', unit]],
    disable: [['systemctl', '--user', 'disable', unit]],
    query: ['systemctl', '--user', 'is-enabled', unit],
  };
}

function hostPlan(entry: AutostartEntry, homeDir: string): AutostartPlan {
  const { username } = os.userInfo();
  const user = process.platform === 'win32' ? `${process.env.USERDOMAIN ?? os.hostname()}\\${username}` : username;
  return planAutostart(entry, { platform: process.platform, homeDir, user });
}

const recordFile = (homeDir: string) => path.join(resolvePlaneBPaths({ homeDir }).stateDir, 'autostart.json');

function readEntry(homeDir: string): AutostartEntry | undefined {
  try {
    const entry = JSON.parse(fs.readFileSync(recordFile(homeDir), 'utf8')) as AutostartEntry;
    return [entry.nodePath, entry.cliPath, entry.vaultDir].every((p) => typeof p === 'string') && Array.isArray(entry.extraArgs) ? entry : undefined;
  } catch {
    return undefined;
  }
}

const installedCli = () => fileURLToPath(new URL('../cli.js', import.meta.url));

/** True when korsa runs from the cache of npx or pnpm dlx, which can be emptied at any time. */
export const isTemporaryInstall = (cliPath = installedCli()): boolean => /[\\/](?:_npx|dlx(?:-[^\\/]*)?)[\\/]/.test(cliPath);

export function autostartState(homeDir: string, run = runCommand): AutostartState {
  const entry = readEntry(homeDir);
  if (!entry) return { enabled: false, problems: [] };
  const { query, file } = hostPlan(entry, homeDir);
  if (query ? !run(query).ok : !fs.existsSync(file.path)) return { enabled: false, problems: [] };
  const problems: AutostartProblem[] = [];
  if (!fs.existsSync(entry.nodePath)) problems.push('node-missing');
  if (!fs.existsSync(entry.cliPath)) problems.push('korsa-missing');
  if (!fs.existsSync(resolvePlaneAPaths(entry.vaultDir).vaultConfigFile)) problems.push('vault-missing');
  return { enabled: true, problems, entry };
}

/** Starts the dashboard at every login from the next one on. A second call replaces the first. */
export function enableAutostart(
  target: { homeDir: string; vaultDir: string; port: number; extraArgs?: string[] },
  run = runCommand,
  cliPath = installedCli(),
): void {
  const { homeDir, port, extraArgs = [] } = target;
  const vaultDir = path.resolve(target.vaultDir);
  if (isTemporaryInstall(cliPath)) {
    throw new Error('korsa runs from a temporary npx folder, which can disappear. Install it with "npm install -g @andrian-syh/korsa@beta", then turn this on.');
  }
  if (!fs.existsSync(resolvePlaneAPaths(vaultDir).vaultConfigFile)) {
    throw new Error(`No korsa.yaml at "${vaultDir}". Pass --vault <dir> or run "korsa init" first.`);
  }
  const entry: AutostartEntry = { nodePath: fs.realpathSync(process.execPath), cliPath, vaultDir, port, extraArgs };
  const plan = hostPlan(entry, homeDir);
  atomicWriteFileSync(plan.file.path, plan.file.content);
  try {
    for (const cmd of plan.enable) {
      const { ok, out } = run(cmd);
      if (!ok) throw new Error(`Could not turn on the start at login: ${out}`);
    }
    atomicWriteFileSync(recordFile(homeDir), `${JSON.stringify(entry, null, 2)}\n`);
  } finally {
    if (!plan.file.keep) fs.rmSync(plan.file.path, { force: true });
  }
}

/** Removes the entry. A dashboard that is running keeps running. */
export function disableAutostart(homeDir: string, run = runCommand): void {
  const entry = readEntry(homeDir);
  if (!entry) return;
  const plan = hostPlan(entry, homeDir);
  const results = plan.disable.map((cmd) => run(cmd));
  const failed = results.find((r) => !r.ok);
  // Removing an entry that is already gone fails too, and is fine.
  if (failed && plan.query && run(plan.query).ok) throw new Error(`Could not turn off the start at login: ${failed.out}`);
  fs.rmSync(plan.file.path, { force: true });
  fs.rmSync(recordFile(homeDir), { force: true });
}
