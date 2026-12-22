// Translations. To add a language, add its file to LOCALES and serve the page with that `lang`.

import en from './locales/en.js';
import { h } from './dom.js';

const LOCALES = { en };
const FALLBACK = en;

export const locale = Object.hasOwn(LOCALES, document.documentElement.lang) ? document.documentElement.lang : 'en';
const messages = LOCALES[locale];
const pluralRules = new Intl.PluralRules(locale);
const numberFormat = new Intl.NumberFormat(locale);

export const number = (n) => numberFormat.format(n);

/** The message for `key`. A message with plural forms picks one by `vars.count`. */
function template(key, vars) {
  const message = messages[key] ?? FALLBACK[key] ?? key;
  return typeof message === 'string' ? message : message[pluralRules.select(vars.count)] ?? message.other;
}

const fill = (text, vars) =>
  text.replace(/\{(\w+)\}/g, (match, name) =>
    vars[name] === undefined ? match : typeof vars[name] === 'number' ? number(vars[name]) : String(vars[name]));

export const has = (key) => Object.hasOwn(messages, key) || Object.hasOwn(FALLBACK, key);

export const t = (key, vars = {}) => fill(template(key, vars), vars);

/**
 * Like t(), as DOM nodes: *text* is emphasis and `text` is code. Marks are read before the values go in,
 * so a file name that contains one stays plain text.
 */
export const rich = (key, vars = {}) =>
  template(key, vars).split(/(\*[^*]+\*|`[^`]+`)/).filter(Boolean).map((part) => {
    const mark = { '*': 'em', '`': 'code' }[part[0]];
    return mark && part.length > 2 ? h(mark, {}, fill(part.slice(1, -1), vars)) : fill(part, vars);
  });

/** What went wrong, translated when the server names a known code. */
export const errorText = (err) => (has(`error.${err.code}`) ? t(`error.${err.code}`, { detail: err.message }) : err.message);
