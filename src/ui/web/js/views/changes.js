import { get, mutate } from '../api.js';
import { actionButton, confirmAction, empty, h, icon, metaLine, notice, pageHead, richText } from '../dom.js';
import { renderDiff } from '../diff.js';
import { authorName, dateTime, groupBy, link } from '../format.js';
import { errorText, t } from '../i18n.js';

/** Comparisons the user opened, so that a redraw does not close them. */
const opened = new Set();

export const load = () => get('/api/changes');

/** The part of the vault a file belongs to, as the Files page names it. */
function groupOf(path) {
  const [tier, project] = path.split('/');
  return tier === 'korsa.yaml' ? t('files.group.settings') : tier === 'projects' ? t('files.group.project', { project }) : t(`files.group.${tier}`);
}

const meta = ({ at, by }) => metaLine(by ? authorName(by) : t('changes.outside'), at && dateTime(at));

function entryRow(entry) {
  return h('li', {},
    h('div', { class: 'row-head' }, h('span', { class: 'badge' }, t(`changes.entry.${entry.kind}`)), meta(entry)),
    h('p', {}, richText(entry.text)),
    entry.before.map((text) => h('p', { class: 'muted' }, h('del', {}, richText(text)))));
}

/** Loads the two versions only when someone opens them, because a sync can change hundreds of files. */
function comparison({ path }) {
  const body = h('div', {}, h('p', { class: 'muted', role: 'status' }, t('common.loading')));
  let isLoaded = false;
  const details = h('details', { class: 'disclosure', open: opened.has(path), ontoggle: async () => {
    if (details.open) opened.add(path);
    else opened.delete(path);
    if (!details.open || isLoaded) return;
    isLoaded = true;
    try {
      const { before, after } = await get('/api/changes/file', { path });
      body.replaceChildren(renderDiff(before ?? '', after ?? '', t('changes.differencesIn', { path }), t('sync.tooDifferent')));
    } catch (err) {
      isLoaded = false;
      body.replaceChildren(notice('error', errorText(err)));
    }
  } }, h('summary', { id: `compare-${path}` }, icon('chevron'), t('changes.compare')), body);
  return details;
}

function changeRow(change, app) {
  const { path, state, entries, hasMore, isText, canUndo, sha256 } = change;
  const undo = async () => {
    const isSure = await confirmAction({ title: t('changes.undoTitle'), body: t(`changes.undoText.${state}`, { path }), confirmLabel: t('changes.undo'), cancelLabel: t('common.cancel') });
    if (!isSure) return;
    try {
      await mutate('POST', '/api/changes/undo', { path, sha256 });
      app.notify('ok', t('changes.undone', { path }));
    } catch (err) {
      app.notify('error', err.status === 412 ? t('changes.stale', { path }) : errorText(err));
    }
    await app.refresh();
  };
  return h('li', {},
    h('div', { class: 'row-head' },
      h('div', { class: 'row-title' }, h('span', { class: 'badge' }, t(`changes.state.${state}`)), state === 'deleted' ? h('span', {}, path) : h('a', { href: link('files', path) }, path)),
      !entries && meta(change)),
    entries && h('ul', { class: 'rows entry-changes' }, entries.map(entryRow)),
    hasMore && h('p', { class: 'muted' }, t('changes.more')),
    isText ? (!entries || hasMore) && comparison(change) : h('p', { class: 'muted' }, t('changes.noText')),
    canUndo && actionButton(t('changes.undo'), t('common.saving'), undo, { class: 'link-button', id: `undo-${path}`, 'aria-label': t('changes.undoNamed', { path }) }));
}

export function render({ since, changes }, _route, app) {
  const markAll = async () => {
    try {
      // Names the versions on this page, so a change that came in meanwhile stays in the list.
      const { left } = await mutate('POST', '/api/changes/seen', { files: Object.fromEntries(changes.map((c) => [c.path, c.sha256])) });
      app.notify('ok', left > 0 ? t('changes.someLeft', { count: left }) : t('changes.allSeen'));
    } catch (err) {
      app.notify('error', errorText(err));
    }
    await app.refresh();
  };
  return h('div', {},
    pageHead(t('nav.changes'), t('changes.text', { time: dateTime(since) }),
      changes.length > 0 && h('div', { class: 'actions' }, actionButton(t('changes.markAll'), t('common.saving'), markAll, { class: 'btn btn-primary', id: 'mark-seen' }))),
    changes.length === 0
      ? h('div', { class: 'card' }, empty(t('changes.none'), t('changes.noneText')))
      : h('div', { class: 'change-groups' }, groupBy(changes, (c) => groupOf(c.path)).map(([name, items]) =>
        h('section', { class: 'card' }, h('h2', {}, t('list.group', { name, count: items.length })), h('ul', { class: 'rows' }, items.map((c) => changeRow(c, app)))))));
}
