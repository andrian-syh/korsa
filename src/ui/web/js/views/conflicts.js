import { get, mutate } from '../api.js';
import { renderDiff } from '../diff.js';
import { confirmAction, empty, h, pageHead } from '../dom.js';
import { bytes, dateTime, link } from '../format.js';

export const title = 'Conflicts';
const iconName = 'git-compare-arrows';
export { iconName as icon };

export const load = () => get('/api/conflicts');

function comparison({ relPath, local, remote }, device) {
  if (local.state === 'text' && remote.state === 'text') {
    return [
      h('div', { class: 'legend' },
        h('span', {}, h('span', { class: 'swatch diff-del' }, '-'), `Only on this device (${device})`),
        h('span', {}, h('span', { class: 'swatch diff-add' }, '+'), 'Only in Google Drive')),
      renderDiff(local.text, remote.text, `Differences in ${relPath}`),
    ];
  }
  const describe = ({ state, bytes: size }) => ({ missing: 'no file', binary: `binary file, ${bytes(size)}`, text: `text file, ${bytes(size)}` })[state];
  return [h('dl', { class: 'facts legend' },
    h('dt', {}, `This device (${device})`), h('dd', {}, describe(local)),
    h('dt', {}, 'Google Drive'), h('dd', {}, describe(remote)))];
}

function conflictCard(conflict, device, app) {
  const { relPath, local, remote } = conflict;
  const resolve = async (keep) => {
    const question = keep === 'remote'
      ? { title: 'Replace the version on this device?', body: `${relPath} on this device will be overwritten with the Google Drive version. This cannot be undone.`, confirmLabel: 'Use the Drive version' }
      : { title: 'Replace the version in Google Drive?', body: `The next Drive sync uploads ${relPath} from this device over the Google Drive version.`, confirmLabel: 'Keep this device’s version' };
    if (!(await confirmAction(question))) return;
    try {
      await mutate('POST', '/api/conflicts/resolve', { relPath, keep, localSha256: local.sha256 });
      app.notify('ok', keep === 'remote'
        ? `\`${relPath}\` now has the Google Drive version.`
        : `Kept this device’s version of \`${relPath}\`. Run \`korsa cloud sync\` to upload it.`);
    } catch (err) {
      app.notify('error', `${err.message}.`.replace(/\.\.$/, '.'));
    }
    await app.refresh();
  };
  return h('li', { class: 'card conflict' },
    h('h2', { class: 'mono' }, relPath),
    h('p', { class: 'muted' }, `Found ${dateTime(conflict.detectedAt)}`),
    comparison(conflict, device),
    h('div', { class: 'actions' },
      local.state !== 'missing' && h('button', { type: 'button', class: 'btn', onclick: () => resolve('local') }, 'Keep this device’s version'),
      remote.state !== 'missing' && h('button', { type: 'button', class: 'btn', onclick: () => resolve('remote') }, 'Use the Drive version')),
    local.state === 'text' && h('p', { class: 'merge-hint' }, 'Need both? ', h('a', { href: link('files', relPath) }, 'Edit this device’s version'), ' first, then keep it.'));
}

export function render({ conflicts, syncMode, device, lastSyncedAt }, _route, app) {
  const usesDrive = syncMode === 'gdrive' || syncMode === 'hybrid';
  const last = lastSyncedAt ? `Last Drive sync: ${dateTime(lastSyncedAt)}.` : 'This device has not synced with Google Drive yet.';
  return h('div', {},
    pageHead('Conflicts', usesDrive ? `Files that changed in two places since the last sync. ${last}` : 'Files that changed in two places between syncs.'),
    conflicts.length > 0 ? h('ul', { class: 'conflicts' }, conflicts.map((c) => conflictCard(c, device, app)))
      : h('div', { class: 'card' }, usesDrive
        ? empty('No conflicts', 'When a file changes on this device and in Google Drive between syncs, you choose the version to keep here.')
        : empty('Google Drive sync is off', 'Conflicts only happen when a vault syncs with Google Drive. Turn it on with `korsa config set storage.providers.gdrive.enabled true`.')));
}
