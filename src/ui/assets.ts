// Strict-CSP zero-inline static assets served by `korsa ui` on 127.0.0.1.

export const INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Korsa — Context &amp; Memory Orchestrator</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <a class="skip-link" href="#main-view">Skip to main content</a>
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">K</span>
        <div>
          <div class="brand-name">korsa</div>
          <div class="brand-sub" id="vault-meta">loading...</div>
        </div>
      </div>
      <nav class="nav" id="nav" aria-label="Vault navigation">
        <button class="nav-btn active" data-view="overview" aria-current="page">Overview &amp; Budget</button>
        <button class="nav-btn" data-view="library">Plane A Library</button>
        <button class="nav-btn" data-view="recall">BM25 Recall</button>
        <button class="nav-btn" data-view="lens">Harness Lens</button>
        <button class="nav-btn" data-view="conflicts">Cloud &amp; Conflicts <span class="badge" id="conflict-badge">0</span></button>
      </nav>
      <div class="sidebar-footer">
        <button class="btn primary" id="btn-sync">Sync Workspace</button>
        <div class="status-line" id="live-status">SSE connecting...</div>
      </div>
    </aside>
    <main class="main" id="main-view" tabindex="-1"></main>
  </div>
  <div class="toast" id="toast" role="status" aria-live="polite" hidden></div>
  <script type="module" src="/app.js"></script>
