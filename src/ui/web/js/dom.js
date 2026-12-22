// DOM helpers shared by every view. Text always goes in as text nodes, never as HTML.

const SVG = 'http://www.w3.org/2000/svg';

/** h('a', { href, class, onclick }, 'text', node, ...). Empty children (null, false) are skipped. */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `/icons.svg#${name}`);
  svg.append(use);
  return svg;
}

/** Turns `code` spans in a message from the server into <code> elements. */
export const richText = (text) =>
  text.split(/`([^`]+)`/).map((part, i) => (i % 2 ? h('code', {}, part) : part));

const TONE_ICON = { ok: 'circle-check', warn: 'triangle-alert', error: 'circle-x', info: 'info' };

export const status = (tone, label) => h('span', { class: `status is-${tone}` }, icon(TONE_ICON[tone]), label);

/** `content` is text or nodes, such as the result of rich(). */
export function notice(tone, content, ...actions) {
  return h('div', { class: `notice is-${tone}`, role: tone === 'error' ? 'alert' : null },
    icon(TONE_ICON[tone]), h('p', {}, content), ...actions);
}

export const empty = (title, text, ...actions) =>
  h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text), ...actions);

export const pageHead = (title, text, ...actions) =>
  h('div', { class: 'page-head' }, h('div', {}, h('h1', { tabindex: '-1' }, title), h('p', {}, text)), ...actions);

/** A button that stays disabled, with a progress label, until its action settles. */
export function actionButton(label, busyLabel, action, attrs = {}) {
  const button = h('button', { type: 'button', class: 'btn', ...attrs, onclick: async () => {
    button.disabled = true;
    button.textContent = busyLabel;
    try {
      await action();
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  } }, label);
  return button;
}

export function confirmAction({ title, body, confirmLabel, cancelLabel }) {
  const dialog = document.getElementById('confirm');
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-body').textContent = body;
  document.getElementById('confirm-ok').textContent = confirmLabel;
  document.getElementById('confirm-cancel').textContent = cancelLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}
