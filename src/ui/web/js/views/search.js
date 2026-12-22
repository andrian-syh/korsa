import { get } from '../api.js';
import { empty, h, notice, pageHead } from '../dom.js';
import { dateTime, link, plural } from '../format.js';

export const title = 'Search';
const iconName = 'search';
export { iconName as icon };

const DEBOUNCE_MS = 200;
const LIMIT = 20;
const KINDS = { topic: 'Topic', decision: 'Decision', working: 'Handoff', recall: 'Log' };

const find = (q) => (q ? get('/api/recall', { q, limit: LIMIT }) : Promise.resolve({ query: '', hits: [] }));

export const load = ({ params }) => find((params.get('q') ?? '').trim());

/** Wraps each query word found in the text in <mark>. */
function highlight(text, query) {
  const words = (query.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1);
  if (words.length === 0) return [text];
  return text.split(new RegExp(`(${words.join('|')})`, 'giu')).map((part, i) => (i % 2 ? h('mark', {}, part) : part));
}

function results({ query, hits }) {
  if (!query) return empty('Search what your agents remember', 'Finds topics, decisions, handoffs, and log entries in this project.');
  if (hits.length === 0) return empty(`Nothing matches “${query}”`, 'Try fewer or different words. Search matches whole words, not parts of them.');
  return h('ul', { class: 'results' }, hits.map((hit) => h('li', { class: 'card' },
    h('div', { class: 'result-head' },
      h('span', { class: 'badge' }, KINDS[hit.kind] ?? hit.kind),
      h('a', { href: link('files', hit.path) }, hit.path),
      hit.time && h('span', { class: 'muted' }, dateTime(hit.time))),
    h('p', { class: 'result-text' }, highlight(hit.text, query)))));
}

export function render(data, _route, _app) {
  const summary = h('p', { class: 'muted', role: 'status' });
  const list = h('div', {});
  let timer;
  let runId = 0;

  const paint = (found) => {
    const { query, hits } = found;
    summary.textContent = !query ? '' : hits.length === LIMIT ? `Top ${LIMIT} results` : plural(hits.length, 'result');
    list.replaceChildren(results(found));
  };
  const run = async () => {
    clearTimeout(timer);
    const id = ++runId;
    const q = input.value.trim();
    history.replaceState(null, '', q ? `#/search?${new URLSearchParams({ q })}` : '#/search');
    try {
      const found = await find(q);
      // A slow answer to an older query must not replace a newer one.
      if (id === runId) paint(found);
    } catch (err) {
      if (id === runId) list.replaceChildren(notice('error', err.message));
    }
  };
  const input = h('input', { class: 'input', type: 'search', id: 'query', name: 'q', autocomplete: 'off', spellcheck: 'false', oninput: () => {
    clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE_MS);
  } });
  input.value = data.query;
  paint(data);

  return h('div', {},
    pageHead('Search', 'Everything your agents have written down about this project.'),
    h('search', {}, h('form', { class: 'search-form field', onsubmit: (event) => { event.preventDefault(); run(); } },
      h('label', { for: 'query' }, 'Words to look for'), input)),
    summary, list);
}
