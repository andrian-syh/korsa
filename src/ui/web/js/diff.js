import { h } from './dom.js';

const MAX_CELLS = 4_000_000;
const CONTEXT_LINES = 3;

/**
 * Line diff as [{ type: ' ' | '-' | '+', text }], or null when the changed region is too large.
 * shortcut: O(n*m) table over the changed region, replace with Myers if files pass about 2,000 changed lines.
 */
export function lineDiff(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n * m > MAX_CELLS) return null;

  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = a[start + i] === b[start + j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  const same = (text) => ({ type: ' ', text });
  const out = a.slice(0, start).map(same);
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      out.push(same(a[start + i++]));
      j++;
    } else if (j === m || (i < n && table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      out.push({ type: '-', text: a[start + i++] });
    } else {
      out.push({ type: '+', text: b[start + j++] });
    }
  }
  return out.concat(a.slice(endA).map(same));
}

/** Changed lines with a few lines around them. Each changed line keeps its +/- sign, never colour alone. */
export function renderDiff(before, after, label) {
  const lines = lineDiff(before, after);
  if (!lines) return h('p', { class: 'muted' }, 'The two versions differ too much to compare here.');
  const near = (index) =>
    lines.slice(Math.max(0, index - CONTEXT_LINES), index + CONTEXT_LINES + 1).some((l) => l.type !== ' ');

  const rows = [];
  let skipping = false;
  lines.forEach((line, index) => {
    if (near(index)) {
      const kind = { '-': ' diff-del', '+': ' diff-add', ' ': '' }[line.type];
      rows.push(h('span', { class: `diff-line${kind}` }, `${line.type} ${line.text}`));
      skipping = false;
    } else if (!skipping) {
      rows.push(h('span', { class: 'diff-line diff-gap' }, '…'));
      skipping = true;
    }
  });
  return h('pre', { class: 'diff', tabindex: '0', role: 'region', 'aria-label': label }, rows);
}
