const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Rewrites canonical `${NAME}` placeholders into a harness's own syntax. */
export function rewriteEnvPlaceholders(text: string, render: (name: string) => string): string {
  return text.replace(PLACEHOLDER_RE, (_match, name: string) => render(name));
}

export function rewriteEnvRecord(
  record: Record<string, string> | undefined,
  render: (name: string) => string,
): Record<string, string> {
  return Object.fromEntries(Object.entries(record ?? {}).map(([k, v]) => [k, rewriteEnvPlaceholders(String(v), render)]));
}

/** Names that Cursor and VS Code fill in themselves, which are no environment variables. */
const EDITOR_VARIABLES = new Set(['workspaceFolder', 'workspaceFolderBasename', 'workspaceRoot', 'userHome', 'pathSeparator', 'cwd', 'execPath']);

/** An MCP server entry with every `${NAME}` as `${env:NAME}`, the only form Cursor and VS Code replace. */
export function withEditorEnv(entry: Record<string, unknown>): Record<string, unknown> {
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') return rewriteEnvPlaceholders(value, (name) => (EDITOR_VARIABLES.has(name) ? `\${${name}}` : `\${env:${name}}`));
    if (Array.isArray(value)) return value.map(rewrite);
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, rewrite(inner)])) : value;
  };
  return rewrite(entry) as Record<string, unknown>;
}

/** The variable name when the whole value is one placeholder, after an optional literal prefix. */
export function soleEnvName(value: string, prefix = ''): string | undefined {
  const match = value.startsWith(prefix) ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.slice(prefix.length)) : null;
  return match?.[1];
}

export const hasEnvPlaceholder = (value: string): boolean => value.search(PLACEHOLDER_RE) !== -1;
