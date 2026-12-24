import { get, mutate } from '../api.js';
import { actionButton, confirmAction, empty, h, icon, notice, pageHead } from '../dom.js';
import { dropDraft, getDraft, setDraft } from '../drafts.js';
import { fileList, splitName } from '../file-list.js';
import { clock, link } from '../format.js';
import { errorText, t } from '../i18n.js';
import { fileActions, loadTool, pageActions, renderTool } from './files-tools.js';

const savedAt = new Map();

export async function load(route) {
  const { path } = route;
  const [library, doc, tool] = await Promise.all([
    get('/api/library'),
    // A file that cannot open must not take the list away with it.
    path ? get('/api/doc', { path }).catch((err) => {
      if (err.status === 0) throw err;
      return { path, error: errorText(err), missing: err.status === 404, removable: err.status !== 404 && path !== 'korsa.yaml' };
    }) : null,
    loadTool(route),
  ]);
  return { library, doc, tool };
}

/** Groups follow the vault: settings, then everything global, per project, shared, and skills. */
function groupFiles(files) {
  const groups = new Map([[t('files.group.settings'), []]]);
  for (const { relPath } of files) {
    const [tier, project] = relPath.split('/');
    const [name, prefix] = {
      'korsa.yaml': [t('files.group.settings'), ''],
      core: [t('files.group.core'), 'core/'],
      projects: [t('files.group.project', { project }), `projects/${project}/`],
      shared: [t('files.group.shared'), 'shared/'],
      skills: [t('files.group.skills'), 'skills/'],
    }[tier];
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push({ path: relPath, href: link('files', relPath), ...splitName(relPath.slice(prefix.length)), badge: getDraft(relPath) && t('badge.unsaved'), badgeTone: 'warn' });
  }
  return [...groups].map(([name, items]) => ({ name, items }));
}

const backLink = () => h('a', { class: 'back-link', href: link('files') }, icon('back'), t('files.all'));

function editor(doc, app) {
  const draft = getDraft(doc.path);
  // The draft remembers which version it started from; any other version on disk means someone else saved.
  const stale = draft && draft.baseSha256 !== doc.sha256;
  const alerts = h('div', { class: 'detail-alerts' });
  const state = h('p', { class: 'muted', role: 'status' });
  const area = h('textarea', { class: 'detail-body', id: 'editor', name: 'content', 'aria-label': t('files.contents', { path: doc.path }), spellcheck: 'false', readonly: doc.readOnly });
  area.value = draft?.text ?? doc.content;

  const paint = () => {
    const dirty = Boolean(getDraft(doc.path));
    save.setAttribute('aria-disabled', String(!dirty));
    discard.hidden = !dirty;
    state.textContent = t(doc.readOnly ? 'files.readOnly' : dirty ? 'files.dirty' : savedAt.has(doc.path) ? 'files.savedAt' : 'files.clean', { time: savedAt.get(doc.path) });
  };

  const store = async (baseSha256) => {
    const sent = area.value;
    alerts.replaceChildren();
    try {
      const saved = await mutate('PUT', '/api/doc', { path: doc.path, content: sent }, { ifMatch: baseSha256 });
      // Text typed while the request was running stays a draft on top of the saved version.
      const now = getDraft(doc.path)?.text ?? sent;
      if (now === sent) dropDraft(doc.path);
      else setDraft(doc.path, now, saved.sha256);
      savedAt.set(doc.path, clock());
      app.notify('ok', t('files.saved', { path: doc.path }), app.syncButton(t('files.updateNow'), { class: 'btn' }));
      await app.refresh();
    } catch (err) {
      if (err.status === 412) await app.refresh();
      else alerts.replaceChildren(notice('error', t('files.notSaved', { reason: errorText(err) })));
    } finally {
      paint();
    }
  };

  const save = h('button', { type: 'button', class: 'btn btn-primary', id: 'editor-save', 'aria-keyshortcuts': 'Control+S Meta+S', title: 'Ctrl+S', onclick: async () => {
    if (save.getAttribute('aria-disabled') === 'true') return;
    save.setAttribute('aria-disabled', 'true');
    save.textContent = t('common.saving');
    await store(getDraft(doc.path)?.baseSha256 ?? doc.sha256);
    save.textContent = t('files.save');
  } }, t('files.save'));

  const throwAway = async (body) => {
    if (!(await confirmAction({ title: t('files.discardTitle'), body, confirmLabel: t('files.discardAction'), cancelLabel: t('common.cancel') }))) return;
    dropDraft(doc.path);
    area.value = doc.content;
    alerts.replaceChildren();
    paint();
    await app.redraw();
  };
  const discard = h('button', { type: 'button', class: 'btn', onclick: () => throwAway(t('files.discardText', { path: doc.path })) }, t('files.discard'));

  area.addEventListener('input', () => {
    // Undoing back to the file on disk is no longer a change.
    if (area.value === doc.content && !stale) dropDraft(doc.path);
    else setDraft(doc.path, area.value, getDraft(doc.path)?.baseSha256 ?? doc.sha256);
    paint();
  });

  if (stale) {
    alerts.append(notice('warn', t('files.stale'),
      h('button', { type: 'button', class: 'btn', onclick: () => throwAway(t('files.discardStale')) }, t('files.useDisk')),
      actionButton(t('files.keepMine'), t('common.saving'), () => store(doc.sha256))));
    save.hidden = true;
  }
  paint();

  return [
    h('div', { class: 'detail-head' },
      h('div', {}, backLink(), h('h2', { tabindex: '-1', 'data-route-focus': true }, doc.path), state, fileActions(doc, app)),
      !doc.readOnly && h('div', { class: 'actions' }, discard, save)),
    alerts, area,
  ];
}

function detail(doc, app) {
  if (!doc) return empty(t('files.choose'), t('files.chooseText'));
  if (!doc.error) return editor(doc, app);
  const draft = getDraft(doc.path);
  return [
    h('div', { class: 'detail-head' }, h('div', {}, backLink(), h('h2', { tabindex: '-1', 'data-route-focus': true }, doc.path), !doc.missing && fileActions(doc, app))),
    empty(t(doc.missing ? 'files.gone' : 'files.unreadable'), doc.error,
      doc.missing && draft && actionButton(t('files.recreate'), t('common.saving'), async () => {
        try {
          await mutate('PUT', '/api/doc', { path: doc.path, content: draft.text });
          dropDraft(doc.path);
        } catch (err) {
          app.notify('error', errorText(err));
        }
        await app.refresh();
      })),
  ];
}

export function render({ library, doc, tool }, _route, app) {
  const shown = tool && (!doc || !doc.error) ? renderTool(tool, doc, library, app) : detail(doc, app);
  return h('div', {},
    pageHead(t('nav.files'), t('files.text'), pageActions()),
    h('div', { class: `split ${doc || tool ? 'has-selection' : ''}` },
      fileList({ id: 'files', label: t('files.list'), groups: groupFiles(library.files), activePath: doc?.path }),
      h('section', { class: 'card detail', 'aria-label': t('files.selected') }, shown)));
}

addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return;
  if (!document.getElementById('editor')) return;
  event.preventDefault();
  document.querySelector('#editor-save:not([hidden])')?.click();
});
