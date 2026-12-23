// Forms built from a list of fields. What the user typed is a draft, so a refresh or a visit to
// another page never loses it.

import { actionButton, h, icon, notice } from './dom.js';
import { dropDraft, getDraft, setDraft } from './drafts.js';
import { errorText, t } from './i18n.js';

/** Turns a title a person typed into a name korsa accepts. */
export const slugify = (text) =>
  text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-$/, '');

export const linesOf = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

function control(field, id, value) {
  const attrs = { id, name: field.name, class: 'input', required: !field.optional, 'aria-describedby': field.help ? `${id}-help` : null };
  if (field.options) {
    return h('select', attrs, field.options.map((o) => h('option', { value: o.value, selected: o.value === value }, o.label)));
  }
  if (field.multiline) {
    const area = h('textarea', { ...attrs, rows: 3 });
    area.value = value;
    return area;
  }
  const input = h('input', { ...attrs, type: 'text', autocomplete: 'off' });
  input.value = value;
  return input;
}

/**
 * fields: [{ name, label, help, value, optional, multiline, options: [{ value, label }], when(values) }]
 * A field with `when` is shown, and required, only while that returns true.
 * `submit` receives the values by name. When it fails, the text stays and the reason appears above it.
 */
export function form({ id, fields, label, cancel, submit }) {
  const key = `form:${id}`;
  const draft = getDraft(key)?.text ?? {};
  const alerts = h('div', {});
  const controls = new Map();

  const rows = fields.map((field) => {
    const fieldId = `${id}-${field.name}`;
    const el = control(field, fieldId, draft[field.name] ?? field.value ?? (field.options ? field.options[0].value : ''));
    controls.set(field.name, el);
    const row = h('div', { class: 'control-row' },
      h('label', { for: fieldId }, field.optional ? t('form.optional', { label: field.label }) : field.label),
      field.help && h('p', { class: 'muted', id: `${fieldId}-help` }, field.help),
      h('div', { class: 'control' }, field.options ? h('span', { class: 'select' }, el, icon('chevron')) : el));
    return { row, el, when: field.when };
  });
  const values = () => Object.fromEntries([...controls].map(([name, el]) => [name, el.value]));
  const adapt = () => {
    for (const { row, el, when } of rows) if (when) row.hidden = el.disabled = !when(values());
  };
  adapt();

  const send = actionButton(label, t('common.saving'), async () => {
    if (!element.reportValidity()) return;
    alerts.replaceChildren();
    try {
      const sent = values();
      await submit(sent, () => dropDraft(key));
    } catch (err) {
      alerts.replaceChildren(notice('error', t('form.failed', { reason: errorText(err) })));
      alerts.scrollIntoView({ block: 'nearest' });
    }
  }, { class: 'btn btn-primary' });

  const element = h('form', { class: 'card form control-rows', novalidate: true, oninput: () => { adapt(); setDraft(key, values()); }, onsubmit: (event) => {
    event.preventDefault();
    send.click();
  } }, alerts, rows.map(({ row }) => row),
    h('div', { class: 'control-row' }, h('div', { class: 'control actions' }, send, h('a', { class: 'btn', href: cancel, onclick: () => dropDraft(key) }, t('common.cancel')))));
  return element;
}
