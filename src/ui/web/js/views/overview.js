import { get, mutate } from '../api.js';
import { actionButton, h, icon, richText, status, stemMotif } from '../dom.js';
import { clock, harnessName, isVaultPath, link, listOf, modeName } from '../format.js';
import { errorText, number, rich, t } from '../i18n.js';
import { autostart, plugins, targets } from './settings.js';

const VISIBLE_ISSUES = 5;
const NEAR_LIMIT = 0.8;
const RESTART_TRIES = 40;
const RESTART_PAUSE_MS = 500;

/** Size limits to show, each with the agent that enforces it. A row without its agent is left out. */
const METERS = [
  { name: 'agentsLines', used: 'rootAgentsLines', limit: 'agentsMdMaxLines', unit: 'lines' },
  { name: 'agentsBytes', used: 'rootAgentsBytes', limit: 'agentsMdMaxBytes', unit: 'bytes' },
  { name: 'codexChain', used: 'codexTotalChainBytes', limit: 'codexMaxChainBytes', unit: 'bytes', target: 'codex' },
  { name: 'codexSkills', used: 'canonicalSkillCatalogChars', limit: 'codexMaxSkillChars', unit: 'characters', target: 'codex' },
  { name: 'antigravity', used: 'antigravityAggregateTokens', limit: 'antigravityEffectiveTokens', unit: 'tokens', target: 'antigravity' },
  { name: 'claudeAgents', used: 'claudeAgentTokens', limit: 'claudeEffectiveAgentTokens', unit: 'tokens', target: 'claude-code' },
];

export async function load(_route, app) {
  const o = await app.overview();
  return o.guide ? { ...o, setup: await get('/api/settings') } : o;
}

/** The first steps, with the same controls as the Settings page. It stays until the user closes it. */
function guideCard({ settings, connectable, autostart: login }, app) {
  const close = async () => {
    try {
      await mutate('PUT', '/api/settings', { key: 'ui.guide', value: false });
    } catch (err) {
      app.notify('error', errorText(err));
    }
    await app.redraw();
    document.querySelector('h1')?.focus();
  };
  return h('section', { class: 'card control-rows' }, h('h2', {}, t('guide.title')), h('p', { class: 'muted card-note' }, t('guide.text')),
    targets(settings.find((s) => s.key === 'targets'), app),
    plugins(connectable, app),
    h('div', { class: 'control-row' }, h('span', { class: 'control-label' }, t('nav.sync')), h('p', { class: 'muted' }, t('guide.sync')),
      h('div', { class: 'control' }, h('a', { class: 'btn', href: link('sync') }, t('guide.syncAction')))),
    autostart(login, app),
    h('div', { class: 'control-row form-actions' }, h('div', { class: 'control' }, actionButton(t('guide.close'), t('common.busy'), close, { class: 'btn', id: 'guide-close' }))));
}

function updateCard({ from, to }, app) {
  const restart = async () => {
    try {
      await mutate('POST', '/api/restart', {});
    } catch (err) {
      app.notify('error', errorText(err));
      return;
    }
    for (let i = 0; i < RESTART_TRIES; i++) {
      await new Promise((resolve) => setTimeout(resolve, RESTART_PAUSE_MS));
      const { version } = await get('/api/session').catch(() => ({}));
      if (version && version !== from) return location.reload();
    }
    app.notify('error', rich('update.failed'));
  };
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, t('update.title', { version: to })), actionButton(t('update.action'), t('update.busy'), restart, { class: 'btn', id: 'restart' })),
    h('p', {}, t('update.text', { version: from })));
}

/** The one thing to know first. The most serious condition wins. */
function verdict(o, app) {
  const errors = o.diagnostics.filter((d) => d.severity === 'error').length;
  const outdated = o.drift.modified.length + o.drift.missing.length;
  if (errors) return { kind: 'errors', count: errors };
  if (o.conflictsCount) return { kind: 'conflicts', count: o.conflictsCount, action: h('a', { class: 'btn', href: link('sync') }, t('overview.conflictsAction')) };
  if (outdated) return { kind: 'drift', count: outdated, action: app.syncButton(undefined, {}) };
  return { kind: 'ok', count: 0 };
}

const TONES = { error: 'error', warn: 'warn', info: 'info' };

function issueRow({ severity, message, path, harness }) {
  const where = [harness && harness !== 'core' && harnessName(harness), !isVaultPath(path) && path].filter(Boolean).join(' · ');
  return h('li', { class: 'issue' }, status(TONES[severity], t(`severity.${severity}`)),
    h('div', {}, h('p', {}, richText(message)), where && h('p', { class: 'muted' }, where)),
    isVaultPath(path) && h('a', { href: link('files', path), 'aria-label': t('overview.openNamed', { path }) }, t('overview.openFile')));
}

function issueList(items) {
  const rows = items.map(issueRow);
  const rest = rows.slice(VISIBLE_ISSUES);
  return [
    h('ul', { class: 'issues' }, rows.slice(0, VISIBLE_ISSUES)),
    rest.length > 0 && h('details', { class: 'disclosure' }, h('summary', {}, icon('chevron'), t('overview.showMore', { count: rest.length })), h('ul', { class: 'issues' }, rest)),
  ];
}

