import { h, richText, status } from '../dom.js';
import { clock, harnessName, isVaultPath, link, number, plural, syncName } from '../format.js';

export const title = 'Overview';
const iconName = 'layout-dashboard';
export { iconName as icon };

const VISIBLE_ISSUES = 5;
const NEAR_LIMIT = 0.8;

/** Size limits to show, each with the agent that enforces it. A row without its agent is left out. */
const METERS = [
  { label: 'AGENTS.md length', used: 'rootAgentsLines', limit: 'agentsMdMaxLines', unit: 'lines' },
  { label: 'AGENTS.md size', used: 'rootAgentsBytes', limit: 'agentsMdMaxBytes', unit: 'bytes' },
  { label: 'Codex instructions', used: 'codexTotalChainBytes', limit: 'codexMaxChainBytes', unit: 'bytes', target: 'codex' },
  { label: 'Codex skill list', used: 'canonicalSkillCatalogChars', limit: 'codexMaxSkillChars', unit: 'characters', target: 'codex' },
  { label: 'Antigravity always-on context', used: 'antigravityAggregateTokens', limit: 'antigravityEffectiveTokens', unit: 'tokens', target: 'antigravity' },
  { label: 'Claude Code agents', used: 'claudeAgentTokens', limit: 'claudeEffectiveAgentTokens', unit: 'tokens', target: 'claude-code' },
];

export const load = (_route, app) => app.overview();

/** The one thing to know first. The most serious condition wins. */
function verdict(o, app) {
  const errors = o.diagnostics.filter((d) => d.severity === 'error').length;
  const outdated = o.drift.modified.length + o.drift.missing.length;
  if (errors) {
    return { kind: 'errors', heading: ['Fix ', h('em', {}, plural(errors, 'error')), ' first'], text: 'Nothing can be synced until the errors below are resolved.' };
  }
  if (o.conflictsCount) {
    return {
      kind: 'conflicts',
      heading: [h('em', {}, plural(o.conflictsCount, 'file')), o.conflictsCount === 1 ? ' needs' : ' need', ' a decision'],
      text: 'The same file changed on this device and in Google Drive. Choose which version to keep.',
      action: h('a', { class: 'btn', href: link('conflicts') }, 'Review conflicts'),
    };
  }
  if (outdated) {
    return {
      kind: 'drift',
      heading: [h('em', {}, plural(outdated, 'agent file')), outdated === 1 ? ' is' : ' are', ' out of date'],
      text: 'Sync writes the current vault into the files your agents read.',
      action: app.syncButton('Sync agent files', {}),
    };
  }
  return { kind: 'ok', heading: ['Everything is ', h('em', {}, 'up to date')], text: 'Your agents read the current version of the vault.' };
}

const TONES = { error: ['error', 'Error'], warn: ['warn', 'Warning'], info: ['info', 'Note'] };

function issueRow({ severity, message, path, harness }) {
  const [tone, label] = TONES[severity];
  const where = [harness && harness !== 'core' && harnessName(harness), !isVaultPath(path) && path].filter(Boolean).join(' · ');
  return h('li', { class: 'issue' }, status(tone, label),
    h('div', {}, h('p', {}, richText(message)), where && h('p', { class: 'muted' }, where)),
    isVaultPath(path) && h('a', { href: link('files', path), 'aria-label': `Open ${path}` }, 'Open file'));
}

function issueList(items) {
  const rows = items.map(issueRow);
  const rest = rows.slice(VISIBLE_ISSUES);
  return [
    h('ul', { class: 'issues' }, rows.slice(0, VISIBLE_ISSUES)),
    rest.length > 0 && h('details', { class: 'disclosure' }, h('summary', {}, `Show ${rest.length} more`), h('ul', { class: 'issues' }, rest)),
  ];
}

