import { get, mutate } from '../api.js';
import { renderDiff } from '../diff.js';
import { actionButton, confirmAction, h, icon, notice, pageHead, status } from '../dom.js';
import { form } from '../form.js';
import { bytes, dateTime, link, listOf, modeName } from '../format.js';
import { errorText, rich, t } from '../i18n.js';
import { field, selectField } from './settings.js';

const FOLDERS = ['core', 'projects', 'shared', 'skills'];
const INTERVALS = [0, 5, 15, 30, 60];
/** Makes a client whose sign-in does not end after 7 days. */
const GOOGLE_PERSONAL = 'https://console.cloud.google.com/auth/overview/personal';
const GOOGLE_DRIVE_API = 'https://console.cloud.google.com/apis/library/drive.googleapis.com';

const RECHECK_MS = 3000;

/** What the last attempt to switch a provider said. It stays until the next attempt. */
const switched = new Map();
const openLists = new Set();
let recheck = 0;

export async function load(_route, app) {
  const [sync, { settings }, files] = await Promise.all([get('/api/sync'), get('/api/settings'), get('/api/sync/files')]);
  clearTimeout(recheck);
  // A sync that a terminal started sends no event when it ends.
  if (sync.running) recheck = setTimeout(() => app.refresh(), RECHECK_MS);
  return { ...sync, settings, files };
}

const settingOf = (data, key) => data.settings.find((s) => s.key === key);
const row = (label, help, control, id) => h('div', { class: 'control-row' },
  h('span', { class: 'control-label', id }, label), help && h('p', { class: 'muted' }, help), h('div', { class: 'control' }, control));

/** Runs one change, tells the outcome, and draws the page again. */
async function change(app, run, done) {
  try {
    await run();
    if (done) app.notify('ok', done);
  } catch (err) {
    app.notify('error', errorText(err));
  }
  await app.redraw();
}

function switchRow(id, { enabled, folders, lastSyncedAt, lastError }, ready, app) {
  const name = modeName(id);
  const toggle = async (event) => {
    const box = event.target;
    box.disabled = true;
    try {
      await mutate('POST', '/api/sync/provider', { provider: id, enabled: box.checked });
      switched.delete(id);
    } catch (err) {
      switched.set(id, errorText(err));
    }
    await app.redraw();
  };
  const problem = switched.get(id) ?? (enabled && lastError?.message);
  const text = [
    enabled && folders.length > 0 && t('sync.folders', { folders: listOf(folders.map((f) => `${f}/`)) }),
    enabled && (lastSyncedAt ? t('sync.lastSync', { time: dateTime(lastSyncedAt) }) : t('sync.neverSynced')),
    !enabled && t('sync.testFirst'),
  ].filter(Boolean).join(' ');
  return h('div', { class: 'control-row' },
    h('span', { class: 'control-label' }, t('sync.use', { name })),
    h('p', { class: 'muted' }, text),
    h('div', { class: 'control' },
      h('div', { class: 'actions' },
        h('label', { class: 'option' }, h('input', { type: 'checkbox', id: `provider-${id}`, checked: enabled, 'aria-label': `${t('sync.on')}: ${t('sync.use', { name })}`, onchange: toggle }), t('sync.on')),
        status(enabled ? (lastError || !ready ? 'warn' : 'ok') : 'info', t(enabled ? (lastError || !ready ? 'sync.paused' : 'sync.working') : 'sync.off'), enabled ? undefined : 'off')),
      problem && notice('error', problem)));
}

