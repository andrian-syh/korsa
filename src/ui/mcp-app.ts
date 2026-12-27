// Self-contained SEP-1865 MCP App (`ui://korsa/inspector.html`) for Antigravity aux_pane & global sidebar.
// Zero external CDN dependencies, zero persistent browser storage (persists eagerly via app-only tools).

import { KORSA_VERSION } from '../core/version.js';

export const MCP_APP_URI = 'ui://korsa/inspector.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

export function renderMcpAppHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Korsa Inspector</title>
<style>
  /* The host's theme wins. The fallbacks match src/ui/web/css/tokens.css. */
  :root {
    --bg: var(--color-background-primary, #f9f8f6);
    --panel: var(--color-background-secondary, #ffffff);
    --border: var(--color-border-primary, #8a847c);
    --text: var(--color-text-primary, #171417);
    --muted: var(--color-text-secondary, #6b655d);
    --accent: var(--color-ring-primary, #2545ff);
    --ok: var(--color-text-success, #17693f);
    --warn: var(--color-text-warning, #8a5300);
    --err: var(--color-text-danger, #a8231b);
    --font: var(--font-sans, system-ui, -apple-system, Segoe UI, sans-serif);
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: var(--bg); color: var(--text); font-family: var(--font); font-size: 13px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .tabs { display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
  .tab, .btn { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 100px; padding: 6px 12px; cursor: pointer; font-size: 12px; transition: border-color 120ms ease-out; }
  .tab:hover, .btn:hover { border-color: var(--text); }
  .tab[aria-current], .btn.primary { border-color: var(--accent); font-weight: 600; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 12px 16px; margin-bottom: 8px; }
  .grid .card { margin-bottom: 0; }
  .files { display: flex; flex-wrap: wrap; gap: 8px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; margin-bottom: 8px; }
  .metric { font-family: var(--mono); font-size: 16px; font-weight: 700; margin-top: 2px; }
  .muted { color: var(--muted); font-size: 12px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .input { flex: 1; min-width: 140px; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 12px; font-size: 13px; }
  textarea { width: 100%; min-height: 220px; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; font-family: var(--mono); font-size: 12px; }
  pre { margin: 8px 0 0; padding: 8px 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; font-family: var(--mono); font-size: 12px; white-space: pre-wrap; overflow: auto; }
  /* A fade without movement, so it needs no reduced motion variant. */
  @keyframes enter { from { opacity: 0; } }
  #view > * { animation: enter 200ms ease-out; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 100px; font-family: var(--mono); font-size: 12px; border: 1px solid var(--border); }
  .ok { color: var(--ok); } .warn { color: var(--warn); } .err { color: var(--err); }
</style>
</head>
<body>
  <header>
    <div>
      <h1>Korsa Inspector</h1>
      <div class="muted" id="meta">Connecting to host...</div>
    </div>
    <div class="row">
      <button class="btn" id="btn-refresh">Refresh</button>
      <button class="btn primary" id="btn-sync">Sync</button>
    </div>
  </header>
  <nav class="tabs" id="tabs" aria-label="Inspector views">
    <button class="tab" data-tab="overview" aria-current="page">Overview</button>
    <button class="tab" data-tab="recall">Search</button>
    <button class="tab" data-tab="changes">Changes</button>
    <button class="tab" data-tab="links">Links</button>
    <button class="tab" data-tab="files">Files</button>
    <button class="tab" data-tab="conflicts">Conflicts</button>
  </nav>
  <main id="view"></main>
  <div class="muted" id="status" role="status" aria-live="polite"></div>

<script>
(() => {
  let reqId = 1;
  const pending = new Map();
  let hostCaps = {};
  let activeTab = 'overview';
  let overview = null;
  let activeDoc = null;
  let connectionRef = '';
  const docs = new Map();

  const viewEl = document.getElementById('view');
  const metaEl = document.getElementById('meta');
  const statusEl = document.getElementById('status');

  function applyHostContext(ctx) {
    if (!ctx) return;
    if (ctx.theme) document.documentElement.dataset.theme = ctx.theme;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        if (typeof v === 'string') document.documentElement.style.setProperty(k, v);
      }
    }
  }

  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = reqId++;
      pending.set(id, { resolve, reject });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params: params || {} }, '*');
    });
  }

  function notify(method, params) {
    window.parent.postMessage({ jsonrpc: '2.0', method, params: params || {} }, '*');
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    const msg = ev.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'RPC error'));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(msg.params);
    } else if (msg.method === 'ui/notifications/tool-result' && msg.params && msg.params.structuredContent) {
      overview = { ...overview, ...msg.params.structuredContent };
      render();
    }
  });

  async function callTool(name, args) {
    const res = await rpc('tools/call', { name, arguments: args || {} });
    if (res && res.isError) throw new Error((res.content && res.content[0] && res.content[0].text) || 'Tool failed');
    return (res && res.structuredContent) ? res.structuredContent : res;
  }

  function el(tag, cls, text, children) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    for (const c of (children || [])) n.appendChild(c);
    return n;
  }

  async function refreshOverview() {
    statusEl.textContent = 'Loading vault status...';
    overview = await callTool('korsa_app_overview', connectionRef ? { ref: connectionRef } : {});
    metaEl.textContent = overview.project + ' · ' + overview.syncMode + ' · ' + overview.vaultId;
    statusEl.textContent = '';
    render();
  }

  function switchTab(tab) {
    for (const t of document.querySelectorAll('.tab')) {
      if (t.dataset.tab === tab) t.setAttribute('aria-current', 'page');
      else t.removeAttribute('aria-current');
    }
    activeTab = tab;
    render();
  }

  async function openDoc(relPath) {
    try {
      if (docs.get(relPath)?.draft === undefined) docs.set(relPath, await callTool('korsa_app_doc_read', { path: relPath }));
      activeDoc = docs.get(relPath);
      switchTab('files');
    } catch (e) {
      statusEl.textContent = 'Read failed: ' + e.message;
    }
  }

  // Drop the Spotlighting tags on screen only; "Pin to Chat" keeps them for the model.
  const unwrap = (text) => text.split('\\n').slice(1, -1).join('\\n');

  async function pinToChat(label, text) {
    if (!hostCaps.updateModelContext) {
      statusEl.textContent = 'Pin to Chat is available in conversation side pane.';
      return;
    }
    await rpc('ui/update-model-context', {
      content: [{ type: 'text', text, _meta: { 'com.google.antigravity/ui': { label } } }],
    });
    statusEl.textContent = 'Pinned "' + label + '" to next chat message.';
  }

  async function openInAuxPane(fileUri) {
    try {
      const r = await rpc('com.google.antigravity/toggle-aux-pane', { tabType: 'fileView', uri: fileUri });
      if (r && r.isError) statusEl.textContent = 'Side-pane file preview unavailable on this view.';
    } catch {
      statusEl.textContent = 'Side-pane file preview unsupported on this host.';
    }
  }

  function renderOverview() {
    if (!overview) { viewEl.textContent = 'No overview data yet.'; return; }
    const m = overview.metrics || {};
    const grid = el('div', 'grid', null, [
      el('div', 'card', null, [el('div', 'muted', 'AGENTS.md'), el('div', 'metric', (m.rootAgentsLines || 0) + ' lines, ' + (m.rootAgentsBytes || 0) + ' B')]),
      el('div', 'card', null, [el('div', 'muted', 'Antigravity'), el('div', 'metric', (m.antigravityAggregateTokens || 0) + ' tokens')]),
      el('div', 'card', null, [el('div', 'muted', 'Agent files'), el('div', 'metric ' + (overview.driftOk ? 'ok' : overview.driftOk === null ? 'muted' : 'warn'), overview.driftOk ? 'Up to date' : overview.driftOk === null ? 'Not known here' : 'Out of date')]),
      el('div', 'card', null, [el('div', 'muted', 'Changes'), el('div', 'metric', String(overview.changesCount ?? '...'))]),
      el('div', 'card', null, [el('div', 'muted', 'Conflicts'), el('div', 'metric ' + ((overview.conflictsCount || 0) > 0 ? 'warn' : 'ok'), String(overview.conflictsCount || 0))]),
    ]);
    const diags = el('div', 'card', null, [
      el('div', 'muted', 'Diagnostics (' + (overview.diagnostics || []).length + ')'),
      ...((overview.diagnostics || []).length === 0
        ? [el('div', 'ok', 'All budget and lint checks passed.')]
        : overview.diagnostics.map((d) => el('div', '', '[' + d.severity + '] ' + d.code + ': ' + d.message))),
    ]);
    viewEl.replaceChildren(grid, diags);
  }

  function renderRecall() {
    const input = el('input', 'input');
    input.placeholder = 'Words to look for';
    input.setAttribute('aria-label', 'Search memory');
    const go = el('button', 'btn primary', 'Search');
    const results = el('div');
    const run = async () => {
      const q = input.value.trim();
      if (!q) return;
      statusEl.textContent = 'Searching...';
      let data;
      try {
        data = await callTool('korsa_app_recall', { query: q, limit: 6 });
      } catch (e) {
        statusEl.textContent = 'Search failed: ' + e.message;
        return;
      }
      statusEl.textContent = (data.count || 0) + ' hit(s)';
      const hits = data.hits || [];
      results.replaceChildren(
        ...(hits.length === 0
          ? [el('div', 'card muted', 'No matching memory entries.')]
          : hits.map((h) => {
              const pinBtn = el('button', 'btn', 'Pin to Chat');
              pinBtn.addEventListener('click', () => pinToChat(h.ref, h.text));
              const linkBtn = el('button', 'btn', 'Links');
              linkBtn.addEventListener('click', () => {
                connectionRef = h.ref;
                switchTab('links');
                refreshOverview().catch((e) => { statusEl.textContent = 'Links failed: ' + e.message; });
              });
              return el('div', 'card', null, [
                el('div', 'row', null, [el('span', 'pill', h.kind), el('strong', '', h.ref), pinBtn, linkBtn]),
                el('pre', '', unwrap(h.text)),
              ]);
            })),
      );
    };
    go.addEventListener('click', run);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    viewEl.replaceChildren(el('div', 'row', null, [input, go]), el('div', '', null, [results]));
  }

  function renderFiles() {
    const files = (overview && overview.files) || [];
    const list = el('div', 'card files');
    for (const f of files) {
      const b = el('button', 'btn', f.relPath);
      b.addEventListener('click', () => openDoc(f.relPath));
      list.appendChild(b);
    }
    if (!activeDoc) {
      viewEl.replaceChildren(list);
      return;
    }
    const ta = document.createElement('textarea');
    // Another tab or a refresh draws this again, so what was typed stays with the document.
    ta.value = activeDoc.draft ?? activeDoc.content ?? '';
    ta.addEventListener('input', () => { activeDoc.draft = ta.value === activeDoc.content ? undefined : ta.value; });
    ta.setAttribute('aria-label', 'Contents of ' + activeDoc.path);
    const saveBtn = el('button', 'btn primary', 'Save');
    saveBtn.addEventListener('click', async () => {
      try {
        const doc = activeDoc;
        const sent = ta.value;
        const saved = await callTool('korsa_app_doc_save', { path: doc.path, content: sent, baseSha256: doc.sha256 });
        doc.content = sent;
        doc.sha256 = saved.sha256;
        if (doc.draft === sent) delete doc.draft;
        await refreshOverview();
        statusEl.textContent = 'Saved ' + doc.path;
      } catch (e) {
        statusEl.textContent = 'Not saved. ' + e.message;
      }
    });
    const discardBtn = el('button', 'btn', 'Discard edits');
    discardBtn.addEventListener('click', async () => {
      try {
        const path = activeDoc.path;
        activeDoc = await callTool('korsa_app_doc_read', { path });
        docs.set(path, activeDoc);
        renderFiles();
      } catch (e) {
        statusEl.textContent = 'Read failed: ' + e.message;
      }
    });
    const openBtn = el('button', 'btn', 'Open File');
    openBtn.addEventListener('click', () => openInAuxPane(activeDoc.fileUri));
    const editor = el('div', 'card', null, [
      el('div', 'row', null, [el('strong', '', activeDoc.path), saveBtn, discardBtn, openBtn]),
      ta,
    ]);
    viewEl.replaceChildren(list, editor);
  }

  function renderConflicts() {
    const conflicts = (overview && overview.conflicts) || [];
    if (conflicts.length === 0) {
      viewEl.replaceChildren(el('div', 'card muted', 'No Drive sync conflicts queued.'));
      return;
    }
    const nodes = conflicts.map((c) => {
      const keepL = el('button', 'btn', 'Keep this device’s version');
      const keepR = el('button', 'btn', 'Use the Drive version');
      keepL.addEventListener('click', async () => {
        try {
          await callTool('korsa_app_conflict_resolve', { relPath: c.relPath, keep: 'local' });
          await refreshOverview();
        } catch (e) {
          statusEl.textContent = 'Resolve failed: ' + e.message;
        }
      });
      keepR.addEventListener('click', async () => {
        try {
          await callTool('korsa_app_conflict_resolve', { relPath: c.relPath, keep: 'remote' });
          await refreshOverview();
        } catch (e) {
          statusEl.textContent = 'Resolve failed: ' + e.message;
        }
      });
      return el('div', 'card', null, [
        el('div', 'row', null, [el('strong', '', c.relPath), keepL, keepR]),
        el('div', 'muted', c.reason),
      ]);
    });
    viewEl.replaceChildren(...nodes);
  }

  function renderChanges() {
    // The answer of korsa_inspector has no changes. They arrive with the first refresh.
    if (!overview || !overview.changes) {
      viewEl.replaceChildren(el('div', 'card muted', 'Loading changes...'));
      return;
    }
    const changes = overview.changes;
    if (changes.length === 0) {
      viewEl.replaceChildren(el('div', 'card muted', 'No changes since last check.'));
      return;
    }
    const header = el('div', 'card muted', (overview.changesCount || changes.length) + ' file(s) changed since last check');
    const nodes = changes.map((c) => {
      const children = [el('span', 'pill', c.state), el('strong', '', c.path)];
      if (c.state !== 'deleted') {
        const openBtn = el('button', 'btn', 'Open');
        openBtn.addEventListener('click', () => openDoc(c.path));
        children.push(openBtn);
      }
      const metaParts = [c.by ? 'by ' + c.by : 'edited locally', c.at ? c.at.slice(0, 19).replace('T', ' ') : '', c.entriesCount ? c.entriesCount + ' entries' : ''].filter(Boolean);
      return el('div', 'card', null, [
        el('div', 'row', null, children),
        el('div', 'muted', metaParts.join(' · ')),
      ]);
    });
    viewEl.replaceChildren(header, ...nodes);
  }

  function renderLinks() {
    const data = overview && overview.connections;
    if (!data || !data.center) {
      viewEl.replaceChildren(el('div', 'card muted', 'No connections loaded yet.'));
      return;
    }
    const rootRef = 'project:' + overview.project;
    const headRow = [el('span', 'pill', data.center.kind), el('strong', '', unwrap(data.center.title))];
    if (data.center.ref !== rootRef) {
      const rootBtn = el('button', 'btn', 'Project root');
      rootBtn.addEventListener('click', () => {
        connectionRef = '';
        refreshOverview().catch((e) => { statusEl.textContent = 'Links failed: ' + e.message; });
      });
      headRow.push(rootBtn);
    }
    if (data.center.path) {
      const openBtn = el('button', 'btn', 'Open');
      openBtn.addEventListener('click', () => openDoc(data.center.path));
      headRow.push(openBtn);
    }
    const centerCard = el('div', 'card', null, [
      el('div', 'row', null, headRow),
      el('div', 'muted', data.center.ref),
    ]);
    const listSection = (title, items) => {
      if (items.length === 0) return el('div', 'card muted', title + ': none');
      return el('div', 'card', null, [
        el('div', 'muted', title + ' (' + items.length + ')'),
        ...items.map((c) => {
          const focusBtn = el('button', 'btn', unwrap(c.node.title));
          focusBtn.addEventListener('click', () => {
            connectionRef = c.node.ref;
            refreshOverview().catch((e) => { statusEl.textContent = 'Links failed: ' + e.message; });
          });
          return el('div', 'row', null, [
            el('span', 'pill', c.kind),
            focusBtn,
            el('span', 'muted', c.node.kind + (c.more > 0 ? ' · +' + c.more : '')),
          ]);
        }),
      ]);
    };
    const incoming = (data.connections || []).filter((c) => c.direction === 'in');
    const outgoing = (data.connections || []).filter((c) => c.direction === 'out');
    viewEl.replaceChildren(centerCard, listSection('Incoming', incoming), listSection('Outgoing', outgoing));
  }

  function render() {
    if (activeTab === 'overview') renderOverview();
    else if (activeTab === 'recall') renderRecall();
    else if (activeTab === 'changes') renderChanges();
    else if (activeTab === 'links') renderLinks();
    else if (activeTab === 'files') renderFiles();
    else if (activeTab === 'conflicts') renderConflicts();
  }

  document.getElementById('tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });

  document.getElementById('btn-refresh').addEventListener('click', () => refreshOverview().catch((e) => { statusEl.textContent = 'Refresh failed: ' + e.message; }));
  document.getElementById('btn-sync').addEventListener('click', async () => {
    try {
      const res = await callTool('korsa_app_sync', {});
      statusEl.textContent = 'Synced: ' + (res.written ? res.written.length : 0) + ' written.';
      await refreshOverview();
    } catch (e) {
      statusEl.textContent = 'Sync failed: ' + e.message;
    }
  });

  (async () => {
    try {
      const init = await rpc('ui/initialize', {
        appInfo: { name: 'Korsa Inspector', version: '${KORSA_VERSION}' },
        appCapabilities: {},
        protocolVersion: '2026-01-26',
      });
      hostCaps = (init && init.hostCapabilities) || {};
      applyHostContext(init && init.hostContext);
      notify('ui/notifications/initialized', {});
      await refreshOverview();
    } catch (e) {
      statusEl.textContent = 'Host handshake failed: ' + e.message;
    }
  })();
})();
</script>
</body>
</html>
`;
}
