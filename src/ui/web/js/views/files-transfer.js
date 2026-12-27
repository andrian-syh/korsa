// Import and export on the Files page. An import is always shown before anything is written.

import { download, mutate } from '../api.js';
import { actionButton, h, icon, notice } from '../dom.js';
import { form } from '../form.js';
import { bytes, link } from '../format.js';
import { errorText, t } from '../i18n.js';
import { firstProject, projectSelect } from '../project.js';

const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
const SKIPPED_FOLDER = /(^|\/)(node_modules|\.git)\//;
const SCOPES = ['vault', 'project', 'memory', 'files'];
const SHAPES = ['zip', 'md', 'json'];

/** The import being looked at: { files, project, plan, replace, error }. It survives a refresh of the page. */
let pending = null;
/** Where files without a project go. Undefined until the user chooses, and then the project of the Memory page. */
let target;

export function exportForm(library, params, app) {
  const { files, projects } = library;
  const wanted = SCOPES.includes(params.get('scope')) ? params.get('scope') : 'vault';
  return form({
    nested: true, id: `export-${wanted}`, transient: true, label: t('files.export.save'), cancel: link('files'),
    fields: [
      { name: 'scope', label: t('files.export.scope'), value: wanted, options: SCOPES.map((value) => ({ value, label: t(`files.export.scope.${value}`) })) },
      { name: 'project', label: t('project.label'), value: firstProject(library), options: projects.map((value) => ({ value, label: value })), when: ({ scope }) => scope === 'project' || scope === 'memory' },
      { name: 'files', label: t('files.export.files'), checks: files.filter((f) => !f.readOnly).map((f) => f.relPath), when: ({ scope }) => scope === 'files' },
      { name: 'shape', label: t('files.export.shape'), help: t('files.export.shapeHelp'), options: SHAPES.map((value) => ({ value, label: t(`files.export.shape.${value}`) })) },
    ],
    submit: async ({ scope, shape, project, files: chosen }, done) => {
      const name = await download('/api/export', [['scope', scope], ['shape', shape], ...(scope === 'project' || scope === 'memory' ? [['project', project]] : []), ...(scope === 'files' ? chosen.split('\n').filter(Boolean).map((p) => ['path', p]) : [])]);
      done();
      app.notify('ok', t('files.export.saved', { name }));
    },
  });
}

const readBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

/** Every file below what was dropped, with its path. Only this API sees inside a folder. */
async function filesOfDrop(dataTransfer) {
  const out = [];
  const visit = async (entry) => {
    if (SKIPPED_FOLDER.test(`${entry.fullPath}/`)) return;
    if (entry.isFile) {
      out.push({ path: entry.fullPath.slice(1), file: await new Promise((resolve, reject) => { entry.file(resolve, reject); }) });
      return;
    }
    const reader = entry.createReader();
    // A reader hands out a folder in parts and ends with an empty one.
    for (;;) {
      const part = await new Promise((resolve, reject) => { reader.readEntries(resolve, reject); });
      if (part.length === 0) return;
      for (const child of part) await visit(child);
    }
  };
  // The list of items is emptied as soon as this function waits, so take all entries first.
  for (const entry of [...dataTransfer.items].map((i) => i.webkitGetAsEntry()).filter(Boolean)) await visit(entry);
  return out;
}

async function preview(picked, project, app) {
  const chosen = picked.filter(({ path }) => !SKIPPED_FOLDER.test(path));
  if (chosen.length === 0) return;
  try {
    const total = chosen.reduce((sum, { file }) => sum + file.size, 0);
    if (total > MAX_IMPORT_BYTES) throw new Error(t('files.import.tooLarge', { size: bytes(total), max: bytes(MAX_IMPORT_BYTES) }));
    const files = await Promise.all(chosen.map(async ({ path, file }) => ({ path, base64: await readBase64(file) })));
    pending = { files, project, plan: await mutate('POST', '/api/import', { files, project }), replace: new Set() };
  } catch (err) {
    pending = { error: errorText(err) };
  }
  await app.redraw();
}

