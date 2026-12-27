import { get, mutate } from '../api.js';
import { actionButton, empty, h, icon, metaLine, notice, pageHead, richText } from '../dom.js';
import { authorName, dateTime, day, link } from '../format.js';
import { errorText, t } from '../i18n.js';
import { chooseProject, chosenProject, projectSelect } from '../project.js';
import { renderForm, topicLink } from './memory-forms.js';
import { linksTo, loadLinks, refOf, renderLinks } from './memory-links.js';

const DEBOUNCE_MS = 200;
const LIMIT = 20;
/** Rows of a list before the rest folds away, so that one long list does not push the others off the page. */
const VISIBLE_ROWS = 10;

const find = (q) => (q ? get('/api/recall', { q, limit: LIMIT, project: chosenProject() }) : Promise.resolve({ query: '', hits: [] }));

export async function load({ path, params }) {
  if (params.get('project')) chooseProject(params.get('project'));
  const [memory, found] = await Promise.all([get('/api/memory', { project: chosenProject() }), find((params.get('q') ?? '').trim())]);
  // The server answers with the default when the project is gone.
  chooseProject(memory.project);
  const ref = refOf(path);
  return { memory, found, links: ref === null ? undefined : await loadLinks(ref) };
}

const supportsCustomHighlight = () =>
  typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';

export function clearHighlights() {
  if (supportsCustomHighlight()) CSS.highlights.delete('korsa-match');
}

const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const queryWords = (query) => (query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).filter((w) => w.length > 1);

function applyCustomHighlights(containers, query) {
  clearHighlights();
  const words = queryWords(query);
  if (!supportsCustomHighlight() || words.length === 0) return;
  const re = new RegExp(words.map(escapeRegExp).join('|'), 'giu');
  const ranges = [];
  for (const container of containers) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      re.lastIndex = 0;
      for (let m; (m = re.exec(text)) !== null; ) {
        const range = new Range();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        ranges.push(range);
        if (m[0].length === 0) re.lastIndex += 1;
      }
    }
  }
  if (ranges.length > 0) CSS.highlights.set('korsa-match', new Highlight(...ranges));
}

/** Fallback: wraps each query word found in the text in <mark> when CSS Custom Highlights are unsupported. */
function highlight(text, query) {
  const words = queryWords(query);
  const mark = (part) => part.split(new RegExp(`(${words.map(escapeRegExp).join('|')})`, 'giu')).map((piece, i) => (i % 2 ? h('mark', {}, piece) : piece));
  return richText(text, words.length > 0 ? mark : undefined);
}

function results({ query, hits }, { topics }) {
  if (hits.length === 0) {
    clearHighlights();
    return empty(t('memory.none', { query }), t('memory.noneText'));
  }
  const useCustom = supportsCustomHighlight();
  const ul = h('ul', { class: 'results' }, hits.map((hit) => {
    const topic = topics.find((x) => x.path === hit.path);
    return h('li', { class: 'card' },
      h('div', { class: 'result-head' },
        h('span', { class: 'badge' }, t(`memory.kind.${hit.kind}`)),
        h('a', { href: topic ? topicLink(topic) : link('files', hit.path) }, hit.path),
        hit.time && h('span', { class: 'muted' }, dateTime(hit.time))),
      h('p', { class: 'result-text' }, useCustom ? richText(hit.text) : highlight(hit.text, query)));
  }));
  if (useCustom) applyCustomHighlights(ul.querySelectorAll('.result-text'), query);
  return ul;
}

/** Leads to what an entry mentions and what mentions it. Without any there is nothing to follow. */
const linksLink = (ref, count) => count > 0 && h('a', { href: linksTo(ref) }, t('memory.links', { count }));

const sharedBadge = (item) => item.scope === 'shared' && h('span', { class: 'badge' }, t('scope.sharedBadge'));

