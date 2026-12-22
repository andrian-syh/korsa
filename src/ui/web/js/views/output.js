import { get } from '../api.js';
import { empty, h, icon, pageHead } from '../dom.js';
import { fileList, splitName } from '../file-list.js';
import { bytes, harnessName, link, number, plural } from '../format.js';

export const title = 'Agent files';
const iconName = 'bot';
export { iconName as icon };

export const load = () => get('/api/lens');

function groupByHarness(writes, drift) {
  const groups = new Map();
  for (const w of writes) {
    const name = harnessName(w.harness);
    if (!groups.has(name)) groups.set(name, []);
    const [badge, badgeTone] = drift.missing.includes(w.path) ? ['New'] : drift.modified.includes(w.path) ? ['Changed', 'warn'] : [];
    groups.get(name).push({ path: w.path, href: link('output', w.path), ...splitName(w.path), badge, badgeTone });
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, items]) => ({ name, items }));
}

function detail(path, file) {
  if (!path) return empty('Choose a file', 'Shows exactly what korsa writes for each agent. To change it, edit the vault under Files.');
  const head = (meta) => h('div', { class: 'detail-head' }, h('div', {},
    h('a', { class: 'back-link', href: link('output') }, icon('arrow-left'), 'All agent files'),
    h('h2', { tabindex: '-1', 'data-route-focus': true }, path), meta && h('p', { class: 'muted' }, meta)));
  if (!file) return [head(), empty('This file is no longer generated', 'It may have been removed from the vault or renamed.')];
  const meta = `${harnessName(file.harness)} · ${plural(file.lines, 'line')} · ${bytes(file.bytes)} · about ${number(file.tokens)} tokens`;
  return [head(meta), file.content === null
    ? empty('Binary file', 'It is copied as it is and has no text to show.')
    : h('pre', { class: 'detail-body', tabindex: '0', role: 'region', 'aria-label': `Contents of ${path}` }, file.content)];
}

export function render({ writes, drift }, { path }, app) {
  return h('div', {},
    pageHead('Agent files', 'What each agent reads, built from your vault.', !drift.ok && app.syncButton()),
    h('div', { class: `split ${path ? 'has-selection' : ''}` },
      fileList({ id: 'output', label: 'Agent files', groups: groupByHarness(writes, drift), activePath: path }),
      h('section', { class: 'card detail', 'aria-label': 'Selected file' }, detail(path, writes.find((w) => w.path === path)))));
}