function googleCard(data, app) {
  const google = data.providers.gdrive;
  const { state, url, error } = google.login;
  const signOut = () => change(app, () => mutate('POST', '/api/sync/google/logout', {}), t('sync.google.signedOut'));
  const optional = google.hasClient;
  const account = google.signedIn
    ? h('div', { class: 'actions' }, status('ok', t('sync.google.signedIn')), actionButton(t('sync.google.signOut'), t('common.busy'), signOut))
    : state === 'waiting'
      ? h('div', { class: 'actions' }, h('a', { class: 'btn btn-primary', href: url, target: '_blank', rel: 'noopener noreferrer' }, t('sync.google.continue')), h('p', { class: 'muted', role: 'status' }, t('sync.google.waiting')))
      : status('info', t('sync.google.notSignedIn'), 'off');
  return h('section', { class: 'card control-rows provider' }, h('h2', {}, modeName('gdrive')),
    switchRow('gdrive', google, google.signedIn, app),
    row(t('sync.google.account'), null, account),
    !google.signedIn && state !== 'waiting' && [
      state === 'failed' && notice('error', error),
      h('p', { class: 'muted' }, rich('sync.google.steps'), ' ', h('a', { href: GOOGLE_PERSONAL, target: '_blank', rel: 'noopener noreferrer' }, t('sync.google.console'))),
      h('p', { class: 'muted' }, t('sync.google.api'), ' ', h('a', { href: GOOGLE_DRIVE_API, target: '_blank', rel: 'noopener noreferrer' }, t('sync.google.apiLink'))),
      form({
        nested: true, id: 'google', label: t('sync.google.signIn'),
        fields: [
          { name: 'clientId', label: t('sync.google.clientId'), help: optional ? t('sync.google.keepClient') : t('sync.google.clientIdHelp'), optional },
          { name: 'clientSecret', label: t('sync.google.clientSecret'), help: t('sync.google.clientSecretHelp'), secret: true, optional },
        ],
        submit: async (values, done) => {
          await mutate('POST', '/api/sync/google', values);
          done();
          await app.redraw();
        },
      }),
    ],
    selectField(settingOf(data, 'storage.providers.gdrive.space'), app));
}

function gitCard(data, app) {
  const { git } = data.providers;
  return h('section', { class: 'card control-rows provider' }, h('h2', {}, modeName('git')),
    switchRow('git', git, git.url !== '', app),
    form({
      nested: true, id: `git-${git.url}`, label: t('sync.git.save'),
      fields: [{ name: 'url', label: t('sync.git.url'), help: t(git.hasRepo ? 'sync.git.urlHelp' : 'sync.git.urlHelpNew'), value: git.url }],
      submit: async ({ url }, done) => {
        await mutate('POST', '/api/sync/git', { url: url.trim() });
        done();
        await app.redraw();
        app.notify('ok', t('sync.git.saved'));
      },
    }),
    field(settingOf(data, 'storage.providers.git.branch'), app));
}

function comparison({ relPath, provider, local, remote }, device) {
  const other = modeName(provider);
  if (local.state === 'text' && remote.state === 'text') {
    return [
      h('div', { class: 'legend' },
        h('span', {}, h('span', { class: 'swatch diff-del' }, '-'), t('sync.onlyHere', { device })),
        h('span', {}, h('span', { class: 'swatch diff-add' }, '+'), t('sync.onlyRemote', { other }))),
      renderDiff(local.text, remote.text, t('sync.differences', { path: relPath }), t('sync.tooDifferent')),
    ];
  }
  const describe = (side) => t(`sync.state.${side.state}`, { size: bytes(side.bytes) });
  return [h('dl', { class: 'facts' },
    h('dt', {}, t('sync.thisDevice', { device })), h('dd', {}, describe(local)),
    h('dt', {}, other), h('dd', {}, describe(remote)))];
}

function conflictCard(conflict, device, app) {
  const { relPath: path, provider, local, remote } = conflict;
  const other = modeName(provider);
  const resolve = async (keep) => {
    const choice = keep === 'remote' ? 'Remote' : 'Local';
    const confirmed = await confirmAction({
      title: t(`sync.keep${choice}Title`, { other }), body: t(`sync.keep${choice}Text`, { path, other }),
      confirmLabel: t(`sync.keep${choice}`, { other }), cancelLabel: t('common.cancel'),
    });
    if (!confirmed) return;
    try {
      await mutate('POST', '/api/conflicts/resolve', { relPath: path, keep, localSha256: local.sha256 });
      app.notify('ok', t(`sync.kept${choice}`, { path, other }));
    } catch (err) {
      app.notify('error', errorText(err));
    }
    await app.refresh();
  };
  const button = (keep, label) => h('button', { type: 'button', class: 'btn', onclick: () => resolve(keep) }, label);
  return h('li', { class: 'card conflict' },
    h('h3', { class: 'mono' }, path),
    h('p', { class: 'muted' }, t('sync.found', { time: dateTime(conflict.detectedAt) })),
    comparison(conflict, device),
    h('div', { class: 'actions' }, button('local', t('sync.keepLocal')), button('remote', t('sync.keepRemote', { other }))),
    local.state === 'text' && h('p', { class: 'merge-hint' }, t('sync.both'), ' ', h('a', { href: link('files', path) }, t('sync.edit'))));
}

