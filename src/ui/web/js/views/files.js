import { get, mutate } from '../api.js';
import { actionButton, confirmAction, empty, h, icon, notice, pageHead } from '../dom.js';
import { dropDraft, getDraft, setDraft } from '../drafts.js';
import { fileList, splitName } from '../file-list.js';
import { clock, link, modeName } from '../format.js';
import { errorText, t } from '../i18n.js';
import { fileActions, loadTool, pageActions, renderTool } from './files-tools.js';

const savedAt = new Map();

export async function load(route, app) {
  const { path } = route;
  const [library, sync, doc, tool] = await Promise.all([
    get('/api/library'),
    // The list has to open also when the settings of the vault cannot be read.
    app.syncFiles().catch(() => null),
    // A file that cannot open must not take the list away with it.
    path ? get('/api/doc', { path }).catch((err) => {
      if (err.status === 0) throw err;
      return { path, error: errorText(err), missing: err.status === 404, removable: err.status !== 404 && path !== 'korsa.yaml' };
    }) : null,
    loadTool(route),
  ]);
  return { library, sync, doc, tool };
}

/** Why a file is not in sync, or null. */
function openSync(sync, path) {
  if (sync?.conflicts.includes(path)) return 'conflict';
  if (sync?.left.some((f) => f.relPath === path)) return 'left';
  return Object.values(sync?.waiting ?? {}).some((list) => list?.some((f) => f.relPath === path)) ? 'waiting' : null;
}

/** Folders inside a project and in shared/, in the order a person looks for them. */
const FOLDERS = ['rules', 'topics', 'decisions', 'research', 'working', 'recall', 'agents'];

/** Groups follow the vault: settings, then everything global, per project, shared, and skills. Projects have one group for each folder. */
function groupFiles({ files, projects }, sync) {
  const projectNames = projects.map((project) => t('files.group.project', { project }));
  // Fixes the order. A group without files is not shown.
  const groups = new Map([t('files.group.settings'), t('files.group.core'), ...projectNames].map((name) => [name, { items: [], folders: new Map() }]));
  for (const { relPath, title } of files) {
    const [tier, project] = relPath.split('/');
    const [name, prefix] = {
      'korsa.yaml': [t('files.group.settings'), ''],
      core: [t('files.group.core'), 'core/'],
      projects: [t('files.group.project', { project }), `projects/${project}/`],
      shared: [t('files.group.shared'), 'shared/'],
      skills: [t('files.group.skills'), 'skills/'],
    }[tier];
    if (!groups.has(name)) groups.set(name, { items: [], folders: new Map() });
    const group = groups.get(name);
    const inside = relPath.slice(prefix.length);
    const folder = (tier === 'projects' || tier === 'shared') && FOLDERS.find((f) => inside.startsWith(`${f}/`));
    if (folder && !group.folders.has(folder)) group.folders.set(folder, []);
    const open = getDraft(relPath) ? 'unsaved' : openSync(sync, relPath);
    (folder ? group.folders.get(folder) : group.items).push({
      path: relPath, href: link('files', relPath), ...label(folder ? inside.slice(folder.length + 1) : inside, title), badge: open && t(`badge.${open}`), badgeTone: open === 'waiting' || open === 'left' ? null : 'warn',
    });
  }
  return [...groups].map(([name, { items, folders }]) => ({
    name, items, closed: projects.length > 1 && (projectNames.includes(name) || folders.size > 0),
    groups: FOLDERS.filter((f) => folders.has(f)).map((f) => ({ name: t(`files.folder.${f}`), items: folders.get(f), closed: true })),
  }));
}

/** The title first, and the file name below it. */
const label = (path, title) => (title ? { name: title, dir: path } : splitName(path));

const backLink = () => h('a', { class: 'back-link', href: link('files') }, icon('back'), t('files.all'));

/** Where the saved version of a file is. Nothing when no provider syncs it. */
function syncState(sync, path) {
  const open = openSync(sync, path);
  if (open === 'conflict') return h('a', { href: link('sync') }, t('files.sync.conflict'));
  if (open === 'left') return t('files.sync.left', { reason: t(`sync.left.${sync.left.find((f) => f.relPath === path).reason}`) });
  if (open) return t('files.sync.waiting');
  const provider = sync && Object.keys(sync.waiting).find((id) => sync.waiting[id] && sync.owned[id].includes(path.split('/')[0]));
  return provider && t('files.sync.sent', { name: modeName(provider) });
}

function editor(doc, sync, app) {
  const draft = getDraft(doc.path);
  // The draft remembers which version it started from; any other version on disk means someone else saved.
  const stale = draft && draft.baseSha256 !== doc.sha256;
  const synced = !doc.readOnly && syncState(sync, doc.path);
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

  const staleNotice = () => notice('warn', t('files.stale'),
    h('button', { type: 'button', class: 'btn', onclick: () => throwAway(t('files.discardStale')) }, t('files.useDisk')),
    actionButton(t('files.keepMine'), t('common.saving'), () => store(doc.sha256)));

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
      else alerts.replaceChildren(...(stale ? [staleNotice()] : []), notice('error', t('files.notSaved', { reason: errorText(err) })));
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
    alerts.append(staleNotice());
    save.hidden = true;
  }
  paint();

  return [
    h('div', { class: 'detail-head' },
      h('div', {}, backLink(), h('h2', { tabindex: '-1', 'data-route-focus': true }, doc.path), state, synced && h('p', { class: 'muted' }, synced), fileActions(doc, app)),
      !doc.readOnly && h('div', { class: 'actions' }, discard, save)),
    alerts, area,
  ];
}

function detail(doc, sync, app) {
  if (!doc) return empty(t('files.choose'), t('files.chooseText'));
  if (!doc.error) return editor(doc, sync, app);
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

const FIND_KEYS = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl+K';

/** Goes to the filter from any page. On a small screen an open file hides the list, so it closes first. */
export async function findFile(app) {
  const filter = () => document.getElementById('files-filter');
  if (!filter()?.checkVisibility()) await app.go(link('files'));
  filter()?.select();
}

export function render({ library, sync, doc, tool }, _route, app) {
  const shown = tool && (!doc || !doc.error) ? renderTool(tool, doc, library, app) : detail(doc, sync, app);
  return h('div', {},
    pageHead(t('nav.files'), t('files.text'), pageActions()),
    h('div', { class: `split ${doc || tool ? 'has-selection' : ''}` },
      fileList({ id: 'files', label: t('files.list'), groups: groupFiles(library, sync), activePath: doc?.path, hint: t('files.find', { keys: FIND_KEYS }), keys: 'Control+K Meta+K' }),
      h('section', { class: 'card detail', 'aria-label': t('files.selected') }, shown)));
}

addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return;
  if (!document.getElementById('editor')) return;
  event.preventDefault();
  document.querySelector('#editor-save:not([hidden])')?.click();
});
