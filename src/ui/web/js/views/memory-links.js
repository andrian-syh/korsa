import { get } from '../api.js';
import { empty, h, icon, pageHead, richText, svg } from '../dom.js';
import { groupBy, link } from '../format.js';
import { t } from '../i18n.js';
import { chosenProject } from '../project.js';

const PAGE = 'links';
/** Entries drawn on each side. People lose the thread in larger drawings, and the list below has them all. */
const MAX_DRAWN = 8;
const MAX_CHARS = 34;
/** The drawing in units of its view box: three columns of boxes, and lines between them. */
const BOX = { width: 280, height: 52, gap: 12 };
const COLUMNS = { in: 0, center: 340, out: 680 };
const WIDTH = 960;

/** Link to the page that shows what an entry connects to. */
export const linksTo = (ref) => link('memory', `${PAGE}/${ref}`);

/** The entry a route names, or null for another page. Without a name it is the project. */
export const refOf = (path) => (path === PAGE ? '' : path.startsWith(`${PAGE}/`) ? path.slice(PAGE.length + 1) : null);

export const loadLinks = (ref) =>
  get('/api/connections', { project: chosenProject(), ref }).catch((err) => {
    if (err.status === 404) return null;
    throw err;
  });

const short = (text) => {
  // A drawing has one font, so the marks around code would only take space.
  const plain = text.replaceAll('`', '');
  const chars = [...plain];
  return chars.length > MAX_CHARS ? `${chars.slice(0, MAX_CHARS - 1).join('')}…` : plain;
};

function box(node, x, y, note, isCenter) {
  const texts = [
    svg('text', { x: x + 16, y: y + 20, class: 'link-note' }, note),
    svg('text', { x: x + 16, y: y + 40, class: 'link-title' }, short(node.title)),
  ];
  return svg('g', { class: `link-box${isCenter ? ' is-center' : ''}`, onclick: isCenter ? null : () => { location.hash = linksTo(node.ref); } },
    svg('title', {}, node.title), svg('rect', { x, y, width: BOX.width, height: BOX.height, rx: 10 }), texts);
}

/** Entries that point here on the left, and those this one points to on the right. The list says the same, so a screen reader skips the drawing. */
function drawing({ center, connections }) {
  const side = (direction) => connections.filter((c) => c.direction === direction).slice(0, MAX_DRAWN);
  const sides = { in: side('in'), out: side('out') };
  const step = BOX.height + BOX.gap;
  const height = Math.max(sides.in.length, sides.out.length, 1) * step - BOX.gap + 4;
  const middle = height / 2;
  const topOf = (items) => middle - (items.length * step - BOX.gap) / 2;
  const parts = Object.entries(sides).flatMap(([direction, items]) => items.map(({ kind, node }, i) => {
    const y = topOf(items) + i * step;
    const [from, to] = direction === 'in' ? [COLUMNS.in + BOX.width, COLUMNS.center] : [COLUMNS.center + BOX.width, COLUMNS.out];
    const [y1, y2] = direction === 'in' ? [y + BOX.height / 2, middle] : [middle, y + BOX.height / 2];
    const bend = (from + to) / 2;
    return {
      line: svg('path', { class: 'link-line', d: `M${from} ${y1}C${bend} ${y1} ${bend} ${y2} ${to} ${y2}` }),
      box: box(node, COLUMNS[direction], y, t('links.note', { relation: t(`links.${kind}.${direction}`), kind: t(`links.kind.${node.kind}`) })),
    };
  }));
  return svg('svg', { class: 'link-map', viewBox: `0 0 ${WIDTH} ${height}`, 'aria-hidden': 'true' },
    parts.map((p) => p.line), box(center, COLUMNS.center, middle - BOX.height / 2, t(`links.kind.${center.kind}`), true), parts.map((p) => p.box));
}

/** Where a person reads or changes the entry itself. */
function openAction({ kind, ref, path }, topics) {
  if (!path) return null;
  const topic = (kind === 'topic' || kind === 'fact') && topics.find((x) => x.path === path);
  return h('a', { class: 'btn', href: topic ? link('memory', `topic/${topic.scope}/${topic.slug}`) : link('files', path), id: `open-${ref}` }, t(topic ? 'links.openTopic' : 'overview.openFile'));
}

export function renderLinks(found, { topics, project }) {
  const back = h('a', { class: 'up-link', href: link('memory') }, icon('back'), t('memory.back', { project }));
  if (!found) return h('div', {}, back, h('div', { class: 'card' }, empty(t('links.gone'), t('links.goneText'))));
  const { center, connections } = found;
  const groups = groupBy(connections, (c) => t(`links.${c.kind}.${c.direction}`));
  const hidden = ['in', 'out'].reduce((sum, d) => sum + Math.max(0, connections.filter((c) => c.direction === d).length - MAX_DRAWN), 0);
  return h('div', { class: 'links-page' }, back,
    pageHead(richText(center.title), t('links.text', { kind: t(`links.kind.${center.kind}`), count: connections.length }), h('div', { class: 'actions' }, openAction(center, topics))),
    connections.length === 0
      ? h('div', { class: 'card' }, empty(t('links.none'), t('links.noneText')))
      : h('div', { class: 'links-lists' }, h('div', { class: 'card link-card' }, drawing(found), hidden > 0 && h('p', { class: 'muted' }, t('links.more', { count: hidden }))),
        ...groups.map(([name, items]) => h('section', { class: 'card' }, h('h2', {}, t('list.group', { name, count: items.length })),
          h('ul', { class: 'rows' }, items.map(({ node, more }) => h('li', {}, h('div', { class: 'row-head' },
            h('div', { class: 'row-title' }, h('span', { class: 'badge' }, t(`links.kind.${node.kind}`)), h('a', { href: linksTo(node.ref) }, richText(node.title))),
            more > 0 && h('span', { class: 'muted' }, t('links.further', { count: more }))))))))));
}
