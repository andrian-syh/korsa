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

/** The variable name when the whole value is one placeholder, after an optional literal prefix. */
export function soleEnvName(value: string, prefix = ''): string | undefined {
  const match = value.startsWith(prefix) ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.slice(prefix.length)) : null;
  return match?.[1];
}

export const hasEnvPlaceholder = (value: string): boolean => value.search(PLACEHOLDER_RE) !== -1;
