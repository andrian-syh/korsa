// Names, numbers, and links the way a user reads them.

import { has, locale, number, t } from './i18n.js';
import { chosenProject } from './project.js';

/** Product names are not translated. */
const PRODUCTS = {
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
};

export const harnessName = (id) => PRODUCTS[id] ?? (has(`agent.${id}`) ? t(`agent.${id}`) : id);
export const modeName = (mode) => t(`mode.${mode}`);

/** Who wrote something, from `<agent>:<device>` or `sync:<provider>`. A name a person chose stays as it is. */
export function authorName(by) {
  const [agent, device] = by.split(':');
  if (!device) return by;
  return agent === 'sync' ? t('changes.bySync', { name: modeName(device) }) : t('changes.by', { agent: harnessName(agent), device });
}

export const bytes = (n) => (n < 1024 ? `${number(n)} B` : `${number(Math.round(n / 102.4) / 10)} KB`);

export const clock = (date = new Date()) => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Local date and time, or the raw text when it is not a date. */
export function dateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}

/** A day without a time, such as the date of a decision. */
export function day(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString(locale, { dateStyle: 'medium', timeZone: 'UTC' });
}

/** Groups in the order in which each first appears. */
export function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return [...groups];
}

export const listOf = (items) => new Intl.ListFormat(locale, { type: 'conjunction' }).format(items);

export const isVaultPath = (p) => p === 'korsa.yaml' || /^(core|projects|shared|skills)\//.test(p ?? '');

/** Hash link to a view, with an optional file path: link('files', 'core/profile.md'). A link to memory names its project. */
export function link(view, path = '', params = {}) {
  const query = new URLSearchParams(view === 'memory' && chosenProject() ? { project: chosenProject(), ...params } : params);
  return `#/${view}${path ? `/${path.split('/').map(encodeURIComponent).join('/')}` : ''}${query.size ? `?${query}` : ''}`;
}
