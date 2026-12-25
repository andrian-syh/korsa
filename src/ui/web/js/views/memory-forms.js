// The forms behind "New" on the Memory page. Each entry of FORMS is one route: #/memory/new/<name>.

import { mutate } from '../api.js';
import { empty, h, icon, notice, pageHead } from '../dom.js';
import { form, linesOf, slugify } from '../form.js';
import { link } from '../format.js';
import { rich, t } from '../i18n.js';
import { chooseProject } from '../project.js';

export const topicLink = (topic) => link('memory', `topic/${topic.scope}/${topic.slug}`);

const NEW_TOPIC = 'new';

const scopeField = (project) => ({
  name: 'scope', label: t('scope.label'), options: ['project', 'shared'].map((value) => ({ value, label: t(`scope.${value}`, { project }) })),
});

/** An existing topic, or the name and scope of a new one. */
function topicFields(topics, project) {
  const isNew = ({ topic }) => topic === undefined || topic === NEW_TOPIC;
  const choices = topics.map((x) => ({ value: x.path, label: x.scope === 'shared' ? t('memory.sharedTopic', { title: x.title }) : x.title }));
  return [
    ...(topics.length ? [{ name: 'topic', label: t('memory.topic'), options: [{ value: '', label: t('memory.chooseTopic') }, ...choices, { value: NEW_TOPIC, label: t('memory.newTopic') }] }] : []),
    { name: 'title', label: t('memory.topicName'), help: t('memory.topicHelp'), when: isNew, slug: true },
    { ...scopeField(project), when: isNew },
  ];
}

/** The topic and the fact that a link to a form names. */
function named(topics, params) {
  const known = topics.find((x) => x.slug === params.get('topic') && x.scope === params.get('scope'));
  return { known, old: known?.facts.find((f) => f.id === params.get('replaces')) };
}

const factGone = (project) => empty(t('memory.factGone'), t('memory.factGoneText'), h('a', { class: 'btn', href: link('memory') }, t('memory.back', { project })));

function retract({ topics, project }, params, app) {
  const { known, old } = named(topics, params);
  if (!old) return factGone(project);
  return [
    pageHead(t('memory.retractTitle'), t('memory.retractText')),
    notice('info', rich('memory.correcting', { text: old.text })),
    form({
      id: `retract-${project}-${old.id}`, label: t('memory.retractTitle'), cancel: topicLink(known),
      fields: [{ name: 'text', label: t('memory.reason'), help: t('memory.reasonHelp'), multiline: true }],
      submit: async ({ text }, done) => {
        await mutate('POST', '/api/memory/fact', { project, topic: known.slug, scope: known.scope, text, supersedes: [old.id], retract: true });
        done();
        await app.go(topicLink(known));
        app.notify('ok', t('memory.retracted'));
      },
    }),
  ];
}

function fact({ topics, project }, params, app) {
  const { known, old } = named(topics, params);
  if (params.has('replaces') && !old) return factGone(project);
  return [
    old ? pageHead(t('memory.correct'), t('memory.correctText')) : pageHead(t('memory.addFact'), t('memory.addFactText')),
    old && notice('info', rich('memory.correcting', { text: old.text })),
    form({
      id: `fact-${project}-${old?.id ?? known?.path ?? 'new'}`,
      label: t(old ? 'memory.correctSave' : 'memory.addFact'),
      cancel: known ? topicLink(known) : link('memory'),
      fields: [
        ...(known ? [] : topicFields(topics, project)),
        { name: 'text', label: t('memory.fact'), help: t('memory.factHelp'), multiline: true, value: old?.text },
      ],
      submit: async (values, done) => {
        const target = known ?? topics.find((x) => x.path === values.topic) ?? { slug: slugify(values.title), scope: values.scope, title: values.title };
        const saved = await mutate('POST', '/api/memory/fact', { project, topic: target.slug, scope: target.scope, title: target.title, text: values.text, supersedes: old ? [old.id] : [] });
        done();
        const similar = topics.find((x) => x.slug === target.slug && x.scope === target.scope)?.facts.find((f) => f.id === saved.similarTo?.id);
        await app.go(topicLink(target));
        if (saved.action === 'unchanged') app.notify('info', t('memory.factKnown'));
        else if (similar) app.notify('warn', rich('memory.similar', { text: similar.text }));
        else app.notify('ok', t('memory.saved'));
      },
    }),
  ];
}

