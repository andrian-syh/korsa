import { get } from '../api.js';
import { empty, h, notice, pageHead } from '../dom.js';
import { dateTime, link } from '../format.js';
import { errorText, t } from '../i18n.js';

const iconName = 'brain';
export { iconName as icon };

const DEBOUNCE_MS = 200;
const LIMIT = 20;

const find = (q) => (q ? get('/api/recall', { q, limit: LIMIT }) : Promise.resolve({ query: '', hits: [] }));

export const load = ({ params }) => find((params.get('q') ?? '').trim());

/** Wraps each query word found in the text in <mark>. */
function highlight(text, query) {
  const words = (query.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1);
  if (words.length === 0) return [text];
  return text.split(new RegExp(`(${words.join('|')})`, 'giu')).map((part, i) => (i % 2 ? h('mark', {}, part) : part));
}

function results({ query, hits }) {
  if (!query) return empty(t('memory.start'), t('memory.startText'));
  if (hits.length === 0) return empty(t('memory.none', { query }), t('memory.noneText'));
  return h('ul', { class: 'results' }, hits.map((hit) => h('li', { class: 'card' },
    h('div', { class: 'result-head' },
      h('span', { class: 'badge' }, t(`memory.kind.${hit.kind}`)),
      h('a', { href: link('files', hit.path) }, hit.path),
      hit.time && h('span', { class: 'muted' }, dateTime(hit.time))),
    h('p', { class: 'result-text' }, highlight(hit.text, query)))));
}

export function render(data) {
  const summary = h('p', { class: 'muted', role: 'status' });
  const list = h('div', {});
  let timer;
  let runId = 0;

  const paint = (found) => {
    const { query, hits } = found;
    summary.textContent = !query ? '' : t(hits.length === LIMIT ? 'memory.top' : 'memory.count', { count: hits.length });
    list.replaceChildren(results(found));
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
  const input = h('input', { class: 'input', type: 'search', id: 'query', name: 'q', autocomplete: 'off', spellcheck: 'false', oninput: () => {
    clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE_MS);
  } });
  input.value = data.query;
  paint(data);

  return h('div', {},
    pageHead(t('nav.memory'), t('memory.text')),
    h('search', {}, h('form', { class: 'search-form field', onsubmit: (event) => { event.preventDefault(); run(); } },
      h('label', { for: 'query' }, t('memory.query')), input)),
    summary, list);
}
