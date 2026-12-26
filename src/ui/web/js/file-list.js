import { h, icon } from './dom.js';
import { number, t } from './i18n.js';

/** Groups the user opened or closed. The others start as `closed` says. */
const toggled = new Map();
const filters = new Map();
const lastActive = new Map();

const wordsOf = (filter) => filter.toLowerCase().split(/\s+/).filter(Boolean);
const textOf = (item) => `${item.path} ${item.name}`.toLowerCase();
const isMatch = (text, words) => words.every((word) => text.includes(word));

/**
 * Filterable list of links in collapsible groups.
 * groups: [{ name, items: [{ path, name, dir, href, badge, badgeTone }], groups, closed }]
 * `hint` is the text in the empty filter, and `keys` the shortcut that reaches it.
 */
export function fileList({ id, label, groups, activePath, hint = t('list.filter'), keys }) {
  /** Every row and section, in the order they stand. */
  const rows = [];
  const sections = [];

  const build = (group, parent) => {
    const key = `${parent}/${group.name}`;
    const own = group.items.map((item) => {
      const row = h('li', {}, h('a', { href: item.href, 'aria-current': item.path === activePath ? 'true' : null },
        h('span', { class: 'file-name' }, item.name),
        item.dir && h('span', { class: 'file-dir' }, item.dir),
        item.badge && h('span', { class: `badge ${item.badgeTone ? `is-${item.badgeTone}` : ''}` }, item.badge)));
      rows.push({ row, item, text: textOf(item) });
      return { row, item };
    });
    // After the own rows, because `rows` keeps the order of the page.
    const inner = (group.groups ?? []).map((g) => build(g, key)).filter(Boolean);
    const all = [...own, ...inner.flatMap((g) => g.all)];
    if (all.length === 0) return null;
    const isOpen = () => toggled.get(key) ?? !group.closed;
    const element = h('details', {},
      h('summary', { onclick: () => toggled.set(key, !element.open) }, icon('chevron'), h('span', { class: 'group-name' }, group.name), h('span', { class: 'group-count' }, number(all.length))),
      own.length > 0 && h('ul', {}, own.map(({ row }) => row)), inner.map((g) => g.element));
    const section = { element, all, key, isOpen };
    sections.push(section);
    return section;
  };
  const tree = groups.map((group) => build(group, id)).filter(Boolean);

  const active = rows.find(({ item }) => item.path === activePath);
  if (active && activePath !== lastActive.get(id)) {
    // A file opened from another page must not stay hidden behind an old filter or in a closed group.
    if (!isMatch(active.text, wordsOf(filters.get(id) ?? ''))) filters.delete(id);
    for (const { all, key } of sections) if (all.some(({ item }) => item.path === activePath)) toggled.set(key, true);
  }
  lastActive.set(id, activePath);

  const count = h('p', { class: 'muted', role: 'status' });
  const apply = () => {
    const words = wordsOf(input.value);
    filters.set(id, input.value);
    for (const { row, text } of rows) row.hidden = !isMatch(text, words);
    for (const { element, all, isOpen } of sections) {
      element.hidden = all.every(({ row }) => row.hidden);
      // A match inside a closed group would be invisible, so a filter opens every group it touches.
      element.open = words.length > 0 || isOpen();
    }
    count.textContent = words.length ? t('list.count', { shown: rows.filter(({ row }) => !row.hidden).length, total: rows.length }) : '';
  };
  const input = h('input', { class: 'input', type: 'search', id: `${id}-filter`, name: 'filter', placeholder: hint, 'aria-label': label, 'aria-keyshortcuts': keys, autocomplete: 'off', spellcheck: 'false', oninput: apply, onkeydown: (event) => {
    // Enter opens the first match. While an input method composes a word, Enter belongs to it.
    if (event.key !== 'Enter' || event.isComposing || !input.value.trim()) return;
    rows.find(({ row }) => !row.hidden)?.row.querySelector('a').click();
  } });
  input.value = filters.get(id) ?? '';
  apply();

  return h('div', { class: 'file-list' }, input, count,
    h('nav', { class: 'file-groups', 'aria-label': label, 'data-scroll-key': id }, tree.map((s) => s.element)));
}

/** The name of a file, and the folder it is in. Every skill is a SKILL.md, so its folder names it. */
export function splitName(path) {
  const skill = /([^/]+)\/SKILL\.md$/.exec(path);
  if (skill) return { name: skill[1], dir: path };
  const cut = path.lastIndexOf('/') + 1;
  return { name: path.slice(cut), dir: path.slice(0, cut).replace(/\/$/, '') };
}