function decision({ decisions, project }, _params, app) {
  return [
    pageHead(t('memory.addDecision'), t('memory.addDecisionText')),
    form({
      id: `decision-${project}`, label: t('memory.addDecision'), cancel: link('memory'),
      fields: [
        { name: 'title', label: t('memory.title'), slug: true },
        { name: 'context', label: t('memory.context'), help: t('memory.contextHelp'), multiline: true },
        { name: 'decision', label: t('memory.decision'), multiline: true },
        { name: 'options', label: t('memory.options'), help: t('form.lines'), multiline: true, optional: true },
        { name: 'consequences', label: t('memory.consequences'), help: t('form.lines'), multiline: true, optional: true },
        ...(decisions.length ? [{ name: 'replaces', label: t('memory.replaces'), optional: true, options: [{ value: '', label: t('memory.replacesNone') }, ...decisions.map((d) => ({ value: d.id, label: d.id }))] }] : []),
        scopeField(project),
      ],
      submit: async ({ options, consequences, replaces, ...values }, done) => {
        const saved = await mutate('POST', '/api/memory/decision', {
          project, ...values, slug: slugify(values.title), options: linesOf(options), consequences: linesOf(consequences), supersedes: replaces ? [replaces] : [],
        });
        done();
        await app.go(link('files', saved.relPath));
        app.notify('ok', t('memory.saved'));
      },
    }),
  ];
}

function handoff({ handoff: now, device, project }, _params, app) {
  return [
    pageHead(t('memory.editHandoff'), t('memory.editHandoffText', { device })),
    form({
      id: `handoff-${project}`, base: now?.sha256 ?? 'none', label: t('memory.saveHandoff'), cancel: link('memory'),
      fields: [
        { name: 'objective', label: t('memory.objective'), multiline: true, value: now?.objective },
        { name: 'nextSteps', label: t('memory.nextSteps'), help: t('form.lines'), multiline: true, optional: true, value: now?.nextSteps.join('\n') },
        { name: 'activeFiles', label: t('memory.activeFiles'), help: t('form.lines'), multiline: true, optional: true, value: now?.activeFiles.join('\n') },
        { name: 'blockers', label: t('memory.blockers'), help: t('form.lines'), multiline: true, optional: true, value: now?.blockers.join('\n') },
        { name: 'status', label: t('memory.status'), value: now?.status, options: ['active', 'paused', 'completed'].map((value) => ({ value, label: t(`memory.status.${value}`) })) },
        { name: 'branch', label: t('memory.branch'), value: now?.branch ?? 'main' },
      ],
      submit: async (values, done, base) => {
        const lists = Object.fromEntries(['nextSteps', 'activeFiles', 'blockers'].map((name) => [name, linesOf(values[name])]));
        const saved = await mutate('POST', '/api/memory/handoff', { project, ...values, ...lists }, { ifMatch: base });
        done(saved.sha256);
        await app.go(link('memory'));
        app.notify('ok', t('memory.saved'));
      },
    }),
  ];
}

function log({ project }, _params, app) {
  return [
    pageHead(t('memory.addLog'), t('memory.addLogText')),
    form({
      id: `log-${project}`, label: t('memory.addLog'), cancel: link('memory'),
      fields: [
        { name: 'kind', label: t('memory.logKind'), options: ['fact', 'gotcha', 'decision', 'todo'].map((value) => ({ value, label: t(`memory.log.${value}`) })) },
        { name: 'text', label: t('memory.logEntry'), multiline: true },
      ],
      submit: async (values, done) => {
        await mutate('POST', '/api/memory/log', { project, ...values });
        done();
        await app.go(link('memory'));
        app.notify('ok', t('memory.saved'));
      },
    }),
  ];
}

function newProject(_data, _params, app) {
  return [
    pageHead(t('project.new'), t('project.newText')),
    form({
      id: 'project', label: t('project.create'), cancel: link('memory'),
      fields: [{ name: 'name', label: t('files.name'), help: t('files.nameHelp'), slug: true }],
      submit: async ({ name }, done) => {
        const { project } = await mutate('POST', '/api/projects', { name: slugify(name) });
        done();
        chooseProject(project);
        await app.go(link('memory'));
        app.notify('ok', t('project.created', { project }), h('a', { class: 'btn', href: link('settings') }, t('project.openSettings')));
      },
    }),
  ];
}

const FORMS = { fact, retract, decision, handoff, log, project: newProject };

export function renderForm(name, data, params, app) {
  if (!Object.hasOwn(FORMS, name)) return null;
  return h('div', {}, h('a', { class: 'up-link', href: link('memory') }, icon('back'), t('memory.back', { project: data.project })), FORMS[name](data, params, app));
}