function driftCard({ modified, missing }, app, withAction) {
  const row = (label, tone) => (path) => h('li', {}, h('span', { class: `badge ${tone}` }, label), h('span', { class: 'mono' }, path));
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, t('overview.driftCard')), withAction && app.syncButton(undefined, { class: 'btn' })),
    modified.length > 0 && h('p', {}, t('overview.driftWarning')),
    h('details', { class: 'disclosure' },
      h('summary', {}, icon('chevron'), t('overview.driftShow', { count: modified.length + missing.length })),
      h('ul', { class: 'drift', tabindex: '0', 'aria-label': t('overview.driftCard') },
        modified.map(row(t('badge.changed'), 'is-warn')), missing.map(row(t('badge.notWritten'), '')))));
}

function meterRow({ name, unit, value, max }) {
  const label = t(`meter.${name}`);
  const ratio = value / max;
  const [tone, word] = ratio > 1 ? ['error', 'over'] : ratio >= NEAR_LIMIT ? ['warn', 'near'] : ['ok', 'within'];
  // <meter> stops at max, so an exceeded limit gets a longer scale and still reads as red.
  return h('li', { class: 'meter-row' },
    h('div', { class: 'meter-line' }, h('b', {}, label), h('span', { class: 'numbers' }, `${number(Math.round(ratio * 100))}%`)),
    h('meter', { min: 0, max: Math.max(max, value), low: max * NEAR_LIMIT, high: ratio > 1 ? max * 0.999 : max, optimum: 0, value, 'aria-label': label }),
    h('div', { class: 'meter-line' }, status(tone, t(`meter.${word}`)), h('span', { class: 'muted numbers' }, t(`meter.${unit}`, { used: value, max }))));
}

/** What korsa puts into every session of each agent, before the first question. */
function sessionCard({ agents, memory }) {
  return h('section', { class: 'card' }, h('h2', {}, t('overview.session')), h('p', { class: 'muted card-note' }, t('overview.sessionHelp')),
    h('dl', { class: 'vault-facts' }, agents.map(({ harness, instructions, skills, tools }) => h('div', {}, h('dt', {}, harnessName(harness)),
      h('dd', {}, h('b', {}, t('overview.tokens', { count: instructions + skills + tools }))),
      h('dd', { class: 'muted' }, t('overview.sessionParts', { instructions, skills, tools }))))),
    h('p', { class: 'muted session-memory' }, t('overview.sessionMemory', { search: memory.perSearch, all: memory.all })));
}

export function render(o, _route, app) {
  const top = verdict(o, app);
  const issues = ['error', 'warn'].flatMap((s) => o.diagnostics.filter((d) => d.severity === s));
  const notes = o.diagnostics.filter((d) => d.severity === 'info');
  const meters = METERS.filter((m) => !m.target || o.targets.includes(m.target))
    .map((m) => ({ ...m, value: o.budget.metrics[m.used] ?? 0, max: o.budget.limits[m.limit] ?? 0 }))
    .filter((m) => m.max > 0)
    .sort((a, b) => b.value / b.max - a.value / a.max);
  const facts = {
    name: o.vaultName,
    project: o.project,
    memory: t('overview.memoryValue'),
    sync: modeName(o.syncMode),
    agents: listOf(o.targets.map(harnessName)),
  };

  return h('div', { class: 'overview' },
    h('section', { class: 'hero' },
      stemMotif('hero-motif'),
      h('div', {}, h('h1', { tabindex: '-1' }, rich(`overview.${top.kind}`, { count: top.count })),
        h('p', {}, t(`overview.${top.kind}Text`)), h('p', { class: 'checked' }, t('overview.checked', { time: clock() }))),
      top.action),
    o.update && updateCard(o.update, app),
    o.changesCount > 0 && h('section', { class: 'card card-head' }, h('p', {}, t('overview.changes', { count: o.changesCount })), h('a', { class: 'btn', href: link('changes') }, t('overview.changesAction'))),
    o.setup && guideCard(o.setup, app),
    o.conflictsCount > 0 && top.kind !== 'conflicts' && h('section', { class: 'card' },
      h('h2', {}, t('overview.conflictsCard')),
      h('p', {}, t('overview.conflictsCount', { count: o.conflictsCount }), ' ', h('a', { href: link('sync') }, t('overview.conflictsAction')))),
    issues.length > 0 && h('section', { class: 'card' }, h('h2', {}, t('overview.attention', { count: issues.length })), issueList(issues)),
    !o.drift.ok && driftCard(o.drift, app, top.kind === 'conflicts'),
    h('section', { class: 'card' }, h('h2', {}, t('overview.size')), h('p', { class: 'muted card-note' }, t('overview.sizeHelp')), h('ul', { class: 'meters' }, meters.map(meterRow))),
    o.session?.agents.length > 0 && sessionCard(o.session),
    h('section', { class: 'card' }, h('h2', {}, t('overview.vault')),
      h('dl', { class: 'vault-facts' },
        Object.entries(facts).map(([name, value]) => h('div', {}, h('dt', {}, t(`overview.${name}`)), h('dd', {}, value))),
        h('div', {}, h('dt', {}, t('overview.id')), h('dd', { class: 'mono' }, o.vaultId)))),
    notes.length > 0 && h('section', { class: 'card' }, h('h2', {}, t('overview.notes', { count: notes.length })), issueList(notes)));
}
