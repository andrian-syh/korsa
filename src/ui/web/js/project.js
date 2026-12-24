// The project whose memory the dashboard shows. Links to the Memory page carry it, and this device
// remembers the last one. It never changes the default project, which agents and commands use.

import { h, icon } from './dom.js';

const KEY = 'korsa.project';

/** Storage can be blocked, and then the choice lasts as long as the page. */
const storage = (run) => {
  try {
    return run(localStorage);
  } catch {
    return null;
  }
};

let chosen = storage((s) => s.getItem(KEY)) ?? '';

/** Empty until a page has loaded a project. The server then uses the default. */
export const chosenProject = () => chosen;

export function chooseProject(name) {
  chosen = name;
  storage((s) => s.setItem(KEY, name));
}

/** The project a form on the Files page starts with: the one of the Memory page, or else the default. */
export const firstProject = ({ projects, project }) => [chosen, project].find((name) => projects.includes(name)) ?? projects[0];

export const projectSelect = ({ id, projects, value, onchoose }) =>
  h('span', { class: 'select' }, h('select', { class: 'input', id, name: 'project', onchange: (event) => onchoose(event.target.value) },
    projects.map((name) => h('option', { value: name, selected: name === value }, name))), icon('chevron'));
