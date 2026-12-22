import { get } from '../api.js';
import { empty, h, icon, pageHead } from '../dom.js';
import { fileList, splitName } from '../file-list.js';
import { bytes, harnessName, link } from '../format.js';
import { t } from '../i18n.js';

const iconName = 'bot';
export { iconName as icon };

export const load = () => get('/api/lens');

function groupByHarness(writes, drift) {
  const groups = new Map();
  for (const w of writes) {
    const name = harnessName(w.harness);
    if (!groups.has(name)) groups.set(name, []);
    const [badge, badgeTone] = drift.missing.includes(w.path) ? [t('badge.new')] : drift.modified.includes(w.path) ? [t('badge.changed'), 'warn'] : [];
    groups.get(name).push({ path: w.path, href: link('output', w.path), ...splitName(w.path), badge, badgeTone });
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, items]) => ({ name, items }));
}

function detail(path, file) {
  if (!path) return empty(t('files.choose'), t('output.chooseText'));
  const head = (meta) => h('div', { class: 'detail-head' }, h('div', {},
    h('a', { class: 'back-link', href: link('output') }, icon('arrow-left'), t('output.all')),
    h('h2', { tabindex: '-1', 'data-route-focus': true }, path), meta && h('p', { class: 'muted' }, meta)));
  if (!file) return [head(), empty(t('output.gone'), t('output.goneText'))];
  const meta = t('output.meta', { agent: harnessName(file.harness), lines: t('output.lines', { count: file.lines }), size: bytes(file.bytes), tokens: file.tokens });
  return [head(meta), file.content === null
    ? empty(t('output.binary'), t('output.binaryText'))
    : h('pre', { class: 'detail-body', tabindex: '0', role: 'region', 'aria-label': t('files.contents', { path }) }, file.content)];
}

export function render({ writes, drift }, { path }, app) {
  return h('div', {},
    pageHead(t('nav.output'), t('output.text'), !drift.ok && app.syncButton()),
    h('div', { class: `split ${path ? 'has-selection' : ''}` },
      fileList({ id: 'output', label: t('nav.output'), groups: groupByHarness(writes, drift), activePath: path }),
      h('section', { class: 'card detail', 'aria-label': t('files.selected') }, detail(path, writes.find((w) => w.path === path)))));
}
