// What the Files page can do besides editing text: new, rename, delete, history, and restore.

import { get, mutate } from '../api.js';
import { renderDiff } from '../diff.js';
import { actionButton, confirmAction, empty, h, icon, notice } from '../dom.js';
import { dropDraft, dropDraftPrefix, getDraft, hasDraftPrefix, moveDraftPrefix } from '../drafts.js';
import { form, slugify } from '../form.js';
import { bytes, dateTime, link, listOf } from '../format.js';
import { errorText, rich, t } from '../i18n.js';
import { firstProject } from '../project.js';
import { exportForm, importView } from './files-transfer.js';

const viewLink = (path, view, params = {}) => `${link('files', path)}?${new URLSearchParams({ view, ...params })}`;

/** Loads what a tool shows, or null when the route names none. */
export async function loadTool({ path, params }) {
  const view = params.get('view');
  if (!path) return view === 'deleted' ? { view, ...(await get('/api/files/deleted')) } : ['new', 'import', 'export'].includes(view) ? { view, params } : null;
  if (view === 'rename') return { view, ...(await get('/api/links', { path })) };
  if (view !== 'history') return null;
  const { versions } = await get('/api/history', { path });
  const chosen = versions.find((v) => v.id === params.get('version')) ?? versions[0];
  return { view, versions, chosen, text: chosen ? (await get('/api/history/version', { path, version: chosen.id })).text : null };
}

const head = (title, href, label) =>
  h('div', { class: 'detail-head' }, h('div', {}, h('a', { class: 'up-link', href }, icon('back'), label), h('h2', { tabindex: '-1', 'data-route-focus': true }, title)));

/** Tells what a rename or a delete left pointing at the old name. */
function reportLinks(app, text, linkedFrom) {
  app.notify(linkedFrom.length ? 'warn' : 'ok', [text, linkedFrom.length ? ` ${t('files.stillLinked', { files: listOf(linkedFrom) })}` : ''].flat());
}

function newItem(library, app) {
  return [head(t('files.new'), link('files'), t('files.all')), h('div', { class: 'detail-scroll' }, form({
    nested: true, id: 'new-file', label: t('files.create'), cancel: link('files'),
    fields: [
      { name: 'kind', label: t('files.kind'), options: ['rule', 'skill', 'agent'].map((value) => ({ value, label: t(`files.kind.${value}`) })) },
      { name: 'name', label: t('files.name'), help: t('files.nameHelp'), slug: true },
      { name: 'description', label: t('files.description'), help: t('files.descriptionHelp'), multiline: true },
      { name: 'scope', label: t('scope.label'), help: t('files.scopeHelp'), value: `project/${firstProject(library)}`, options: [...library.projects.map((name) => ({ value: `project/${name}`, label: t('scope.project', { project: name }) })), { value: 'shared', label: t('scope.shared') }] },
    ],
    submit: async ({ name, scope: chosen, ...values }, done) => {
      const [scope, owner] = chosen.split('/');
      const { path } = await mutate('POST', '/api/files', { ...values, scope, project: owner, slug: slugify(name) });
      done();
      await app.go(link('files', path));
      app.notify('ok', t('files.created', { path }));
    },
  }))];
}

function rename(doc, { linkedFrom: links }, app) {
  const back = link('files', doc.path);
  const heading = head(t('files.renameTitle', { name: doc.item?.slug ?? doc.path }), back, t('files.backToFile'));
  if (!doc.item) return [heading, empty(t('files.fixedName'), t('files.fixedNameText'))];
  if (getDraft(doc.path)) return [heading, empty(t('files.saveFirst'), t('files.saveFirstText'), h('a', { class: 'btn', href: back }, t('files.backToFile')))];
  return [heading, h('div', { class: 'detail-scroll' },
    links.length > 0 && notice('warn', t('files.linkedRename', { files: listOf(links) })),
    form({
      nested: true, id: `rename-${doc.path}`, label: t('files.rename'), cancel: back,
      fields: [{ name: 'name', label: t('files.newName'), help: t('files.nameHelp'), value: doc.item.slug, slug: true }],
      submit: async ({ name }, done) => {
        const { path, linkedFrom } = await mutate('POST', '/api/files/rename', { path: doc.path, slug: slugify(name) });
        if (doc.item?.kind === 'skill') moveDraftPrefix(doc.path.slice(0, -'SKILL.md'.length), path.slice(0, -'SKILL.md'.length));
        done();
        await app.go(link('files', path));
        reportLinks(app, t('files.renamed', { path }), linkedFrom);
      },
    }))];
}

