// Forms built from a list of fields. What the user typed is a draft, so a refresh or a visit to
// another page never loses it.

import { actionButton, h, icon, notice } from './dom.js';
import { dropDraft, getDraft, setDraft, TRANSIENT } from './drafts.js';
import { errorText, t } from './i18n.js';

/** Turns a title a person typed into a name korsa accepts. */
export const slugify = (text) =>
  text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-$/, '');

export const linesOf = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

function control(field, id, value) {
  const attrs = { id, name: field.name, class: 'input', required: !field.optional, 'aria-describedby': `${field.help ? `${id}-help ` : ''}${id}-error` };
  if (field.checks) {
    const chosen = new Set(linesOf(value));
    const list = h('div', { id, class: 'checks', role: 'group', tabindex: '0', 'aria-label': field.label, 'aria-describedby': attrs['aria-describedby'] }, field.checks.map((item) =>
      h('label', {}, h('input', { type: 'checkbox', value: item, checked: chosen.has(item) }), item)));
    // Reads like the other controls: the chosen items, one per line.
    Object.defineProperty(list, 'value', { get: () => [...list.querySelectorAll(':checked')].map((el) => el.value).join('\n') });
    return list;
  }
  if (field.options) {
    return h('select', attrs, field.options.map((o) => h('option', { value: o.value, selected: o.value === value }, o.label)));
  }
  if (field.multiline) {
    const area = h('textarea', { ...attrs, rows: 3 });
    area.value = value;
    return area;
  }
  const input = h('input', { ...attrs, type: field.secret ? 'password' : 'text', autocomplete: 'off', spellcheck: 'false' });
  input.value = value;
  return input;
}

/**
 * fields: [{ name, label, help, value, optional, secret, multiline, options: [{ value, label }], when(values) }]
 * A field with `slug` names a file, so it needs a letter or a number that korsa can use there.
 * A field with `checks: [text]` is a list to choose several from. A field with `when` is shown, and required, only while that returns true.
 * `base` is the hash the text starts from. A draft keeps the one it began with, and `submit` receives it.
 * `nested` leaves out the card, for a form that already stands in one. `submit` receives the values by name. When it fails, the text stays and the reason appears above it.
 */
export function form({ id, fields, label, cancel, submit, base, transient = false, nested = false }) {
  const key = `${transient ? TRANSIENT : 'form:'}${id}`;
  const draft = getDraft(key)?.text ?? {};
  const alerts = h('div', { class: 'form-alerts' });
  const controls = new Map();

  const rows = fields.map((field) => {
    const fieldId = `${id}-${field.name}`;
    const el = control(field, fieldId, draft[field.name] ?? field.value ?? (field.options ? field.options[0].value : ''));
    controls.set(field.name, el);
    const error = h('p', { class: 'control-result is-error', id: `${fieldId}-error` });
    const row = h('div', { class: 'control-row' },
      h(field.checks ? 'span' : 'label', { class: 'control-label', for: field.checks ? null : fieldId }, field.optional ? t('form.optional', { label: field.label }) : field.label),
      field.help && h('p', { class: 'muted', id: `${fieldId}-help` }, field.help),
      h('div', { class: 'control' }, field.options ? h('span', { class: 'select' }, el, icon('chevron')) : el, error));
    return { row, el, error, when: field.when, optional: field.optional, slug: field.slug };
  });
  const values = () => Object.fromEntries([...controls].map(([name, el]) => [name, el.value]));
  const adapt = () => {
    for (const { row, el, when } of rows) if (when) row.hidden = el.disabled = !when(values());
  };
  adapt();
  /** Marks each field that is empty or cannot name a file, and returns the first. With `fixedOnly` it can only take a mark away. */
  const check = (fixedOnly = false) => {
    let first;
    for (const { el, error, optional, slug } of rows) {
      const isEmpty = !optional && !el.disabled && el.value.trim() === '';
      const isWrong = isEmpty || (slug && !el.disabled && !slugify(el.value));
      if (isWrong && fixedOnly) continue;
      error.textContent = isEmpty ? t('form.required') : isWrong ? t('form.needsLatin') : '';
      // A group of checkboxes cannot carry aria-invalid; its description names the error.
      if (el.matches('.input')) el.setAttribute('aria-invalid', String(isWrong));
      if (isWrong) first ??= el;
    }
    return first;
  };

  const send = actionButton(label, t('common.saving'), async () => {
    alerts.replaceChildren();
    const missing = check();
    if (missing) return missing.focus();
    try {
      const sent = values();
      // Text typed while the request was running stays a draft on top of the saved version.
      const done = (savedBase) => {
        const now = getDraft(key)?.text;
        if (!now || JSON.stringify(now) === JSON.stringify(sent)) dropDraft(key);
        else setDraft(key, now, savedBase);
      };
      await submit(sent, done, getDraft(key)?.baseSha256 ?? base);
    } catch (err) {
      alerts.replaceChildren(notice('error', t('form.failed', { reason: errorText(err) })));
      alerts.scrollIntoView({ block: 'nearest' });
    }
  }, { class: 'btn btn-primary' });

  const element = h('form', { class: `${nested ? '' : 'card '}form control-rows`, novalidate: true, oninput: () => { adapt(); check(true); setDraft(key, values(), getDraft(key)?.baseSha256 ?? base); }, onsubmit: (event) => {
    event.preventDefault();
    send.click();
  } }, alerts, rows.map(({ row }) => row),
    h('div', { class: 'control-row form-actions' }, h('div', { class: 'control actions' }, send, cancel && h('a', { class: 'btn', href: cancel, onclick: () => dropDraft(key) }, t('common.cancel')))));
  return element;
}
