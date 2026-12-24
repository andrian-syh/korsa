// What a new project of a vault starts with. `korsa init` and the dashboard both use it.

import YAML from 'yaml';
import { formatMarkdownWithFrontmatter } from './frontmatter.js';
import { refreshProjectCatalog } from './memory.js';
import { validateKebabSlug } from './paths.js';
import { listProjects } from './plane-a.js';
import { changeVaultFiles, VaultDocError, type VaultWriteContext } from './vault-doc.js';

/** The files of a new project, by vault path. */
export function projectFiles(project: string): Map<string, string> {
  const mcp = {
    version: 1,
    servers: {
      korsa: {
        transport: 'stdio',
        command: 'korsa',
        args: ['mcp', '--project', project],
        // Without this, `korsa sync --global` would leave out the server of the default project.
        visibility: 'shared',
      },
    },
  };
  return new Map([
    [`projects/${project}/invariants.md`, formatMarkdownWithFrontmatter(
      { id: `${project}-invariants`, type: 'invariants', project },
      [
        `- Project \`${project}\`: run tests before reporting work done.`,
        '- Update durable facts via `korsa mem add` and architectural choices via `korsa mem decide`.',
        '- Change vault files only with the korsa tools or `korsa file`, as skill `memory-hygiene` describes.',
      ].join('\n'),
    )],
    // Not in shared/: the entry names its project, and every other project would then use the memory of this one.
    [`projects/${project}/mcp.yaml`, `${YAML.stringify(mcp, { lineWidth: 0 }).trimEnd()}\n`],
  ]);
}

/** Adds a project to a vault that exists. */
export async function createProject(ctx: VaultWriteContext, name: string): Promise<{ project: string }> {
  const project = validateKebabSlug(name, 'project');
  if (listProjects(ctx.vaultDir).includes(project)) throw new VaultDocError('exists', `The vault already has a project "${project}"`);
  await changeVaultFiles(ctx, projectFiles(project));
  refreshProjectCatalog(ctx.vaultDir, project);
  return { project };
}
