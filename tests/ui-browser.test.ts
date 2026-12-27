// Runs the dashboard in a real Chromium, for behavior that reading the source cannot prove.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { initVault } from '../src/cli/init.js';
import { addTopicEntry } from '../src/core/memory.js';
import { startUiServer } from '../src/ui/server.js';

const BROWSER = [
  ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].flatMap((dir) => (dir ? [path.join(dir, 'Google/Chrome/Application/chrome.exe'), path.join(dir, 'Microsoft/Edge/Application/msedge.exe')] : [])),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge',
].find((file) => fs.existsSync(file));

/** A page driven over the DevTools protocol. `run` evaluates an expression, and waits for a promise. */
async function openPage(profile: string) {
  const child = spawn(BROWSER!, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const endpoint = await new Promise<string>((resolve, reject) => {
    let log = '';
    child.stderr.on('data', (chunk) => {
      log += String(chunk);
      const url = /DevTools listening on (ws:\S+)/.exec(log)?.[1];
      if (url) resolve(url);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`The browser ended: ${log}`)));
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(String(data));
    if (error) waiting.get(id)?.reject(new Error(error.message));
    else waiting.get(id)?.resolve(result);
    waiting.delete(id);
  };
  let lastId = 0;
  let sessionId: string | undefined;
  const send = (method: string, params = {}): Promise<any> => new Promise((resolve, reject) => {
    waiting.set(++lastId, { resolve, reject });
    socket.send(JSON.stringify({ id: lastId, method, params, sessionId }));
  });
  const close = async () => {
    socket.send(JSON.stringify({ id: ++lastId, method: 'Browser.close' }));
    const late = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(late);
    socket.close();
  };
  const { targetInfos } = await send('Target.getTargets');
  const { targetId } = targetInfos.find((info: { type: string }) => info.type === 'page');
  ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));

  const run = async (expression: string): Promise<any> => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const until = async (expression: string) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
      // A page that is loading has no context to run in.
      if (await run(expression).catch(() => false)) return;
    }
    assert.fail(`Never true: ${expression}\n${await run('document.body.innerText')}`);
  };
  const press = async (key: string, { code = key, modifiers = 0, text = '' } = {}) => {
    const windowsVirtualKeyCode = { Escape: 27, '/': 191, k: 75 }[key];
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, modifiers, windowsVirtualKeyCode, ...(text ? { text } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode });
  };
  return { close, send, run, until, slash: () => press('/', { code: 'Slash', text: '/' }), escape: () => press('Escape'), ctrlK: () => press('k', { code: 'KeyK', modifiers: 2 }) };
}

test('The dashboard highlights matches, focuses the search, and asks in a dialog in a real browser', { skip: !BROWSER && 'no Chromium found', timeout: 90_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-br-'));
  const [vaultDir, homeDir] = [path.join(root, 'vault'), path.join(root, 'home')];
  fs.mkdirSync(homeDir);
  initVault({ vaultDir, project: 'app', homeDir });
  addTopicEntry({ vaultDir, project: 'app', topic: 'topic-one', actor: 'a', text: 'A topic names `one topic` in code.' });
  const ui = await startUiServer({ vaultDir, homeDir, device: 'box', port: 0 });
  const { close, send, run, until, slash, escape, ctrlK } = await openPage(path.join(root, 'profile'));
  // In this order: the server waits for its pages, and the browser holds its files.
  t.after(async () => {
    await close();
    await ui.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const { origin } = new URL(ui.loginUrl);
  const marked = `[...(CSS.highlights.get('korsa-match') ?? [])].map((r) => r.toString() + ' ' + (r.startContainer.isConnected && !!r.startContainer.parentElement.closest('.result-text')))`;
  const focused = 'document.activeElement.id';

  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: ui.loginUrl });
  await until(`document.querySelector('.hero h1')`);
  assert.equal(await run(`getComputedStyle(document.querySelector('.hero-motif')).display`), 'block');

  // Matches stand in the text of a fact, and not in its badge or path, which hold the word too.
  await run(`void (location.hash = '#/memory?q=topic')`);
  await until(`document.querySelector('.result-text')`);
  assert.deepEqual(await run(marked), ['topic true', 'topic true']);
  assert.equal(await run(`document.querySelectorAll('mark').length`), 0);

  await run(`document.activeElement.blur()`);
  await slash();
  assert.equal(await run(focused), 'query');
  assert.equal(await run(`getSelection().toString() || document.activeElement.value`), 'topic', 'the key itself is not typed');
  await slash();
  assert.match(await run(`document.activeElement.value`), /\//, 'in a field the key types');

  await run(`document.querySelector('#query').value = ''; document.querySelector('#query').dispatchEvent(new Event('input', { bubbles: true }))`);
  await until(`!CSS.highlights.has('korsa-match')`);
  await run(`void (location.hash = '#/memory?q=topic')`);
  await until(`CSS.highlights.has('korsa-match')`);
  await run(`void (location.hash = '#/files')`);
  await until(`document.querySelector('input[type="search"]') && !document.querySelector('#query')`);
  assert.equal(await run(`CSS.highlights.has('korsa-match')`), false);

  // The dialog: Escape says no, a click beside it keeps it open, and no shortcut reaches the page below.
  const ask = `window.answer = undefined; void import('/js/dom.js').then((m) => m.confirmAction({ title: 'T', body: 'B', confirmLabel: 'Yes', cancelLabel: 'No' })).then((a) => { window.answer = a; })`;
  const isOpen = `document.querySelector('#confirm').open`;
  await run(`window.stopped = []; addEventListener('keydown', (e) => window.stopped.push(e.key + ' ' + e.defaultPrevented)); void 0`);
  await run(ask);
  await until(isOpen);
  const before = await run(focused);
  await slash();
  await ctrlK();
  assert.equal(await run(focused), before);
  assert.deepEqual(await run('window.stopped'), ['/ false', 'k true'], 'the browser gets no Ctrl+K');
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: 2, y: 2, button: 'left', clickCount: 1 });
  assert.equal(await run(isOpen), true);
  await escape();
  await until('window.answer !== undefined');
  assert.equal(await run('window.answer'), false);
  await run(ask);
  await until(isOpen);
  await run(`document.querySelector('#confirm button[value="ok"]').click()`);
  await until('window.answer !== undefined');
  assert.deepEqual(await run(`[window.answer, document.querySelector('#confirm').returnValue]`), [true, '']);

  // Without the highlight API the matches get <mark>.
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete window.Highlight;' });
  await send('Page.enable');
  await send('Page.navigate', { url: `${origin}/?plain#/memory?q=topic` });
  await until(`document.querySelectorAll('.result-text mark').length === 2`);
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });

  await send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  await run(`void (location.hash = '#/overview')`);
  await until(`document.querySelector('.hero h1')`);
  assert.equal(await run(`getComputedStyle(document.querySelector('.hero-motif')).display`), 'none');
  await send('Emulation.setEmulatedMedia', { features: [] });
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 1, mobile: false });
  assert.equal(await run(`getComputedStyle(document.querySelector('.hero-motif')).display`), 'none');
  assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scrolling at 320px');
});