function picker(library, app) {
  const project = () => (library.projects.includes(target) ? target : firstProject(library));
  const input = (attrs) => h('input', { type: 'file', hidden: true, tabindex: '-1', 'aria-hidden': 'true', ...attrs, onchange: (event) =>
    preview([...event.target.files].map((file) => ({ path: file.webkitRelativePath || file.name, file })), project(), app) });
  const files = input({ id: 'import-files', multiple: true, accept: '.zip,.md,.mdc,.json,.jsonl' });
  const folder = input({ id: 'import-folder', webkitdirectory: true });
  const zone = h('div', {
    class: 'drop',
    ondragover: (event) => { event.preventDefault(); zone.classList.add('is-over'); },
    ondragleave: () => zone.classList.remove('is-over'),
    ondrop: async (event) => {
      event.preventDefault();
      zone.classList.remove('is-over');
      await preview(await filesOfDrop(event.dataTransfer), project(), app);
    },
  },
  h('p', {}, t('files.import.drop')),
  h('div', { class: 'actions' },
    h('button', { type: 'button', class: 'btn btn-primary', onclick: () => files.click() }, t('files.import.chooseFiles')),
    h('button', { type: 'button', class: 'btn', onclick: () => folder.click() }, t('files.import.chooseFolder'))),
  files, folder);
  return [
    pending?.error && notice('error', pending.error),
    library.projects.length > 1 && h('div', { class: 'field' }, h('label', { for: 'import-project' }, t('files.import.project')),
      projectSelect({ id: 'import-project', projects: library.projects, value: project(), onchoose: (name) => { target = name; } })),
    zone,
    h('p', { class: 'muted' }, t('files.import.accepts')),
    h('p', { class: 'muted' }, t('files.import.trust')),
  ];
}

function planRow(row, repaint) {
  const { action, source, target, reason, detail, runsCommands, edited } = row;
  const name = target ?? source;
  const why = reason === 'new' || reason === 'merged' ? '' : t(`files.import.reason.${reason}`, { detail: detail ?? '' });
  const toggle = (event) => {
    if (event.target.checked) pending.replace.add(target);
    else pending.replace.delete(target);
    repaint();
  };
  return h('li', { class: 'row-action' },
    h('div', {}, h('div', { class: 'row-title' }, name,
      runsCommands && h('span', { class: 'badge is-warn' }, t('files.import.runsCommands')),
      edited && h('span', { class: 'badge' }, t('files.import.edited'))),
    target && target !== source && h('p', { class: 'muted' }, t('files.import.from', { source })),
    why && h('p', { class: 'muted' }, why)),
    action === 'conflict' && h('label', { class: 'option' },
      h('input', { type: 'checkbox', checked: pending.replace.has(target), onchange: toggle, 'aria-label': t('files.import.replaceNamed', { path: target }) }), t('files.import.replace')));
}

function planView(app) {
  const { files, project, plan: { rows, ignored }, replace } = pending;
  const of = (action) => rows.filter((r) => r.action === action);
  const run = actionButton('', t('files.import.busy'), async () => {
    try {
      const { written } = await mutate('POST', '/api/import', { files, project, replace: [...replace], apply: true });
      pending = null;
      await app.go(link('files'));
      app.notify('ok', t('files.import.done', { count: written.length }), app.syncButton(t('files.updateNow'), { class: 'btn' }));
    } catch (err) {
      app.notify('error', errorText(err));
    } finally {
      if (pending) repaint();
    }
  }, { class: 'btn btn-primary' });
  function repaint() {
    const count = of('create').length + of('merge').length + replace.size;
    run.textContent = t('files.import.run', { count });
    run.disabled = count === 0;
  }
  repaint();
  const section = (action, open) => {
    const list = of(action);
    return list.length > 0 && h('details', { class: 'disclosure', open }, h('summary', {}, icon('chevron'), t(`files.import.${action}`, { count: list.length })),
      h('ul', { class: 'rows' }, list.map((row) => planRow(row, repaint))));
  };
  return [
    h('p', {}, t('files.import.review')),
    section('conflict', true), section('reject', true), section('create', true), section('merge', true), section('skip', false),
    ignored.length > 0 && h('p', { class: 'muted' }, t('files.import.ignored', { count: ignored.length })),
    h('div', { class: 'actions' }, run, h('button', { type: 'button', class: 'btn', onclick: () => { pending = null; app.redraw(); } }, t('files.import.other'))),
  ];
}

export const importView = (library, app) => h('div', { class: 'import' }, pending?.plan ? planView(app) : picker(library, app));

// A file dropped beside the box would replace the dashboard with that file.
for (const type of ['dragover', 'drop']) addEventListener(type, (event) => event.preventDefault());
