import { h, icon } from './dom.js';
import { t } from './i18n.js';

const closedGroups = new Set();
const filters = new Map();
const lastActive = new Map();

/**
 * Filterable list of links in collapsible groups.
 * groups: [{ name, items: [{ path, name, dir, href, badge, badgeTone }] }]
 */
export function fileList({ id, label, groups, activePath }) {
  const rows = [];
  const sections = groups.filter((g) => g.items.length > 0).map((group) => {
    const items = group.items.map((item) => {
      const row = h('li', {}, h('a', { href: item.href, 'aria-current': item.path === activePath ? 'true' : null },
        h('span', { class: 'file-name' }, item.name),
        item.dir && h('span', { class: 'file-dir' }, item.dir),
        item.badge && h('span', { class: `badge ${item.badgeTone ? `is-${item.badgeTone}` : ''}` }, item.badge)));
      rows.push({ row, text: item.path.toLowerCase() });
      return row;
    });
    const key = `${id}:${group.name}`;
    const section = h('details', { open: !closedGroups.has(key) },
      h('summary', { onclick: () => (section.open ? closedGroups.add(key) : closedGroups.delete(key)) },
        icon('chevron'), t('list.group', { name: group.name, count: group.items.length })),
      h('ul', {}, items));
    return { section, items, key };
  });

  const count = h('p', { class: 'muted', role: 'status' });
  const apply = () => {
    const needle = input.value.trim().toLowerCase();
    filters.set(id, input.value);
    let shown = 0;
    for (const { row, text } of rows) {
      row.hidden = !text.includes(needle);
      if (!row.hidden) shown++;
    }
    for (const { section, items, key } of sections) {
      section.hidden = items.every((row) => row.hidden);
      // A match inside a closed group would be invisible, so a filter opens every group it touches.
      section.open = needle ? true : !closedGroups.has(key);
    }
    count.textContent = needle ? t('list.count', { shown, total: rows.length }) : '';
  };
  if (activePath && activePath !== lastActive.get(id)) {
    // A file opened from another page must not stay hidden behind an old filter or in a closed group.
    if (!activePath.toLowerCase().includes((filters.get(id) ?? '').trim().toLowerCase())) filters.delete(id);
    const holder = groups.find((g) => g.items.some((item) => item.path === activePath));
    if (holder) closedGroups.delete(`${id}:${holder.name}`);
  }
  lastActive.set(id, activePath);

  const input = h('input', { class: 'input', type: 'search', id: `${id}-filter`, name: 'filter', placeholder: t('list.filter'), 'aria-label': label, autocomplete: 'off', spellcheck: 'false', oninput: apply });
  input.value = filters.get(id) ?? '';
  apply();

  return h('div', { class: 'file-list' }, input, count,
    h('nav', { class: 'file-groups', 'aria-label': label, 'data-scroll-key': id }, sections.map((s) => s.section)));
}

export function splitName(path) {
  const cut = path.lastIndexOf('/') + 1;
  return { name: path.slice(cut), dir: path.slice(0, cut).replace(/\/$/, '') };
}
