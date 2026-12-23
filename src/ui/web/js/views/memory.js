import { get, mutate } from '../api.js';
import { actionButton, empty, h, icon, notice, pageHead } from '../dom.js';
import { dateTime, link } from '../format.js';
import { errorText, t } from '../i18n.js';
import { renderForm, topicLink } from './memory-forms.js';

const DEBOUNCE_MS = 200;
const LIMIT = 20;

const find = (q) => (q ? get('/api/recall', { q, limit: LIMIT }) : Promise.resolve({ query: '', hits: [] }));

export async function load({ params }) {
  const [memory, found] = await Promise.all([get('/api/memory'), find((params.get('q') ?? '').trim())]);
  return { memory, found };
}

/** Wraps each query word found in the text in <mark>. */
function highlight(text, query) {
  const words = (query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).filter((w) => w.length > 1);
  if (words.length === 0) return [text];
  return text.split(new RegExp(`(${words.join('|')})`, 'giu')).map((part, i) => (i % 2 ? h('mark', {}, part) : part));
}

function results({ query, hits }, { topics }) {
  if (hits.length === 0) return empty(t('memory.none', { query }), t('memory.noneText'));
  return h('ul', { class: 'results' }, hits.map((hit) => {
    const topic = topics.find((x) => x.path === hit.path);
    return h('li', { class: 'card' },
      h('div', { class: 'result-head' },
        h('span', { class: 'badge' }, t(`memory.kind.${hit.kind}`)),
        h('a', { href: topic ? topicLink(topic) : link('files', hit.path) }, hit.path),
        hit.time && h('span', { class: 'muted' }, dateTime(hit.time))),
      h('p', { class: 'result-text' }, highlight(hit.text, query)));
  }));
}

const sharedBadge = (item) => item.scope === 'shared' && h('span', { class: 'badge' }, t('scope.sharedBadge'));

function section(title, action, rows, emptyText) {
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, title), h('a', { class: 'btn', href: action.href }, action.label)),
    rows.length ? h('ul', { class: 'rows' }, rows.map((row) => h('li', {}, row))) : h('p', { class: 'muted' }, emptyText));
}

function browse({ topics, decisions, handoffs, logs, device }) {
  const row = (title, meta, text) => [h('div', { class: 'row-head' }, h('div', { class: 'row-title' }, title), h('span', { class: 'muted' }, meta)), text && h('p', {}, text)];
  return h('div', { class: 'memory' },
    section(t('memory.topics'), { href: link('memory', 'new/fact'), label: t('memory.addFact') },
      topics.map((x) => row([h('a', { href: topicLink(x) }, x.title), sharedBadge(x)], t('memory.facts', { count: x.facts.length }))), t('memory.noTopics')),
    section(t('memory.decisions'), { href: link('memory', 'new/decision'), label: t('memory.addDecision') },
      decisions.map((d) => row([h('a', { href: link('files', d.path) }, d.title), sharedBadge(d)], d.date)), t('memory.noDecisions')),
    section(t('memory.handoffs'), { href: link('memory', 'new/handoff'), label: t('memory.editHandoff') },
      handoffs.map((w) => row(h('a', { href: link('files', w.path) }, t(w.device === device ? 'memory.thisDevice' : 'memory.otherDevice', { device: w.device })),
        t('memory.handoffMeta', { status: t(`memory.status.${w.status}`), time: dateTime(w.time) }), w.summary)), t('memory.noHandoffs')),
    section(t('memory.logs'), { href: link('memory', 'new/log'), label: t('memory.addLog') },
      logs.map((l) => row(h('span', { class: 'badge' }, t(`memory.log.${l.kind}`)), t('memory.logMeta', { device: l.device, time: dateTime(l.time) }), l.text)), t('memory.noLogs')));
}

