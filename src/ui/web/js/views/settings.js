import { get, mutate } from '../api.js';
import { actionButton, crossfade, h, icon, notice, onSwitch, pageHead } from '../dom.js';
import { clock, harnessName } from '../format.js';
import { errorText, has, rich, t } from '../i18n.js';

/** Settings the page itself shows at once, and the attribute on <html> that carries each. */
const LOOK = { 'ui.theme': 'theme', 'ui.accent': 'accent', 'ui.textSize': 'text', 'ui.density': 'density' };
const LIMITS = /^(?:budgets|lint)\.|^globalReserveTokens$/;
const GENERAL = ['deviceId', 'author'];

/** Outcome of the last change to each setting, kept here because a save redraws the page. */
const outcome = new Map();
/** What the last plugin installation asks the user to do. */
const installed = new Map();
let limitsOpen = false;

export const load = () => get('/api/settings');

async function save(key, value, app) {
  try {
    await mutate('PUT', '/api/settings', { key, value });
    outcome.set(key, { text: t('files.savedAt', { time: clock() }) });
    return true;
  } catch (err) {
    outcome.set(key, { failed: true, text: t('settings.failed', { reason: errorText(err) }) });
    return false;
  } finally {
    await app.redraw();
  }
}

function result(key) {
  const last = outcome.get(key);
  return h('p', { class: `control-result ${last?.failed ? 'is-error' : 'muted'}`, role: last?.failed ? 'alert' : 'status', id: `${key}-result` }, last?.text ?? '');
}

const helpText = (key) => (has(`settings.${key}.help`) ? t(`settings.${key}.help`) : '');

function look({ key, options, value }, app) {
  const { dataset } = document.documentElement;
  const change = async (next) => {
    const previous = dataset[LOOK[key]];
    await crossfade(() => { dataset[LOOK[key]] = next; });
    if (!(await save(key, next, app))) dataset[LOOK[key]] = previous;
  };
  return h('fieldset', { class: 'control-row', 'aria-describedby': `${key}-help` },
    h('legend', {}, t(`settings.${key}`)),
    h('p', { class: 'muted', id: `${key}-help` }, helpText(key)),
    h('div', { class: 'control' }, h('div', { class: 'options' }, options.map((option) => h('label', { class: 'option', 'data-accent': key === 'ui.accent' ? option : null },
      h('input', { type: 'radio', name: key, id: `${key}-${option}`, value: option, checked: option === value, onchange: () => change(option) }),
      key === 'ui.accent' && h('span', { class: 'accent-dot' }),
      t(`settings.${key}.${option}`)))), outcome.get(key)?.failed && result(key)));
}

export function field(setting, app) {
  const { key, kind, value, default: initial, isSet, min } = setting;
  const change = () => {
    const raw = input.value.trim();
    // An empty field goes back to the default.
    // A number field reports text it cannot read as empty, which must not reset the setting.
    const next = input.validity.badInput ? 'invalid' : raw === '' ? null : kind === 'integer' ? Number(raw) : raw;
    save(key, next, app);
  };
  const input = h('input', {
    class: 'input', id: key, name: key, 'data-keep': true, autocomplete: 'off', spellcheck: 'false', onchange: change,
    type: kind === 'integer' ? 'number' : 'text', min, placeholder: initial, 'aria-describedby': `${key}-help ${key}-result`, 'aria-invalid': outcome.get(key)?.failed ? 'true' : null,
  });
  input.value = isSet ? value : '';
  const about = [helpText(key), initial !== undefined && t('settings.default', { value: initial })].filter(Boolean).join(' ');
  return h('div', { class: 'control-row' },
    h('label', { for: key }, t(`settings.${key}`)),
    h('p', { class: 'muted', id: `${key}-help` }, about),
    h('div', { class: 'control' }, input, result(key)));
}

/** A choice from a list. `labelOf` names an option, and defaults to a message of the setting. */
export function selectField({ key, options, value }, app, labelOf = (option) => t(`settings.${key}.${option}`)) {
  const change = (event) => save(key, typeof value === 'number' ? Number(event.target.value) : event.target.value, app);
  const help = helpText(key);
  return h('div', { class: 'control-row' },
    h('label', { for: key }, t(`settings.${key}`)),
    help && h('p', { class: 'muted', id: `${key}-help` }, help),
    h('div', { class: 'control' }, h('span', { class: 'select' },
      h('select', { class: 'input', id: key, name: key, 'aria-describedby': `${help ? `${key}-help ` : ''}${key}-result`, 'aria-invalid': outcome.get(key)?.failed ? 'true' : null, onchange: change },
        options.map((option) => h('option', { value: option, selected: option === value }, labelOf(option)))), icon('chevron')), result(key)));
}

/** Several choices from a list. `toValue` turns the chosen ones into what the setting stores. */
function checkboxes({ key, options, value }, app, { labelOf, toValue = (chosen) => chosen, look: style = 'options' }) {
  const change = () => save(key, toValue(options.filter((id) => document.getElementById(`${key}-${id}`).checked)), app);
  return h('fieldset', { class: 'control-row', 'aria-describedby': `${key}-help` },
    h('legend', {}, t(`settings.${key}`)),
    h('p', { class: 'muted', id: `${key}-help` }, helpText(key)),
    h('div', { class: 'control' }, h('div', { class: style }, options.map((id) => h('label', { class: style === 'options' ? 'option' : null },
      h('input', { type: 'checkbox', id: `${key}-${id}`, name: key, value: id, checked: value.includes(id), onchange: change }), labelOf(id)))), result(key)));
}

