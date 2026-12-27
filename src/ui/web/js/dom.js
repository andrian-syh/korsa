// DOM helpers shared by every view. Text always goes in as text nodes, never as HTML.

const SVG = 'http://www.w3.org/2000/svg';

/** h('a', { href, class, onclick }, 'text', node, ...). Empty children (null, false) are skipped. */
export const h = (tag, attrs, ...children) => build(document.createElement(tag), attrs, children);

/** The same for the elements of a drawing. */
export const svg = (tag, attrs, ...children) => build(document.createElementNS(SVG, tag), attrs, children);

function build(el, attrs = {}, children = []) {
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export const icon = (name) => svg('svg', { class: 'icon', 'aria-hidden': 'true' }, svg('use', { href: `/icons.svg#${name}` }));

/** Stem-and-nodes emblem repeating assets/logo.svg geometry using currentColor. */
export const stemMotif = (cls) => svg('svg', { class: cls, viewBox: '0 0 128 128', 'aria-hidden': 'true' },
  svg('path', { d: 'M44 64c22 0 18-28 40-28M44 64c22 0 18 28 40 28', fill: 'none', stroke: 'currentColor', 'stroke-width': '11', 'stroke-linecap': 'round' }),
  svg('path', { d: 'M40 34v60', fill: 'none', stroke: 'currentColor', 'stroke-width': '16', 'stroke-linecap': 'round' }),
  svg('circle', { cx: '88', cy: '36', r: '13', fill: 'currentColor' }),
  svg('circle', { cx: '88', cy: '92', r: '13', fill: 'currentColor' }));

/** Turns `code` spans in a message from the server into <code> elements. `mark` can change the text of each part. */
export const richText = (text, mark = (part) => [part]) =>
  text.split(/`([^`]+)`/).flatMap((part, i) => (i % 2 ? [h('code', {}, mark(part))] : mark(part)));

/** Details of an entry in one muted line. Empty ones are left out. */
export const metaLine = (...parts) => h('span', { class: 'muted meta' }, parts.filter(Boolean).map((part) => h('span', {}, part)));

/** A tone is ok, warn, error, or info, and has an icon of the same name. */
export const status = (tone, label, iconName = tone) => h('span', { class: `status is-${tone}` }, icon(iconName), label);

/** `content` is text or nodes, such as the result of rich(). */
export function notice(tone, content, ...actions) {
  return h('div', { class: `notice is-${tone}`, role: tone === 'error' ? 'alert' : null },
    icon(tone), h('p', {}, content), ...actions);
}

export const empty = (title, text, ...actions) =>
  h('div', { class: 'empty' }, stemMotif('empty-mark'), h('h2', {}, title), h('p', {}, text), ...actions);

export const pageHead = (title, text, ...actions) =>
  h('div', { class: 'page-head' }, h('div', {}, h('h1', { tabindex: '-1' }, title), h('p', {}, text)), ...actions);

/** A button that ignores clicks, with a progress label, until its action settles. It is never `disabled`, which would drop the focus. */
export function actionButton(label, busyLabel, action, attrs = {}) {
  const button = h('button', { type: 'button', class: 'btn', ...attrs, onclick: async () => {
    if (button.hasAttribute('aria-disabled')) return;
    const idleLabel = button.textContent;
    button.setAttribute('aria-disabled', 'true');
    button.textContent = busyLabel;
    try {
      await action();
    } finally {
      button.removeAttribute('aria-disabled');
      button.textContent = idleLabel;
    }
  } }, label);
  return button;
}

/** Runs the change of a checkbox, which ignores input until the page is drawn again. It is never `disabled`, which would drop the focus. */
export const onSwitch = (action) => async ({ target: box }) => {
  if (box.hasAttribute('aria-disabled')) {
    box.checked = !box.checked;
    return;
  }
  box.setAttribute('aria-disabled', 'true');
  await action(box);
};

/** Runs a change to the look of the whole page as one fade, where the browser can. */
export async function crossfade(update) {
  if (!document.startViewTransition) return update();
  const transition = document.startViewTransition(update);
  // A skipped fade, such as in a hidden tab, still runs the update.
  transition.ready.catch(() => {});
  await transition.updateCallbackDone;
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
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === 'ok';
      dialog.returnValue = '';
      resolve(confirmed);
    }, { once: true });
  });
}