function topicPage(topic, app) {
  const add = `${link('memory', 'new/fact')}?${new URLSearchParams({ topic: topic.slug, scope: topic.scope })}`;
  const tidy = async () => {
    try {
      const { removed } = await mutate('POST', '/api/memory/compact', { topic: topic.slug, scope: topic.scope });
      app.notify('ok', t('memory.tidied', { count: removed }));
    } catch (err) {
      app.notify('error', errorText(err));
    }
    await app.refresh();
  };
  return h('div', {},
    h('a', { class: 'up-link', href: link('memory') }, icon('back'), t('memory.back')),
    pageHead(topic.title, t('memory.topicMeta', { facts: t('memory.facts', { count: topic.facts.length }), scope: t(`scope.${topic.scope}`) }),
      h('div', { class: 'actions' },
        h('a', { class: 'btn', href: link('files', topic.path) }, t('memory.openFile')),
        h('a', { class: 'btn btn-primary', href: add }, t('memory.addFact')))),
    topic.replaced > 0 && notice('info', t('memory.replacedCount', { count: topic.replaced }), actionButton(t('memory.tidy'), t('common.saving'), tidy)),
    topic.facts.length === 0
      ? empty(t('memory.noFacts'), t('memory.noFactsText'))
      : h('ul', { class: 'card rows' }, topic.facts.map((f) => h('li', { class: 'row-action' },
        h('div', {}, h('p', {}, f.text), h('p', { class: 'muted' }, t('memory.factMeta', { by: f.by, time: dateTime(f.time) }))),
        h('div', { class: 'actions' },
          h('a', { class: 'btn', href: `${add}&replaces=${f.id}`, 'aria-label': t('memory.correctNamed', { text: f.text }) }, t('memory.correct')),
          h('a', { class: 'btn', href: `${link('memory', 'new/retract')}?${new URLSearchParams({ topic: topic.slug, scope: topic.scope, replaces: f.id })}`, 'aria-label': t('memory.retractNamed', { text: f.text }) }, t('memory.retract')))))));
}

function home({ memory, found: first }) {
  const summary = h('p', { class: 'muted', role: 'status' });
  const list = h('div', {});
  let timer;
  let runId = 0;

  const paint = (found) => {
    const { query, hits } = found;
    summary.textContent = !query ? '' : t(hits.length === LIMIT ? 'memory.top' : 'memory.count', { count: hits.length });
    list.replaceChildren(query ? results(found, memory) : browse(memory));
  };
  const run = async () => {
    clearTimeout(timer);
    const id = ++runId;
    const q = input.value.trim();
    history.replaceState(null, '', q ? `#/memory?${new URLSearchParams({ q })}` : '#/memory');
    try {
      const found = await find(q);
      // A slow answer to an older query must not replace a newer one.
      if (id === runId) paint(found);
    } catch (err) {
      if (id === runId) list.replaceChildren(notice('error', errorText(err)));
    }
  };
  const input = h('input', { class: 'input', type: 'search', id: 'query', 'data-keep': true, name: 'q', placeholder: t('memory.placeholder'), autocomplete: 'off', spellcheck: 'false', oninput: () => {
    clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE_MS);
  } });
  input.value = first.query;
  paint(first);

  return h('div', {},
    pageHead(t('nav.memory'), t('memory.text'), h('div', { class: 'actions' },
      h('a', { class: 'btn', href: `${link('files')}?view=export&scope=memory` }, t('files.export')),
      h('a', { class: 'btn', href: `${link('files')}?view=import` }, t('files.import')))),
    h('search', {}, h('form', { class: 'search-form field', onsubmit: (event) => { event.preventDefault(); run(); } },
      h('label', { for: 'query' }, t('memory.query')), input)),
    summary, list);
}

export function render(data, { path, params }, app) {
  const [page, name, slug] = path.split('/');
  if (page === 'new') {
    const view = renderForm(name, data.memory, params, app);
    if (view) return view;
  }
  if (page === 'topic') {
    const topic = data.memory.topics.find((x) => x.scope === name && x.slug === slug);
    return topic ? topicPage(topic, app) : h('div', { class: 'card' }, empty(t('memory.topicGone'), t('memory.topicGoneText'), h('a', { class: 'btn', href: link('memory') }, t('memory.back'))));
  }
  return home(data);
}