function section(title, action, rows, emptyText) {
  const items = rows.map((row) => h('li', {}, row));
  const rest = items.slice(VISIBLE_ROWS);
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, title), h('a', { class: 'btn', href: action.href }, action.label)),
    items.length ? h('ul', { class: 'rows' }, items.slice(0, VISIBLE_ROWS)) : h('p', { class: 'muted' }, emptyText),
    rest.length > 0 && h('details', { class: 'disclosure' }, h('summary', {}, icon('chevron'), t('overview.showMore', { count: rest.length })), h('ul', { class: 'rows' }, rest)));
}

function browse({ topics, decisions, handoffs, logs, device }) {
  const row = (title, meta, text) => [h('div', { class: 'row-head' }, h('div', { class: 'row-title' }, title), metaLine(...[meta].flat())), text && h('p', {}, richText(text))];
  return h('div', { class: 'memory' },
    section(t('memory.topics'), { href: link('memory', 'new/fact'), label: t('memory.addFact') },
      topics.map((x) => row([h('a', { href: topicLink(x) }, x.title), sharedBadge(x)], t('memory.facts', { count: x.facts.length }))), t('memory.noTopics')),
    section(t('memory.decisions'), { href: link('memory', 'new/decision'), label: t('memory.addDecision') },
      decisions.map((d) => row([h('a', { href: link('files', d.path) }, d.title), sharedBadge(d), d.isReplaced && h('span', { class: 'badge' }, t('memory.replaced'))], [linksLink(`decision:${d.id}`, d.links), day(d.date)])), t('memory.noDecisions')),
    section(t('memory.handoffs'), { href: link('memory', 'new/handoff'), label: t('memory.editHandoff') },
      handoffs.map((w) => row(h('a', { href: link('files', w.path) }, t(w.device === device ? 'memory.thisDevice' : 'memory.otherDevice', { device: w.device })),
        t('memory.handoffMeta', { status: t(`memory.status.${w.status}`), time: dateTime(w.time) }), w.summary)), t('memory.noHandoffs')),
    section(t('memory.logs'), { href: link('memory', 'new/log'), label: t('memory.addLog') },
      logs.map((l) => row(h('span', { class: 'badge' }, t(`memory.log.${l.kind}`)), t('memory.logMeta', { device: l.device, time: dateTime(l.time) }), l.text)), t('memory.noLogs')));
}

function topicPage(topic, project, app) {
  const named = { topic: topic.slug, scope: topic.scope };
  const tidy = async () => {
    try {
      const { removed } = await mutate('POST', '/api/memory/compact', { project, ...named });
      app.notify('ok', t('memory.tidied', { count: removed }));
    } catch (err) {
      app.notify('error', errorText(err));
    }
    await app.refresh();
  };
  const indexBullets = async () => {
    try {
      const { normalized, duplicatesRemoved } = await mutate('POST', '/api/memory/normalize', { project, ...named });
      app.notify('ok', normalized > 0
        ? t('memory.indexed', { count: normalized })
        : t('memory.duplicatesDropped', { count: duplicatesRemoved }));
    } catch (err) {
      app.notify('error', errorText(err));
    }
    await app.refresh();
  };
  return h('div', {},
    h('a', { class: 'up-link', href: link('memory') }, icon('back'), t('memory.back', { project })),
    pageHead(topic.title, t('memory.topicMeta', { facts: t('memory.facts', { count: topic.facts.length }), scope: t(`scope.${topic.scope}`, { project }) }),
      h('div', { class: 'actions' },
        h('a', { class: 'btn', href: link('files', topic.path) }, t('memory.openFile')),
        h('a', { class: 'btn', href: linksTo(`topic:${topic.slug}`) }, t('memory.connections')),
        h('a', { class: 'btn btn-primary', href: link('memory', 'new/fact', named) }, t('memory.addFact')))),
    topic.unindexed > 0 && notice('warn', t('memory.unindexedCount', { count: topic.unindexed }), actionButton(t('memory.indexBullets'), t('common.saving'), indexBullets)),
    topic.replaced > 0 && notice('info', t('memory.replacedCount', { count: topic.replaced }), actionButton(t('memory.tidy'), t('common.saving'), tidy)),
    topic.facts.length === 0
      ? empty(t('memory.noFacts'), t('memory.noFactsText'))
      : h('ul', { class: 'card rows' }, topic.facts.map((f) => h('li', { class: 'row-action' },
        h('div', {}, h('p', {}, richText(f.text)), metaLine(authorName(f.by), dateTime(f.time), linksLink(`${topic.slug}#${f.id}`, f.links))),
        h('div', { class: 'actions' },
          h('a', { class: 'btn', href: link('memory', 'new/fact', { ...named, replaces: f.id }), 'aria-label': t('memory.correctNamed', { text: f.text }) }, t('memory.correct')),
          h('a', { class: 'btn', href: link('memory', 'new/retract', { ...named, replaces: f.id }), 'aria-label': t('memory.retractNamed', { text: f.text }) }, t('memory.retract')))))));
}