function history(doc, { versions, chosen, text }, app) {
  const heading = head(t('files.historyTitle', { path: doc.path }), link('files', doc.path), t('files.backToFile'));
  if (!chosen) return [heading, empty(t('files.noHistory'), t('files.noHistoryText'))];
  const restore = async () => {
    try {
      await mutate('POST', '/api/files/restore', { path: doc.path, version: chosen.id }, { ifMatch: doc.sha256 });
      await app.go(link('files', doc.path));
      app.notify('ok', t('files.restoredVersion', { path: doc.path }));
    } catch (err) {
      app.notify('error', errorText(err));
      await app.refresh();
    }
  };
  return [heading, h('div', { class: 'detail-scroll history' },
    h('nav', { 'aria-label': t('files.versions') }, h('ul', { class: 'versions' }, versions.map((v) => h('li', {},
      h('a', { id: `version-${v.id}`, href: viewLink(doc.path, 'history', { version: v.id }), 'aria-current': v.id === chosen.id ? 'true' : null },
        t('files.version', { time: dateTime(v.replacedAt), size: bytes(v.bytes) })))))),
    h('div', {},
      text === null ? h('p', { class: 'muted' }, t('files.versionBinary')) : text === doc.content ? h('p', { class: 'muted' }, t('files.versionSame')) : [
        h('div', { class: 'legend' },
          h('span', {}, h('span', { class: 'swatch diff-del' }, '-'), t('files.onlyThen')),
          h('span', {}, h('span', { class: 'swatch diff-add' }, '+'), t('files.onlyNow'))),
        renderDiff(text, doc.content, t('sync.differences', { path: doc.path }), t('sync.tooDifferent')),
        h('div', { class: 'actions' }, actionButton(t('files.restoreVersion'), t('common.saving'), restore, { class: 'btn btn-primary' })),
      ]))];
}

function deleted(files, app) {
  const restore = async (path) => {
    try {
      const { restored } = await mutate('POST', '/api/files/restore', { path });
      await app.go(link('files', path));
      app.notify('ok', t('files.restored', { count: restored.length, path }));
    } catch (err) {
      app.notify('error', errorText(err));
      await app.refresh();
    }
  };
  return [head(t('files.deleted'), link('files'), t('files.all')),
    files.length === 0 ? empty(t('files.noDeleted'), t('files.noDeletedText')) : h('div', { class: 'detail-scroll' },
      h('p', { class: 'muted' }, t('files.deletedText')),
      h('ul', { class: 'rows' }, files.map(({ path, version }) => h('li', { class: 'row-action' },
        h('div', {}, h('b', {}, path), h('p', { class: 'muted' }, t('files.version', { time: dateTime(version.replacedAt), size: bytes(version.bytes) }))),
        actionButton(t('files.restore'), t('common.saving'), () => restore(path), { 'aria-label': t('files.restoreNamed', { path }) })))))];
}

const pane = (title, content) => [head(title, link('files'), t('files.all')), h('div', { class: 'detail-scroll' }, content)];

export function renderTool(tool, doc, library, app) {
  return { new: () => newItem(library, app), import: () => pane(t('files.import'), importView(library, app)), export: () => pane(t('files.export'), exportForm(library, tool.params, app)), deleted: () => deleted(tool.files, app), rename: () => rename(doc, tool, app), history: () => history(doc, tool, app) }[tool.view]();
}

async function remove(doc, app) {
  const skillFolder = doc.item?.kind === 'skill' ? doc.path.slice(0, -'SKILL.md'.length) : null;
  // Without the list the question still stands, and the answer to the delete names the links.
  const { linkedFrom: links } = await get('/api/links', { path: doc.path }).catch(() => ({ linkedFrom: [] }));
  const parts = [
    t(doc.item?.kind === 'skill' ? 'files.deleteSkillText' : 'files.deleteText', { path: doc.path }),
    links.length ? t('files.linkedDelete', { files: listOf(links) }) : '',
    (skillFolder ? hasDraftPrefix(skillFolder) : Boolean(getDraft(doc.path))) ? t('files.deleteDraft') : '',
  ];
  if (!(await confirmAction({ title: t('files.deleteTitle'), body: parts.filter(Boolean).join(' '), confirmLabel: t('files.delete'), cancelLabel: t('common.cancel') }))) return;
  try {
    const { linkedFrom } = await mutate('POST', '/api/files/delete', { path: doc.path }, { ifMatch: doc.sha256 });
    if (skillFolder) dropDraftPrefix(skillFolder);
    else dropDraft(doc.path);
    await app.go(link('files'));
    reportLinks(app, rich('files.wasDeleted', { path: doc.path }), linkedFrom);
  } catch (err) {
    app.notify('error', errorText(err));
    await app.refresh();
  }
}

/** Links and buttons below the file name. */
export const fileActions = (doc, app) => h('div', { class: 'file-tools' },
  !doc.error && h('a', { href: viewLink(doc.path, 'history') }, t('files.history')),
  doc.item && h('a', { href: viewLink(doc.path, 'rename') }, t('files.rename')),
  doc.removable && actionButton(t('files.delete'), t('files.delete'), () => remove(doc, app), { class: 'link-button' }));

export const pageActions = () => h('div', { class: 'actions' },
  h('a', { class: 'btn', href: `${link('files')}?view=deleted` }, t('files.deleted')),
  h('a', { class: 'btn', href: `${link('files')}?view=export` }, t('files.export')),
  h('a', { class: 'btn', href: `${link('files')}?view=import` }, t('files.import')),
  h('a', { class: 'btn btn-primary', href: `${link('files')}?view=new` }, t('files.new')));
