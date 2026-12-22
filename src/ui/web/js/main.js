// Router and app shell. A view is { title, icon, load(route, app), render(data, route, app) }.

import { ApiError, get, mutate, subscribe } from './api.js';
import { actionButton, empty, h, icon, notice } from './dom.js';
import { link, number, plural, syncName } from './format.js';
import * as conflicts from './views/conflicts.js';
import * as files from './views/files.js';
import * as output from './views/output.js';
import * as overview from './views/overview.js';
import * as search from './views/search.js';

/** Add a screen by adding one entry: the navigation and the router both read this table. */
const VIEWS = { overview, files, search, output, conflicts };
const SKELETON_DELAY_MS = 250;

const mainEl = document.getElementById('main');
const noticeEl = document.getElementById('notice');
const metaEl = document.getElementById('vault-meta');
const counts = {};

let showId = 0;
let shownJson = '';
let overviewRequest = null;
let lastPath = '';
let navigating = false;
let refreshAgain = false;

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
  notify(tone, text, ...actions) {
    const dismiss = h('button', { type: 'button', class: 'btn', onclick: () => {
      noticeEl.replaceChildren();
      mainEl.focus();
    } }, 'Dismiss');
    noticeEl.replaceChildren(notice(tone, text, ...actions, dismiss));
  },
  async sync() {
    try {
      const { written, skipped, pruned, backups } = await mutate('POST', '/api/sync', {});
      const parts = [`${plural(written.length, 'file')} written`, `${number(skipped.length)} already current`];
      if (pruned.length) parts.push(`${pruned.length} removed`);
      if (backups.length) parts.push(`backup saved as ${backups.map((b) => `\`${b}\``).join(', ')}`);
      app.notify('ok', `Agent files synced: ${parts.join(', ')}.`);
    } catch (err) {
      const errors = (err.data?.diagnostics ?? []).filter((d) => d.severity === 'error').length;
      app.notify('error', errors ? `Nothing was synced. ${plural(errors, 'error')} must be fixed first; see Overview.` : err.message);
    }
    await app.refresh();
  },
  syncButton: (label = 'Sync agent files', attrs = { class: 'btn btn-primary' }) =>
    actionButton(label, 'Syncing…', app.sync, attrs),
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
    metaEl.textContent = `${o.project} · Sync: ${syncName(o.syncMode)}`;
    counts.conflicts.textContent = o.conflictsCount || '';
    counts.conflicts.hidden = o.conflictsCount === 0;
  } catch (err) {
    metaEl.textContent = err.status === 0 ? 'Disconnected' : 'The vault has an error';
  }
}

/** Swaps the page and puts focus, selection, and list scroll back where they were. */
function mount(node) {
  const active = document.activeElement;
  const keep = active?.id && mainEl.contains(active) ? { id: active.id, start: active.selectionStart, end: active.selectionEnd, top: active.scrollTop } : null;
  const scrolls = [...mainEl.querySelectorAll('[data-scroll-key]')].map((el) => [el.dataset.scrollKey, el.scrollTop]);
  mainEl.replaceChildren(node);
  for (const [key, top] of scrolls) {
    const el = mainEl.querySelector(`[data-scroll-key="${CSS.escape(key)}"]`);
    if (el) el.scrollTop = top;
  }
  const target = keep && document.getElementById(keep.id);
  if (!target) return;
  target.focus({ preventScroll: true });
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
    if (id === showId) mainEl.replaceChildren(h('div', { class: 'skeleton', role: 'status', 'aria-label': 'Loading' }, h('span'), h('span'), h('span')));
  }, SKELETON_DELAY_MS);
  try {
    const data = await view.load(route, app);
    if (id !== showId) return;
    const json = JSON.stringify(data);
    if (quiet && json === shownJson) return;
    shownJson = json;
    mount(view.render(data, route, app));
    mainEl.querySelector('.file-groups [aria-current]')?.scrollIntoView({ block: 'nearest' });
  } catch (err) {
    if (!(err instanceof ApiError)) console.error(err);
    if (id !== showId) return;
    // A background refresh keeps the page, because it may hold text the user is typing.
    if (quiet) app.notify('error', err.message);
    else {
      shownJson = '';
      mainEl.replaceChildren(h('div', { class: 'card' }, empty('This page could not load', err.message,
        actionButton('Try again', 'Loading…', () => { overviewRequest = null; return show(); }, { class: 'btn btn-primary' }),
        route.view !== 'files' && err.status !== 0 && h('a', { href: link('files') }, 'Open Files to fix the vault'))));
    }
  } finally {
    clearTimeout(slow);
  }
  if (id !== showId) return;
  document.title = `${view.title} · korsa`;
  navigating = false;
  if (refreshAgain) {
    refreshAgain = false;
    if (shownJson !== '') await app.refresh();
  }
}

document.getElementById('nav').append(...Object.entries(VIEWS).map(([name, view]) => {
  counts[name] = h('span', { class: 'count badge is-warn', hidden: true });
  return h('li', {}, h('a', { href: link(name), 'data-view': name }, icon(view.icon), view.title, counts[name]));
}));

document.querySelector('.skip-link').addEventListener('click', (event) => {
  // The hash belongs to the router, so the link moves focus itself.
  event.preventDefault();
  mainEl.focus();
});

addEventListener('hashchange', async () => {
  noticeEl.replaceChildren();
  await show();
  const { view, path } = parseRoute();
  if (`${view}/${path}` === lastPath) return;
  lastPath = `${view}/${path}`;
  scrollTo(0, 0);
  (mainEl.querySelector('[data-route-focus]') ?? mainEl.querySelector('h1') ?? mainEl).focus({ preventScroll: true });
});

subscribe(() => app.refresh());
// Files also change from the command line and from editors, which send no event.
addEventListener('focus', () => app.refresh());

const first = parseRoute();
lastPath = `${first.view}/${first.path}`;
await show();
