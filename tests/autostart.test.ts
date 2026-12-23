import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runCli } from '../src/cli.js';
import { initVault } from '../src/cli/init.js';
import { autostartState, disableAutostart, enableAutostart, isTemporaryInstall, planAutostart, type RunCommand } from '../src/core/autostart.js';
import { KORSA_VERSION } from '../src/core/version.js';
import { createCode, loadKey } from '../src/ui/access.js';
import { findRunningUi, loginUrlOf, stopRunningUi } from '../src/ui/running.js';
import { startUiServer } from '../src/ui/server.js';
import { signIn } from './helpers/sign-in.js';

function setup(t: TestContext) {
  const dir = (name: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `korsa auto-${name}-`));
    t.after(() => fs.rmSync(d, { recursive: true, force: true }));
    return d;
  };
  const [vault, home] = [dir('v'), dir('h')];
  initVault({ vaultDir: vault, project: 'demo' });
  return { vault, home, dir };
}

/** Stands in for schtasks and systemctl. */
function fakeScheduler() {
  const calls: string[] = [];
  let registered = false;
  const run: RunCommand = (cmd) => {
    const line = cmd.join(' ');
    calls.push(line);
    if (/\/Create| enable /.test(line)) registered = true;
    const ok = !/\/Query|is-enabled|\/Delete/.test(line) || registered;
    if (/\/Delete| disable /.test(line)) registered = false;
    return { ok, out: ok ? '' : 'not found' };
  };
  return { run, calls, forget: () => { registered = false; } };
}

const entry = { nodePath: '/opt/my node/node', cliPath: '/opt/korsa/cli.js', vaultDir: '/home/a/R&D 100% $x', port: 4400, extraArgs: ['--project', 'demo'] };

test('The start at login is planned for each platform without administrator rights', () => {
  const plan = (platform: NodeJS.Platform, homeDir = '/home/a') => planAutostart(entry, { platform, homeDir, user: 'PC\\a&b' });

  const win = plan('win32');
  const task = (win.file.content as Buffer).toString('utf16le');
  assert.equal(task.charCodeAt(0), 0xfeff);
  assert.match(task, /<UserId>PC\\a&amp;b<\/UserId>/);
  assert.match(task, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(task, /--headless &quot;\/opt\/my node\/node&quot; \/opt\/korsa\/cli\.js ui --vault &quot;\/home\/a\/R&amp;D 100% \$x&quot; --port 4400 --no-open --project demo/);

  const mac = plan('darwin');
  assert.match(mac.file.path, /LaunchAgents/);
  assert.match(String(mac.file.content), /<string>\/home\/a\/R&amp;D 100% \$x<\/string>/);
  assert.deepEqual([mac.enable, mac.query], [[], undefined]);

  const linux = plan('linux');
  assert.match(String(linux.file.content), /^ExecStart="\/opt\/my node\/node" .*"\/home\/a\/R&D 100%% \$\$x" "--port" "4400" "--no-open"/m);

  // Two users, or a test home, never share an entry.
  assert.notEqual(win.id, plan('win32', '/home/b').id);
});

test('Start at login is off by default, turns on and off, and reports what has moved', (t) => {
  const { vault, home } = setup(t);
  const { run, calls, forget } = fakeScheduler();
  const target = { homeDir: home, vaultDir: vault, port: 4400 };

  assert.deepEqual(autostartState(home, run), { enabled: false, problems: [] });
  disableAutostart(home, run);
  assert.deepEqual(calls, [], 'nothing asks the scheduler before the first use');

  enableAutostart(target, run);
  const on = autostartState(home, run);
  assert.deepEqual([on.enabled, on.problems, on.entry?.vaultDir], [true, [], vault]);

  fs.renameSync(path.join(vault, 'korsa.yaml'), path.join(vault, 'moved.yaml'));
  assert.deepEqual(autostartState(home, run).problems, ['vault-missing']);
  assert.throws(() => enableAutostart(target, run), /No korsa\.yaml/);
  fs.renameSync(path.join(vault, 'moved.yaml'), path.join(vault, 'korsa.yaml'));

  enableAutostart(target, run, path.join(home, 'gone', 'cli.js'));
  assert.deepEqual(autostartState(home, run).problems, ['korsa-missing']);

  if (process.platform !== 'darwin') {
    forget();
    assert.equal(autostartState(home, run).enabled, false, 'an entry the user removed by hand is off');
  }
  disableAutostart(home, run);
  assert.equal(autostartState(home, run).enabled, false);
});

test('Start at login refuses a temporary npx install and reports a scheduler that fails', (t) => {
  const { vault, home } = setup(t);
  const target = { homeDir: home, vaultDir: vault, port: 4400 };
  for (const cli of ['C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\1f\\node_modules\\korsa\\dist\\cli.js', '/home/a/.cache/pnpm/dlx-12/node_modules/korsa/dist/cli.js']) {
    assert.ok(isTemporaryInstall(cli), cli);
    assert.throws(() => enableAutostart(target, () => assert.fail('must not run'), cli), /npm install -g @andrian-syh\/korsa@beta/);
  }
  assert.equal(isTemporaryInstall('/usr/lib/node_modules/korsa/dist/cli.js'), false);
  if (process.platform !== 'darwin') {
    assert.throws(() => enableAutostart(target, () => ({ ok: false, out: 'Access is denied.' })), /Access is denied/);
    assert.equal(autostartState(home, () => ({ ok: true, out: '' })).enabled, false);
  }
});

test('The dashboard turns the start at login on and off', async (t) => {
  const { vault, home } = setup(t);
  const { run } = fakeScheduler();
  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0, device: 'box', runCommand: run });
  t.after(() => ui.close());
  const browser = await signIn(ui);
  const post = (body: unknown) => browser(`${ui.url}/api/autostart`, { method: 'POST', headers: { 'X-Korsa-Token': ui.csrfToken }, body: JSON.stringify(body) });
  const shown = async () => ((await (await browser(`${ui.url}/api/settings`)).json()) as { autostart: unknown }).autostart;

  assert.deepEqual(await shown(), { enabled: false, problems: [], available: true });
  assert.equal((await post({ enabled: 'yes' })).status, 400);
  assert.equal((await post({ enabled: true })).status, 200);
  assert.deepEqual(await shown(), { enabled: true, problems: [], available: true });
  const saved = autostartState(home, run).entry!;
  assert.deepEqual([saved.port, saved.extraArgs], [ui.port, ['--home', home, '--device-id', 'box']]);
  assert.equal((await post({ enabled: false })).status, 200);
  assert.deepEqual(await shown(), { enabled: false, problems: [], available: true });
});