</body>
</html>
`;

export const APP_CSS = `:root {
  --bg: #0c0e12;
  --panel: #131720;
  --panel-2: #1a202c;
  --border: #262f3f;
  --text: #e6edf5;
  --muted: #8b98ab;
  --accent: #38bdf8;
  --ok: #34d399;
  --warn: #fbbf24;
  --err: #f87171;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --sans: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; scrollbar-gutter: stable; }
.skip-link { position: absolute; left: -9999px; top: 8px; background: var(--accent); color: #051520; padding: 8px 12px; border-radius: 6px; font-weight: 600; z-index: 99; }
.skip-link:focus { left: 12px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.row-between { justify-content: space-between; }
.row-tight { padding: 4px 0; }
.mt-8 { margin-top: 8px; }
.mb-10 { margin-bottom: 10px; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; scroll-behavior: auto !important; }
}
.shell { display: grid; grid-template-columns: 240px 1fr; height: 100vh; }
.sidebar { background: var(--panel); border-right: 1px solid var(--border); display: flex; flex-direction: column; padding: 16px; gap: 16px; }
.brand { display: flex; align-items: center; gap: 10px; }
.brand-mark { width: 32px; height: 32px; border-radius: 8px; background: var(--accent); color: #06131c; font-weight: 800; display: grid; place-items: center; font-family: var(--mono); }
.brand-name { font-weight: 700; font-size: 16px; letter-spacing: 0.02em; }
.brand-sub { font-size: 11px; color: var(--muted); font-family: var(--mono); }
.nav { display: flex; flex-direction: column; gap: 4px; flex: 1; }
.nav-btn { text-align: left; background: transparent; color: var(--muted); border: 1px solid transparent; padding: 9px 12px; border-radius: 7px; cursor: pointer; font-size: 13px; display: flex; justify-content: space-between; align-items: center; }
.nav-btn:hover { background: var(--panel-2); color: var(--text); }
.nav-btn.active { background: var(--panel-2); color: var(--text); border-color: var(--border); }
.badge { background: var(--panel); border: 1px solid var(--border); padding: 1px 7px; border-radius: 99px; font-size: 11px; font-family: var(--mono); }
.badge.warn { background: #3b2a08; color: var(--warn); border-color: #6b4b0c; }
.sidebar-footer { display: flex; flex-direction: column; gap: 8px; }
.status-line { font-size: 11px; color: var(--muted); font-family: var(--mono); }
.main { overflow: auto; padding: 24px 28px; display: flex; flex-direction: column; gap: 18px; }
h1, h2, h3 { margin: 0 0 8px 0; font-weight: 600; }
h1 { font-size: 20px; }
h2 { font-size: 15px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
.metric { font-size: 22px; font-weight: 700; font-family: var(--mono); margin-top: 4px; }
.muted { color: var(--muted); font-size: 12px; }
.pill { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 11px; font-family: var(--mono); }
.pill.ok { background: #0d3326; color: var(--ok); }
.pill.warn { background: #3b2a08; color: var(--warn); }
.pill.err { background: #3b1214; color: var(--err); }
.btn { background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 8px 12px; cursor: pointer; font-size: 13px; }
.btn:hover { border-color: var(--accent); }
.btn.primary { background: var(--accent); color: #051520; border-color: var(--accent); font-weight: 600; }
.split { display: grid; grid-template-columns: 280px 1fr; gap: 16px; min-height: 70vh; }
.list { display: flex; flex-direction: column; gap: 4px; max-height: 75vh; overflow: auto; }
.list-item { text-align: left; background: var(--panel); border: 1px solid var(--border); color: var(--text); padding: 8px 10px; border-radius: 6px; cursor: pointer; font-family: var(--mono); font-size: 12px; }
.list-item.active { border-color: var(--accent); background: var(--panel-2); }
.editor { width: 100%; min-height: 460px; background: #0a0c10; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 12px; font-family: var(--mono); font-size: 12.5px; line-height: 1.5; resize: vertical; }
.pre { background: #0a0c10; border: 1px solid var(--border); border-radius: 8px; padding: 12px; font-family: var(--mono); font-size: 12px; overflow: auto; white-space: pre-wrap; margin: 0; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.input { flex: 1; background: #0a0c10; color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 8px 10px; font-size: 13px; }
.diff-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px; }
.toast { position: fixed; right: 20px; bottom: 20px; background: var(--panel-2); border: 1px solid var(--accent); color: var(--text); padding: 10px 14px; border-radius: 8px; font-size: 13px; }
@media (max-width: 820px) {
  .shell { grid-template-columns: 1fr; }
  .split, .diff-grid { grid-template-columns: 1fr; }
}
`;

export const APP_JS = `const state = {
  view: 'overview',
  csrfToken: '',
  overview: null,
  library: [],
  activeDocPath: null,
  activeDocContent: '',
  lens: null,
  activeLensPath: null,
  conflicts: [],
};

const mainEl = document.getElementById('main-view');
const metaEl = document.getElementById('vault-meta');
const badgeEl = document.getElementById('conflict-badge');
const statusEl = document.getElementById('live-status');
const toastEl = document.getElementById('toast');

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { toastEl.hidden = true; }, 2800);
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.csrfToken) headers['X-Korsa-Token'] = state.csrfToken;
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

function withToast(fn) {
  return async () => {
    try { await fn(); } catch (e) { showToast(e.message); }
  };
}

async function loadOverview() {
  const data = await api('/api/overview');
  state.csrfToken = data.csrfToken;
  state.overview = data;
  metaEl.textContent = data.project + ' · ' + data.syncMode;
  badgeEl.textContent = String(data.conflictsCount);
  badgeEl.className = data.conflictsCount > 0 ? 'badge warn' : 'badge';
}

function renderOverview() {
  const o = state.overview;
  if (!o) return;
  const m = o.budget.metrics;
  const l = o.budget.limits;
  const cards = el('div', { class: 'grid' }, [
    el('div', { class: 'card' }, [
      el('div', { class: 'muted', text: 'AGENTS.md (Layer 0)' }),
      el('div', { class: 'metric', text: m.rootAgentsLines + 'L / ' + m.rootAgentsBytes + 'B' }),
      el('div', { class: 'muted', text: 'Hard cap: ' + l.agentsMdMaxLines + 'L / ' + l.agentsMdMaxBytes + 'B' }),
    ]),
    el('div', { class: 'card' }, [
      el('div', { class: 'muted', text: 'Codex Chain' }),
      el('div', { class: 'metric', text: m.codexTotalChainBytes + ' B' }),
      el('div', { class: 'muted', text: 'Cap: ' + l.codexMaxChainBytes + ' B' }),
    ]),
    el('div', { class: 'card' }, [
      el('div', { class: 'muted', text: 'Antigravity Tokens' }),
      el('div', { class: 'metric', text: String(m.antigravityAggregateTokens) }),
      el('div', { class: 'muted', text: 'Effective cap: ' + l.antigravityEffectiveTokens }),
    ]),
    el('div', { class: 'card' }, [
      el('div', { class: 'muted', text: 'Workspace Drift' }),
      el('div', { class: 'metric' }, [
        el('span', { class: 'pill ' + (o.drift.ok ? 'ok' : 'warn'), text: o.drift.ok ? 'IN SYNC' : 'DRIFT DETECTED' }),
      ]),
      el('div', { class: 'muted', text: o.targets.join(', ') }),
    ]),
  ]);

  const diagCard = el('div', { class: 'card' }, [
    el('h2', { text: 'Diagnostics (' + o.diagnostics.length + ')' }),
    ...(o.diagnostics.length === 0
      ? [el('div', { class: 'muted', text: 'All checks passed cleanly.' })]
      : o.diagnostics.map((d) =>
          el('div', { class: 'row row-tight' }, [
            el('span', { class: 'pill ' + (d.severity === 'error' ? 'err' : d.severity === 'warn' ? 'warn' : 'ok'), text: d.severity.toUpperCase() }),
            el('strong', { text: d.code }),
            el('span', { class: 'muted', text: d.message }),
          ]),
        )),
  ]);

  mainEl.replaceChildren(el('h1', { text: 'Vault Overview · ' + o.vaultId }), cards, diagCard);
}

async function renderLibrary() {
  const data = await api('/api/library');
  state.library = data.files;
  if (!state.activeDocPath && state.library.length > 0) {
    state.activeDocPath = state.library[0].relPath;
  }
  if (state.activeDocPath) {
    try {
      const doc = await api('/api/doc?path=' + encodeURIComponent(state.activeDocPath));
      state.activeDocContent = doc.content;
    } catch (e) {
      // Binary or deleted files must not lock the user out of the file list.
      state.activeDocPath = null;
      state.activeDocContent = '';
      showToast(e.message);
    }
  }

  const list = el('div', { class: 'list' }, state.library.map((f) =>
    el('button', {
      class: 'list-item' + (f.relPath === state.activeDocPath ? ' active' : ''),
      text: f.relPath,
      onclick: () => { state.activeDocPath = f.relPath; renderView(); },
    }),
  ));

  const textarea = el('textarea', { class: 'editor' });
  textarea.value = state.activeDocContent;

  const editorPane = el('div', { class: 'card' }, [
    el('div', { class: 'row row-between mb-10' }, [
      el('strong', { text: state.activeDocPath || 'Select a file' }),
      el('button', {
        class: 'btn primary',
        text: 'Save Plane A File',
        ...(state.activeDocPath ? {} : { disabled: '' }),
        onclick: async () => {
          try {
            await api('/api/doc', { method: 'PUT', body: JSON.stringify({ path: state.activeDocPath, content: textarea.value }) });
            showToast('Saved ' + state.activeDocPath);
          } catch (e) {
            showToast('Save failed: ' + e.message);
          }
        },
      }),
    ]),
    textarea,
  ]);

  mainEl.replaceChildren(el('h1', { text: 'Plane A Canonical Library' }), el('div', { class: 'split' }, [list, editorPane]));
}

function renderRecall() {
  const input = el('input', { class: 'input', placeholder: 'Query topics, ADRs, working handoffs, recall logs...' });
  const results = el('div', { class: 'list' });
  const runSearch = withToast(async () => {
    const q = input.value.trim();
    if (!q) return;
    const data = await api('/api/recall?q=' + encodeURIComponent(q));
    results.replaceChildren(
      ...(data.hits.length === 0
        ? [el('div', { class: 'muted', text: 'No matching memory entries.' })]
        : data.hits.map((h) =>
            el('div', { class: 'card' }, [
              el('div', { class: 'row' }, [
                el('span', { class: 'pill ok', text: h.kind }),
                el('strong', { text: h.ref }),
                el('span', { class: 'muted', text: 'score ' + h.score.toFixed(2) }),
              ]),
              el('pre', { class: 'pre mt-8', text: h.text }),
            ]),
          )),
    );
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });
  mainEl.replaceChildren(
    el('h1', { text: 'BM25 Memory Recall' }),
    el('div', { class: 'row' }, [input, el('button', { class: 'btn primary', text: 'Search', onclick: runSearch })]),
    results,
  );
}

async function renderLens() {
  const data = await api('/api/lens');
  state.lens = data;
  if (!state.activeLensPath && data.writes.length > 0) state.activeLensPath = data.writes[0].path;
  const active = data.writes.find((w) => w.path === state.activeLensPath) || data.writes[0];

  const list = el('div', { class: 'list' }, data.writes.map((w) =>
    el('button', {
      class: 'list-item' + (w.path === state.activeLensPath ? ' active' : ''),
      text: '[' + w.harness + '] ' + w.path,
      onclick: () => { state.activeLensPath = w.path; renderView(); },
    }),
  ));

  const preview = el('div', { class: 'card' }, active
    ? [
        el('div', { class: 'row mb-10' }, [
          el('strong', { text: active.path }),
          el('span', { class: 'pill ok', text: active.harness }),
          el('span', { class: 'muted', text: active.lines + 'L · ' + active.bytes + 'B · ~' + active.tokens + ' tok' }),
        ]),
        el('pre', { class: 'pre', text: active.content }),
      ]
    : [el('div', { class: 'muted', text: 'No compiled projections.' })]);

  mainEl.replaceChildren(el('h1', { text: 'Harness Lens (Plane C Projections)' }), el('div', { class: 'split' }, [list, preview]));
}

async function renderConflicts() {
  const data = await api('/api/conflicts');
  state.conflicts = data.conflicts;
  const body = data.conflicts.length === 0
    ? [el('div', { class: 'card' }, [el('div', { class: 'muted', text: 'No queued Drive sync conflicts. Everything is clean.' })])]
    : data.conflicts.map((c) =>
        el('div', { class: 'card' }, [
          el('div', { class: 'row row-between' }, [
            el('strong', { text: c.relPath }),
            el('div', { class: 'row' }, [
              el('button', {
                class: 'btn',
                text: 'Keep Local',
                onclick: withToast(async () => {
                  await api('/api/conflicts/resolve', { method: 'POST', body: JSON.stringify({ relPath: c.relPath, keep: 'local' }) });
                  showToast('Resolved ' + c.relPath + ' (kept local)');
                  await loadOverview();
                  renderView();
                }),
              }),
              el('button', {
                class: 'btn primary',
                text: 'Keep Remote',
                onclick: withToast(async () => {
                  await api('/api/conflicts/resolve', { method: 'POST', body: JSON.stringify({ relPath: c.relPath, keep: 'remote' }) });
                  showToast('Resolved ' + c.relPath + ' (kept remote)');
                  await loadOverview();
                  renderView();
                }),
              }),
            ]),
          ]),
          el('div', { class: 'diff-grid' }, [
            el('div', {}, [el('div', { class: 'muted', text: 'Local' }), el('pre', { class: 'pre', text: c.localPreview })]),
            el('div', {}, [el('div', { class: 'muted', text: 'Remote' }), el('pre', { class: 'pre', text: c.remotePreview })]),
          ]),
        ]),
      );
  mainEl.replaceChildren(el('h1', { text: 'Cloud Status & Conflict Resolver' }), ...body);
}

async function renderView() {
  try {
    if (state.view === 'overview') { await loadOverview(); renderOverview(); }
    else if (state.view === 'library') await renderLibrary();
    else if (state.view === 'recall') renderRecall();
    else if (state.view === 'lens') await renderLens();
    else if (state.view === 'conflicts') await renderConflicts();
  } catch (e) {
    mainEl.replaceChildren(el('div', { class: 'card' }, [el('strong', { text: 'Error: ' + e.message })]));
  }
}

document.getElementById('nav').addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-btn');
  if (!btn) return;
  for (const b of document.querySelectorAll('.nav-btn')) {
    b.classList.remove('active');
    b.removeAttribute('aria-current');
  }
  btn.classList.add('active');
  btn.setAttribute('aria-current', 'page');
  state.view = btn.dataset.view;
  renderView().then(() => mainEl.focus());
});

document.getElementById('btn-sync').addEventListener('click', async () => {
  try {
    const res = await api('/api/sync', { method: 'POST', body: '{}' });
    showToast('Synced: ' + res.written.length + ' written, ' + res.skipped.length + ' unchanged');
    await loadOverview();
    renderView();
  } catch (e) {
    showToast('Sync error: ' + e.message);
  }
});

const es = new EventSource('/api/events');
es.onopen = () => { statusEl.textContent = 'SSE live on 127.0.0.1'; };
es.onmessage = async () => { await loadOverview(); if (state.view === 'overview') renderOverview(); };
es.onerror = () => { statusEl.textContent = 'SSE reconnecting...'; };

await loadOverview();
renderView();
`;
