// Names and numbers the way a user reads them.

const HARNESS_NAMES = {
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  universal: 'All agents',
  shared: 'Shared',
};
const SYNC_NAMES = {
  local: 'This device only',
  gdrive: 'Google Drive',
  git: 'Git',
  hybrid: 'Google Drive and Git',
};

export const harnessName = (id) => HARNESS_NAMES[id] ?? id;
export const syncName = (mode) => SYNC_NAMES[mode] ?? mode;

export const number = (n) => n.toLocaleString('en-US');
export const plural = (n, one, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
export const bytes = (n) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

export const clock = (date = new Date()) => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Local date and time, or the raw text when it is not a date. */
export function dateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

export const isVaultPath = (p) => p === 'korsa.yaml' || /^(core|projects|shared|skills)\//.test(p ?? '');

/** Hash link to a view, with an optional file path: link('files', 'core/profile.md'). */
export const link = (view, path = '') =>
  `#/${view}${path ? `/${path.split('/').map(encodeURIComponent).join('/')}` : ''}`;