test('The dashboard offers a restart after an update, and shows the guide until it is closed', async (t) => {
  const { vault, home } = setup(t);
  let version = KORSA_VERSION;
  const ends: boolean[] = [];
  const open = async (onStop?: (restart: boolean) => void) => {
    const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0, onStop, installedVersion: () => version });
    t.after(() => ui.close());
    const browser = await signIn(ui);
    const send = (method: string, route: string, body: unknown) => browser(`${ui.url}${route}`, { method, headers: { 'X-Korsa-Token': ui.csrfToken }, body: JSON.stringify(body) });
    const overview = async () => (await (await browser(`${ui.url}/api/overview`)).json()) as { update: unknown; guide: boolean };
    return { send, overview };
  };

  const ui = await open((restart) => ends.push(restart));
  const first = await ui.overview();
  assert.deepEqual([first.update, first.guide], [null, true]);
  version = '9.0.0';
  assert.deepEqual((await ui.overview()).update, { from: KORSA_VERSION, to: '9.0.0' });
  assert.equal((await ui.send('POST', '/api/restart', {})).status, 200);
  assert.deepEqual(ends, [true]);

  assert.equal((await ui.send('PUT', '/api/settings', { key: 'ui.guide', value: false })).status, 200);
  assert.equal((await ui.overview()).guide, false);

  const fixed = await open();
  assert.equal((await fixed.overview()).update, null, 'no offer that cannot be kept');
  assert.equal((await fixed.send('POST', '/api/restart', {})).status, 409);
});

test('A second korsa ui finds the running dashboard, opens it, and can stop it', async (t) => {
  const { vault, home, dir } = setup(t);
  let stops = 0;
  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0, onStop: () => { stops++; } });
  t.after(() => ui.close());

  assert.equal(await findRunningUi(home, ui.port, vault), 'same-vault');
  assert.equal(await findRunningUi(home, ui.port, dir('v2')), 'other-vault');
  const stranger = dir('h2');
  assert.equal(await findRunningUi(stranger, ui.port, vault), 'unknown');
  assert.equal(await stopRunningUi(stranger, ui.port), false);

  const url = loginUrlOf(home, ui.port);
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(url)).status, 401, 'the new link works once too');
  const key = loadKey(home);
  const refused = [createCode(key, 'stop', ui.port), createCode(key, 'login', ui.port + 1), createCode(loadKey(stranger), 'login', ui.port)];
  for (const code of refused) assert.equal((await fetch(`${ui.url}/login?code=${code}`)).status, 401);

  const originalNow = Date.now;
  try {
    for (const shift of [-60_000, 11 * 60_000]) {
      const code = createCode(key, 'login', ui.port);
      const [time, ...rest] = code.split('.');
      assert.equal((await fetch(`${ui.url}/login?code=${[Number(time) + 1, ...rest].join('.')}`)).status, 401, 'an edited time breaks the code');
      if (shift < 0) Date.now = () => originalNow() + shift;
      const issued = createCode(key, 'login', ui.port);
      Date.now = shift > 0 ? () => originalNow() + shift : originalNow;
      assert.equal((await fetch(`${ui.url}/login?code=${issued}`)).status, 401, `issued ${shift}`);
      Date.now = originalNow;
    }
  } finally {
    Date.now = originalNow;
  }

  assert.equal((await fetch(`${ui.url}/stop?code=${createCode(key, 'login', ui.port)}`, { method: 'POST' })).status, 403);
  assert.equal(stops, 0);
  assert.equal(await stopRunningUi(home, ui.port), true);
  assert.equal(stops, 1);
});

test('korsa ui explains a port that is in use', async (t) => {
  const { vault, home, dir } = setup(t);
  const ui = await startUiServer({ vaultDir: vault, homeDir: home, port: 0 });
  t.after(() => ui.close());
  const other = http.createServer((_req, res) => res.end('{}'));
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  t.after(() => other.close());
  const otherPort = (other.address() as { port: number }).port;

  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const cli = (vaultDir: string, port: number, ...rest: string[]) => runCli(['ui', ...rest, '--vault', vaultDir, '--home', home, '--port', String(port), '--no-open']);

  assert.equal(await cli(vault, ui.port), 0);
  const link = /http\S+\/login\?code=\S+/.exec(lines.join('\n'))![0];
  assert.equal((await fetch(link)).status, 200);
  await assert.rejects(cli(dir('v2'), ui.port), /another vault/);
  await assert.rejects(cli(vault, otherPort), /Another program uses port/);
  assert.equal(await cli(vault, otherPort, 'stop'), 1);
  assert.equal(await cli(vault, ui.port, 'autostart'), 0);
  assert.match(lines.at(-1)!, /Start at login: off/);
  await assert.rejects(cli(vault, ui.port, 'autostart', 'maybe'), /Expected: on \| off \| status/);
});