/** A list that stays open while the page draws itself again. Its id gives the focus back. */
const fileDetails = (id, label, items) => h('details', { class: 'disclosure', open: openLists.has(id), ontoggle: (event) => openLists[event.target.open ? 'add' : 'delete'](id) },
  h('summary', { id }, icon('chevron'), label), h('ul', { class: 'waiting-files' }, items.map((item) => h('li', {}, item))));
const fileLink = (path) => h('a', { href: link('files', path) }, path);

/** What the next sync will send, or that nothing is left to send. */
function filesCard({ running, files }, app) {
  const { left } = files;
  const lists = Object.values(files.waiting);
  const waiting = lists.flatMap((list) => list ?? []);
  const [tone, text, iconName] = running ? ['info', t('sync.running'), 'sync']
    : lists.includes(null) ? ['warn', t('sync.filesUnknown')]
      : waiting.length > 0 ? ['info', t('sync.waiting', { count: waiting.length })]
        : files.conflicts.length > 0 ? ['warn', t(left.length > 0 ? 'sync.othersSent' : 'sync.onlyConflicts')]
          : ['ok', t(left.length > 0 ? 'sync.othersSent' : 'sync.allSent')];
  app.announce(text);
  return h('section', { class: 'card control-rows' }, h('h2', {}, t('sync.files')),
    row(t('sync.state'), t('sync.stateHelp'), status(tone, text, iconName)),
    !running && waiting.length > 0 && fileDetails('sync-waiting', t('sync.showWaiting'), waiting.map(({ relPath, deleted }) => (deleted ? t('sync.deleted', { path: relPath }) : fileLink(relPath)))),
    left.length > 0 && fileDetails('sync-left', t('sync.left', { count: left.length }), left.map(({ relPath, reason }) => [fileLink(relPath), ` (${t(`sync.left.${reason}`)})`])));
}

async function syncNow(app) {
  try {
    const { runs } = await mutate('POST', '/api/sync/run', {});
    if (runs.every((r) => r.error?.code === 'busy')) {
      app.notify('info', t('sync.alreadyRunning'));
      return await app.redraw();
    }
    const parts = runs.map(({ provider, report, error }) => error
      ? t('sync.runFailed', { name: modeName(provider), reason: error.message })
      : t('sync.runDone', { name: modeName(provider), sent: report.sent.length, received: report.received.length, merged: report.merged.length, conflicts: report.conflicts.length }));
    app.notify(runs.some((r) => r.error) ? 'error' : runs.some((r) => r.report.conflicts.length) ? 'warn' : 'ok', parts.join(' '));
  } catch (err) {
    app.notify('error', errorText(err));
  }
  await app.redraw();
}

export function render(data, _route, app) {
  const { conflicts, plan, device, running } = data;
  const syncButton = actionButton(t(running ? 'sync.busy' : 'sync.now'), t('sync.busy'), () => syncNow(app), { class: 'btn btn-primary', id: 'sync-now', 'aria-disabled': running ? 'true' : null });
  if (plan.active.length === 0) app.announce('');
  const auto = settingOf(data, 'autoSyncMinutes');
  const minutes = [...new Set([...INTERVALS, auto.value])].sort((a, b) => a - b);
  return h('div', {},
    pageHead(t('nav.sync'), t('sync.text'), plan.active.length > 0 && syncButton),
    h('div', { class: 'sync-page settings' },
      conflicts.length > 0 && h('section', {}, h('h2', { class: 'section-title' }, t('sync.conflicts')), h('ul', { class: 'conflicts' }, conflicts.map((c) => conflictCard(c, device, app)))),
      plan.active.length > 0 && filesCard(data, app),
      h('section', { class: 'card control-rows' }, h('h2', {}, t('sync.local')), row(t('sync.localLabel'), t('sync.localText'), status('ok', t('sync.alwaysOn')))),
      googleCard(data, app),
      gitCard(data, app),
      plan.active.length > 1 && h('section', { class: 'card control-rows' }, h('h2', {}, t('sync.split')), h('p', { class: 'muted card-note' }, t('sync.splitText')),
        FOLDERS.map((folder) => selectField(settingOf(data, `storage.folders.${folder}`), app, modeName))),
      plan.active.length > 0 && h('section', { class: 'card control-rows' }, h('h2', {}, t('sync.schedule')),
        selectField({ ...auto, options: minutes }, app, (n) => (n === 0 ? t('sync.manual') : t('sync.every', { count: n }))))));
}
