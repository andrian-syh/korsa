/** What a tool does, independent of the name each harness gives it. */
export type ToolCapability =
  | 'read' | 'edit' | 'write' | 'shell' | 'grep' | 'glob' | 'list' | 'webfetch' | 'websearch' | 'agent' | 'skill';

const CAPABILITY_BY_NAME: Record<string, ToolCapability> = {
  Read: 'read', read_file: 'read', view_file: 'read',
  Edit: 'edit', edit_file: 'edit', replace_file_content: 'edit', multi_replace_file_content: 'edit',
  Write: 'write', write_file: 'write', write_to_file: 'write',
  Bash: 'shell', PowerShell: 'shell', run_command: 'shell',
  Grep: 'grep', grep_search: 'grep',
  Glob: 'glob', find_by_name: 'glob',
  list_dir: 'list',
  WebFetch: 'webfetch',
  WebSearch: 'websearch', search_web: 'websearch',
  Agent: 'agent', Task: 'agent', invoke_subagent: 'agent',
  Skill: 'skill',
};

/**
 * Translates canonical agent tools (written with any harness's names) into native names.
 * `passThrough` decides which unknown names the harness accepts; the rest are returned as dropped.
 */
export function translateTools(
  tools: readonly string[],
  native: Partial<Record<ToolCapability, string>>,
  passThrough: (name: string) => boolean,
): { tools: string[]; dropped: string[] } {
  const out = new Set<string>();
  const dropped: string[] = [];
  for (const tool of tools) {
    const capability = CAPABILITY_BY_NAME[tool];
    const mapped = capability ? native[capability] : passThrough(tool) ? tool : undefined;
    if (mapped) out.add(mapped);
    else dropped.push(tool);
  }
  return { tools: [...out], dropped };
}

export const isMcpTool = (name: string): boolean => name.startsWith('mcp__');
