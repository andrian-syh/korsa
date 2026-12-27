// Router and app shell. A view is { load(route, app), render(data, route, app) }.
// Its label is the message nav.<view>, and its icon is the symbol <view> in icons.svg.

import { ApiError, get, mutate, subscribe } from './api.js';
import { actionButton, empty, h, icon, notice } from './dom.js';
import { link, modeName } from './format.js';
import { errorText, t } from './i18n.js';
import * as changes from './views/changes.js';
import * as files from './views/files.js';
import * as memory from './views/memory.js';
import * as output from './views/output.js';
import * as overview from './views/overview.js';
import * as settings from './views/settings.js';
import * as sync from './views/sync.js';

/** Add a screen by adding one entry: the navigation and the router both read this table. */
const VIEWS = { overview, changes, memory, files, output, sync, settings };
const SKELETON_DELAY_MS = 250;

const mainEl = document.getElementById('main');
const noticeEl = document.getElementById('notice');
const liveEl = document.getElementById('live');
const metaEl = document.getElementById('vault-meta');
const counts = {};

let showId = 0;
let shownJson = '';
let shownView = '';
let overviewRequest = null;
let syncFilesRequest = null;
let lastHash = '';
let navigating = false;
let refreshAgain = false;
let arrived = null;

function parseRoute() {
  const [path, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const [view, ...rest] = path.split('/');
  let filePath = '';
  try {
    filePath = rest.map(decodeURIComponent).join('/');
  } catch {
    // A mangled link opens the view without a selection.
  }
  return { view: Object.hasOwn(VIEWS, view) ? view : 'overview', path: filePath, params: new URLSearchParams(query) };
}

const app = {
  /** The overview is shared by the sidebar and by views, so each refresh requests it once. */
  overview: () => (overviewRequest ??= get('/api/overview')),
  /** Checks every file of the vault, so opening one file after another asks only once between two refreshes. */
  syncFiles: () => (syncFilesRequest ??= get('/api/sync/files')),
  notify(tone, text, ...actions) {
    const dismiss = h('button', { type: 'button', class: 'btn', onclick: () => {
      noticeEl.replaceChildren();
      mainEl.focus();
    } }, t('common.dismiss'));
    noticeEl.replaceChildren(notice(tone, text, ...actions, dismiss));
  },
  /** Tells a screen reader about a state that a redraw replaces. Text that stays the same is not read again. */
  announce(text) {
    if (liveEl.textContent !== text) liveEl.textContent = text;
  },
  async sync() {
    try {
      const { written, skipped, pruned, backups } = await mutate('POST', '/api/sync', {});
      const parts = [t('compile.done', { written: written.length, skipped: skipped.length })];
      if (pruned.length) parts.push(t('compile.removed', { count: pruned.length }));
      if (backups.length) parts.push(t('compile.backups', { files: backups.join(', ') }));
      app.notify('ok', parts.join(' '));
    } catch (err) {
      const count = (err.data?.diagnostics ?? []).filter((d) => d.severity === 'error').length;
      app.notify('error', count ? t('compile.blocked', { count }) : errorText(err));
    }
    await app.refresh();
  },
  syncButton: (label = t('compile.action'), attrs = { class: 'btn btn-primary' }) =>
    actionButton(label, t('compile.busy'), app.sync, attrs),
  /** Moves to another page and resolves once it is shown, so a notice sent next stays on it. */
  async go(href) {
    if (location.hash === href) return app.redraw();
    const shown = new Promise((resolve) => { arrived = resolve; });
    location.hash = href;
    await shown;
  },
  /** Draws the page again even when the data is the same, for changes that live in the browser. */
  redraw() {
    shownJson = 'redraw';
    return app.refresh();
  },
  /** Reloads data and redraws only when something changed, so focus and scroll survive. */
  async refresh() {
    // A refresh must not overtake a page that is still loading: it would hide that page's error.
    if (navigating) {
      refreshAgain = true;
      return;
    }
    overviewRequest = null;
    syncFilesRequest = null;
    await show({ quiet: shownJson !== '' });
  },
};

async function updateShell(route) {
  for (const a of document.querySelectorAll('#nav a')) {
    if (a.dataset.view === route.view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  try {
    const o = await app.overview();
    metaEl.textContent = t('shell.meta', { project: o.project, mode: modeName(o.syncMode) });
    const open = o.conflictsCount + o.syncProblems;
    counts.sync.textContent = open || '';
    counts.sync.hidden = open === 0;
    counts.changes.textContent = o.changesCount || '';
    counts.changes.hidden = !o.changesCount;
  } catch (err) {
    metaEl.textContent = t(err.status === 0 ? 'shell.disconnected' : 'shell.vaultError');
  }
}

/** The heading that names what the page shows. */
const pageHeading = () => mainEl.querySelector('[data-route-focus]') ?? mainEl.querySelector('h1');

/** Swaps the page and puts focus, selection, and list scroll back where they were. */
function mount(node, quiet) {
  const active = document.activeElement;
  const hadFocus = active !== mainEl && mainEl.contains(active);
  const href = quiet && hadFocus && active.getAttribute('href');
  const keep = active?.id && mainEl.contains(active) ? { id: active.id, typed: active.dataset.keep === undefined ? null : active.value, start: active.selectionStart, end: active.selectionEnd, top: active.scrollTop } : null;
  const scrolls = [...mainEl.querySelectorAll('[data-scroll-key]')].map((el) => [el.dataset.scrollKey, el.scrollTop]);
  mainEl.replaceChildren(node);
  for (const [key, top] of scrolls) {
    const el = mainEl.querySelector(`[data-scroll-key="${CSS.escape(key)}"]`);
    if (el) el.scrollTop = top;
  }
  const target = keep && document.getElementById(keep.id);
  if (!target) {
    // The focused control has no ID or is gone. Without this, the keyboard starts again at the top.
    if (quiet && hadFocus) ((href && mainEl.querySelector(`a[href="${CSS.escape(href)}"]`)) || pageHeading() || mainEl).focus({ preventScroll: true });
    return;
  }
  target.focus({ preventScroll: true });
  if (keep.typed !== null) target.value = keep.typed;
  if (keep.start !== null && keep.start !== undefined) target.setSelectionRange(keep.start, keep.end);
  target.scrollTop = keep.top;
}

async function show({ quiet = false } = {}) {
  const id = ++showId;
  const route = parseRoute();
  const view = VIEWS[route.view];
  if (!quiet) navigating = true;
  updateShell(route);
  const slow = quiet ? 0 : setTimeout(() => {
    if (id === showId) mainEl.replaceChildren(h('div', { class: 'skeleton', role: 'status', 'aria-label': t('common.loading') }, h('span'), h('span'), h('span')));
  }, SKELETON_DELAY_MS);
  try {
    const data = await view.load(route, app);
    if (id !== showId) return;
    const json = JSON.stringify(data);
    if (quiet && json === shownJson) return;
    shownJson = json;
    if (route.view !== 'memory') memory.clearHighlights();
    const page = view.render(data, route, app);
    if (quiet) delete mainEl.dataset.enter;
    else mainEl.dataset.enter = route.view === shownView && page.querySelector('.detail') ? 'detail' : 'page';
    shownView = route.view;
    mount(page, quiet);
    mainEl.querySelector('.file-groups [aria-current]')?.scrollIntoView({ block: 'nearest' });
  } catch (err) {
    if (!(err instanceof ApiError)) console.error(err);
    if (id !== showId) return;
    // A background refresh keeps the page, because it may hold text the user is typing.
    if (quiet) app.notify('error', errorText(err));
    else {
      shownJson = '';
      mainEl.replaceChildren(h('div', { class: 'card' }, empty(t('shell.loadFailed'), errorText(err),
        actionButton(t('common.tryAgain'), t('common.busy'), () => { overviewRequest = null; return show(); }, { class: 'btn btn-primary' }),
        route.view !== 'files' && err.status !== 0 && h('a', { href: link('files') }, t('shell.fixInFiles')))));
    }
  } finally {
    clearTimeout(slow);
  }
  if (id !== showId) return;
  document.title = [...new Set([pageHeading()?.textContent, t(`nav.${route.view}`), 'korsa'])].filter(Boolean).join(' · ');
  navigating = false;
  if (refreshAgain) {
    refreshAgain = false;
    if (shownJson !== '') await app.refresh();
  }
}

document.getElementById('nav').append(...Object.keys(VIEWS).map((name) => {
  // New changes are news, and open sync problems are a warning.
  counts[name] = h('span', { class: `count badge${name === 'sync' ? ' is-warn' : ''}`, hidden: true });
  return h('li', {}, h('a', { href: link(name), 'data-view': name }, icon(name), t(`nav.${name}`), counts[name]));
}));

document.querySelector('.skip-link').addEventListener('click', (event) => {
  // The hash belongs to the router, so the link moves focus itself.
  event.preventDefault();
  mainEl.focus();
});

addEventListener('hashchange', async () => {
  noticeEl.replaceChildren();
  liveEl.textContent = '';
  memory.clearHighlights();
  await show();
  arrived?.();
  arrived = null;
  if (location.hash === lastHash) return;
  lastHash = location.hash;
  // A link that is still on the new page, such as one of several versions, keeps the focus.
  if (document.activeElement !== mainEl && mainEl.contains(document.activeElement)) return;
  scrollTo(0, 0);
  (pageHeading() ?? mainEl).focus({ preventScroll: true });
});

addEventListener('keydown', (event) => {
  const inDialog = document.querySelector('dialog[open]');
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
    // Also in a dialog, or the browser would open its own search.
    event.preventDefault();
    if (!inDialog) files.findFile(app);
    return;
  }
  if (inDialog || event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  if (target && (['input', 'textarea', 'select'].includes(target.tagName?.toLowerCase()) || target.isContentEditable)) return;
  const search = mainEl.querySelector('input[type="search"]');
  if (!search) return;
  event.preventDefault();
  search.focus();
  search.select();
});

subscribe(() => app.refresh());
// Files also change from the command line and from editors, which send no event.
addEventListener('focus', () => app.refresh());

lastHash = location.hash;
await show();
