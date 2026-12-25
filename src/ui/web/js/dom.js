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

/** A tone is ok, warn, error, or info, and has an icon of the same name. */
export const status = (tone, label, iconName = tone) => h('span', { class: `status is-${tone}` }, icon(iconName), label);

/** `content` is text or nodes, such as the result of rich(). */
export function notice(tone, content, ...actions) {
  return h('div', { class: `notice is-${tone}`, role: tone === 'error' ? 'alert' : null },
    icon(tone), h('p', {}, content), ...actions);
}

export const empty = (title, text, ...actions) =>
  h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text), ...actions);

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
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}
