import { get, mutate } from '../api.js';
import { h, pageHead } from '../dom.js';
import { errorText, t } from '../i18n.js';

const iconName = 'settings';
export { iconName as icon };

/** Settings the page itself shows at once, and the attribute on <html> that carries each. */
const LOOK = { 'ui.theme': 'theme', 'ui.accent': 'accent', 'ui.textSize': 'text', 'ui.density': 'density' };

export async function load() {
  const { settings } = await get('/api/settings');
  return settings.filter((s) => Object.hasOwn(LOOK, s.key));
}

function choice({ key, options, value }, app) {
  const { dataset } = document.documentElement;
  const change = async (next) => {
    const previous = dataset[LOOK[key]];
    dataset[LOOK[key]] = next;
    try {
      await mutate('PUT', '/api/settings', { key, value: next });
    } catch (err) {
      dataset[LOOK[key]] = previous;
      app.notify('error', t('settings.failed', { reason: errorText(err) }));
      await app.redraw();
    }
  };
  return h('fieldset', { class: 'choice', 'aria-describedby': `${key}-help` },
    h('legend', {}, t(`settings.${key}`)),
    h('p', { class: 'muted', id: `${key}-help` }, t(`settings.${key}.help`)),
    h('div', { class: 'options' }, options.map((option) => h('label', { class: 'option', 'data-accent': key === 'ui.accent' ? option : null },
      h('input', { type: 'radio', name: key, id: `${key}-${option}`, value: option, checked: option === value, onchange: () => change(option) }),
      key === 'ui.accent' && h('span', { class: 'accent-dot' }),
      t(`settings.${key}.${option}`)))));
}

export function render(settings, _route, app) {
  return h('div', {},
    pageHead(t('nav.settings'), t('settings.text')),
    h('div', { class: 'settings' },
      h('section', { class: 'card' }, h('h2', {}, t('settings.appearance')), settings.map((s) => choice(s, app)))));
}