function driftCard({ modified, missing }, app, withAction) {
  const row = (label, tone) => (path) => h('li', {}, h('span', { class: `badge ${tone}` }, label), h('span', { class: 'mono' }, path));
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Agent files to sync'), withAction && app.syncButton('Sync agent files', { class: 'btn' })),
    modified.length > 0 && h('p', {}, 'Sync replaces edits made directly in a generated file. To keep one, copy it into the vault first.'),
    h('details', { class: 'disclosure' },
      h('summary', {}, `Show ${plural(modified.length + missing.length, 'file')}`),
      h('ul', { class: 'drift', tabindex: '0', 'aria-label': 'Agent files to sync' }, modified.map(row('Changed', 'is-warn')), missing.map(row('New', '')))));
}

function meterRow({ label, unit, value, max }) {
  const ratio = value / max;
  const [tone, word] = ratio > 1 ? ['error', 'Over limit'] : ratio >= NEAR_LIMIT ? ['warn', 'Near limit'] : ['ok', 'Within limit'];
  // <meter> stops at max, so an exceeded limit gets a longer scale and still reads as red.
  const scale = Math.max(max, value);
  return h('li', { class: 'meter-row' },
    h('b', {}, label), h('span', { class: 'numbers' }, `${number(value)} of ${number(max)} ${unit}`),
    h('meter', { min: 0, max: scale, low: max * NEAR_LIMIT, high: ratio > 1 ? max * 0.999 : max, optimum: 0, value, 'aria-label': label }),
    status(tone, word), h('span', { class: 'muted numbers' }, `${Math.round(ratio * 100)}%`));
}

export function render(o, _route, app) {
  const top = verdict(o, app);
  const issues = ['error', 'warn'].flatMap((s) => o.diagnostics.filter((d) => d.severity === s));
  const notes = o.diagnostics.filter((d) => d.severity === 'info');
  const meters = METERS.filter((m) => !m.target || o.targets.includes(m.target))
    .map((m) => ({ ...m, value: o.budget.metrics[m.used] ?? 0, max: o.budget.limits[m.limit] ?? 0 }))
    .filter((m) => m.max > 0)
    .sort((a, b) => b.value / b.max - a.value / a.max);

  return h('div', { class: 'overview' },
    h('section', { class: 'hero' },
      h('div', {}, h('h1', { tabindex: '-1' }, top.heading), h('p', {}, top.text), h('p', { class: 'checked' }, `Checked at ${clock()}`)),
      top.action),
    o.conflictsCount > 0 && top.kind !== 'conflicts' && h('section', { class: 'card' },
      h('h2', {}, 'Sync conflicts'),
      h('p', {}, `${plural(o.conflictsCount, 'file')} changed on this device and in Google Drive. `, h('a', { href: link('conflicts') }, 'Review conflicts'))),
    issues.length > 0 && h('section', { class: 'card' }, h('h2', {}, `Needs attention (${issues.length})`), issueList(issues)),
    !o.drift.ok && driftCard(o.drift, app, top.kind === 'conflicts'),
    h('div', { class: 'overview-columns' },
      h('section', { class: 'card' }, h('h2', {}, 'Context size'), h('ul', { class: 'meters' }, meters.map(meterRow))),
      h('section', { class: 'card' }, h('h2', {}, 'Vault'),
        h('dl', { class: 'facts' },
          h('dt', {}, 'Name'), h('dd', {}, o.vaultName),
          h('dt', {}, 'Project'), h('dd', {}, o.project),
          h('dt', {}, 'Memory'), h('dd', {}, 'Always saved on this device'),
          h('dt', {}, 'Sync'), h('dd', {}, syncName(o.syncMode)),
          h('dt', {}, 'Agents'), h('dd', {}, o.targets.map(harnessName).join(', ')),
          h('dt', {}, 'ID'), h('dd', { class: 'mono' }, o.vaultId)))),
    notes.length > 0 && h('section', { class: 'card' }, h('h2', {}, `Notes (${notes.length})`), issueList(notes)));
}
