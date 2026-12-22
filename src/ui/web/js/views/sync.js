import { get, mutate } from '../api.js';
import { renderDiff } from '../diff.js';
import { confirmAction, h, pageHead, status } from '../dom.js';
import { bytes, dateTime, link, listOf, modeName } from '../format.js';
import { errorText, rich, t } from '../i18n.js';

const iconName = 'cloud';
export { iconName as icon };

export const load = () => get('/api/conflicts');

function places({ plan, lastSyncedAt }) {
  const row = (name, on, label, text) => h('li', {}, h('b', {}, name), status(on ? 'ok' : 'info', label), h('p', { class: 'muted' }, text));
  const provider = (id, note) => {
    const on = plan.active.includes(id);
    const folders = on && t('sync.folders', { folders: listOf(plan.folders[id].map((f) => `${f}/`)) });
    return row(modeName(id), on, t(on ? 'sync.on' : 'sync.off'), [folders, on && note].filter(Boolean).join(' '));
  };
  return h('section', { class: 'card' }, h('h2', {}, t('sync.places')),
    h('ul', { class: 'providers' },
      row(t('sync.local'), true, t('sync.alwaysOn'), t('sync.localText')),
      provider('gdrive', lastSyncedAt ? t('sync.lastSync', { time: dateTime(lastSyncedAt) }) : t('sync.neverSynced')),
      provider('git')),
    h('p', { class: 'muted' }, rich('sync.howTo')));
}

function comparison({ relPath, local, remote }, device) {
  if (local.state === 'text' && remote.state === 'text') {
    return [
      h('div', { class: 'legend' },
        h('span', {}, h('span', { class: 'swatch diff-del' }, '-'), t('sync.onlyHere', { device })),
        h('span', {}, h('span', { class: 'swatch diff-add' }, '+'), t('sync.onlyRemote'))),
      renderDiff(local.text, remote.text, t('sync.differences', { path: relPath }), t('sync.tooDifferent')),
    ];
  }
  const describe = (side) => t(`sync.state.${side.state}`, { size: bytes(side.bytes) });
  return [h('dl', { class: 'facts legend' },
    h('dt', {}, t('sync.thisDevice', { device })), h('dd', {}, describe(local)),
    h('dt', {}, t('sync.remote')), h('dd', {}, describe(remote)))];
}

function conflictCard(conflict, device, app) {
  const { relPath: path, local, remote } = conflict;
  const resolve = async (keep) => {
    const choice = keep === 'remote' ? 'Remote' : 'Local';
    const confirmed = await confirmAction({
      title: t(`sync.keep${choice}Title`), body: t(`sync.keep${choice}Text`, { path }),
      confirmLabel: t(`sync.keep${choice}`), cancelLabel: t('common.cancel'),
    });
    if (!confirmed) return;
    try {
      await mutate('POST', '/api/conflicts/resolve', { relPath: path, keep, localSha256: local.sha256 });
      app.notify('ok', rich(`sync.kept${choice}`, { path }));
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
    h('div', { class: 'actions' },
      local.state !== 'missing' && button('local', t('sync.keepLocal')),
      remote.state !== 'missing' && button('remote', t('sync.keepRemote'))),
    local.state === 'text' && h('p', { class: 'merge-hint' }, t('sync.both'), ' ', h('a', { href: link('files', path) }, t('sync.edit'))));
}

export function render(data, _route, app) {
  const { conflicts, plan, device } = data;
  return h('div', {},
    pageHead(t('nav.sync'), t('sync.text')),
    h('div', { class: 'sync-page' },
      places(data),
      conflicts.length > 0
        ? h('section', {}, h('h2', { class: 'section-title' }, t('sync.conflicts')), h('ul', { class: 'conflicts' }, conflicts.map((c) => conflictCard(c, device, app))))
        : plan.active.includes('gdrive') && h('section', { class: 'card' }, h('h2', {}, t('sync.noConflicts')), h('p', { class: 'muted' }, t('sync.noConflictsText')))));
}