function home({ memory, found: first }, app) {
  const summary = h('p', { class: 'muted', role: 'status' });
  const list = h('div', {});
  let timer;
  let runId = 0;

  const paint = (found) => {
    const { query, hits } = found;
    if (!query) clearHighlights();
    summary.textContent = !query ? '' : t(hits.length === LIMIT ? 'memory.top' : 'memory.count', { count: hits.length });
    list.replaceChildren(query ? results(found, memory) : browse(memory));
  };
  const run = async () => {
    clearTimeout(timer);
    const id = ++runId;
    const q = input.value.trim();
    history.replaceState(null, '', link('memory', '', q ? { q } : {}));
    try {
      const found = await find(q);
      // A slow answer to an older query must not replace a newer one.
      if (id === runId) paint(found);
    } catch (err) {
      if (id === runId) list.replaceChildren(notice('error', errorText(err)));
    }
  };
  const input = h('input', { class: 'input', type: 'search', id: 'query', 'data-keep': true, name: 'q', 'aria-keyshortcuts': '/', placeholder: t('memory.placeholder'), autocomplete: 'off', spellcheck: 'false', oninput: () => {
    clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE_MS);
  } });
  input.value = first.query;
  const change = (name) => {
    clearTimeout(timer);
    const q = input.value.trim();
    app.go(link('memory', '', { ...(q ? { q } : {}), project: name }));
  };
  paint(first);

  return h('div', {},
    pageHead(t('nav.memory'), t('memory.text'), h('div', { class: 'actions' },
      h('a', { class: 'btn', href: link('memory', 'links') }, t('memory.connections')),
      h('a', { class: 'btn', href: `${link('files')}?view=export&scope=memory` }, t('files.export')),
      h('a', { class: 'btn', href: `${link('files')}?view=import` }, t('files.import')),
      h('a', { class: 'btn', href: link('memory', 'new/project') }, t('project.new')))),
    h('search', {}, h('form', { class: 'search-form', onsubmit: (event) => { event.preventDefault(); run(); } },
      memory.projects.length > 1 && h('div', { class: 'field' }, h('label', { for: 'memory-project' }, t('project.label')),
        projectSelect({ id: 'memory-project', projects: memory.projects, value: memory.project, onchoose: change })),
      h('div', { class: 'field' }, h('label', { for: 'query' }, t('memory.query')), input))),
    summary, list);
}

export function render(data, { path, params }, app) {
  const [page, name, slug] = path.split('/');
  if (page === 'new') {
    const view = renderForm(name, data.memory, params, app);
    if (view) return view;
  }
  if (data.links !== undefined) return renderLinks(data.links, data.memory);
  if (page === 'topic') {
    const topic = data.memory.topics.find((x) => x.scope === name && x.slug === slug);
    return topic ? topicPage(topic, data.memory.project, app) : h('div', { class: 'card' }, empty(t('memory.topicGone'), t('memory.topicGoneText'), h('a', { class: 'btn', href: link('memory') }, t('memory.back', { project: data.memory.project }))));
  }
  return home(data, app);
}