export const targets = (setting, app) => checkboxes(setting, app, { labelOf: harnessName });

function toggleField(setting, app) {
  const { key, value } = setting;
  const toggle = onSwitch(async (box) => {
    await save(key, box.checked, app);
  });
  return h('fieldset', { class: 'control-row', 'aria-describedby': `${key}-help` },
    h('legend', {}, t(`settings.${key}`)),
    h('p', { class: 'muted', id: `${key}-help` }, helpText(key)),
    h('div', { class: 'control' },
      h('div', { class: 'options' }, h('label', { class: 'option' },
        h('input', { type: 'checkbox', id: key, name: key, checked: Boolean(value), onchange: toggle }), t(`settings.${key}.on`))),
      result(key)));
}

/** The setting is text with commas, because the command line writes it too. */
function openProjects({ key, value }, projects, app) {
  const open = (value ?? '').split(',').map((name) => name.trim()).filter(Boolean);
  // The setting belongs to the device, so it can name projects of another vault, which stay.
  const elsewhere = open.filter((name) => !projects.includes(name));
  return checkboxes({ key, options: projects, value: open }, app,
    { labelOf: (name) => name, toValue: (chosen) => [...chosen, ...elsewhere].join(',') || null, look: 'checks' });
}

export function autostart({ enabled, available, problems }, app) {
  const key = 'autostart';
  const toggle = onSwitch(async (box) => {
    try {
      await mutate('POST', '/api/autostart', { enabled: box.checked });
      outcome.set(key, { text: t('files.savedAt', { time: clock() }) });
    } catch (err) {
      outcome.set(key, { failed: true, text: t('settings.failed', { reason: errorText(err) }) });
    }
    await app.redraw();
  });
  return h('fieldset', { class: 'control-row', 'aria-describedby': `${key}-help` },
    h('legend', {}, t('settings.autostart')),
    h('p', { class: 'muted', id: `${key}-help` }, available ? t('settings.autostart.help') : rich('settings.autostart.temporary')),
    h('div', { class: 'control' },
      h('div', { class: 'options' }, h('label', { class: 'option' },
        h('input', { type: 'checkbox', id: key, checked: enabled, disabled: !available && !enabled, onchange: toggle }), t('settings.autostart.on'))),
      problems.map((problem) => notice('error', t(`settings.autostart.${problem}`))),
      result(key)));
}

export function plugins(connectable, app) {
  const install = async (harness) => {
    try {
      installed.set(harness, await mutate('POST', '/api/connect', { harness }));
    } catch (err) {
      installed.set(harness, { error: errorText(err) });
    }
    await app.redraw();
  };
  const report = (harness) => {
    const last = installed.get(harness);
    if (!last) return null;
    if (last.error) return notice('error', last.error);
    return h('div', { class: 'next-steps', role: 'status' },
      h('p', {}, t(last.status === 'written' ? 'settings.pluginDone' : 'settings.pluginCurrent', { path: last.configPath })),
      h('ol', {}, last.nextSteps.map((step) => h('li', {}, h('code', {}, step)))));
  };
  return h('section', { class: 'control-row' },
    h('h3', {}, t('settings.plugins')),
    h('p', { class: 'muted' }, t('settings.pluginsText')),
    h('ul', { class: 'control rows' }, connectable.map((id) => h('li', {},
      h('div', { class: 'row-action' }, h('b', {}, harnessName(id)),
        actionButton(t('settings.install'), t('settings.installing'), () => install(id), { id: `install-${id}`, 'aria-label': t('settings.installNamed', { agent: harnessName(id) }) })),
      report(id)))));
}

export function render({ settings, connectable, autostart: login, projects }, _route, app) {
  const byKey = new Map(settings.map((s) => [s.key, s]));
  const limits = settings.filter((s) => LIMITS.test(s.key));
  return h('div', {},
    pageHead(t('nav.settings'), t('settings.text')),
    h('div', { class: 'settings' },
      h('section', { class: 'card control-rows' }, h('h2', {}, t('settings.appearance')), Object.keys(LOOK).map((key) => look(byKey.get(key), app))),
      h('section', { class: 'card control-rows' }, h('h2', {}, t('settings.general')), field(byKey.get('vault.name'), app),
        selectField({ ...byKey.get('defaultProject'), options: projects }, app, (name) => name), GENERAL.map((key) => field(byKey.get(key), app)), autostart(login, app)),
      h('section', { class: 'card control-rows' }, h('h2', {}, t('settings.agents')), targets(byKey.get('targets'), app), toggleField(byKey.get('agentsMd.includeWorking'), app), projects.length > 1 && openProjects(byKey.get('agentProjects'), projects, app), plugins(connectable, app)),
      h('section', { class: 'card control-rows' }, h('h2', {}, t('settings.limits')), h('p', { class: 'muted card-note' }, t('settings.limitsText')),
        h('details', { class: 'disclosure', id: 'limits', open: limitsOpen, ontoggle: (event) => { limitsOpen = event.target.open; } },
          h('summary', {}, icon('chevron'), t('settings.limitsShow', { count: limits.length })),
          limits.map((s) => field(s, app))))));
}
