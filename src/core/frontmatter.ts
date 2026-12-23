import YAML from 'yaml';

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
}

const BLOCK_RE = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;

/** Strip UTF-8 BOM and normalize CRLF/CR to LF so every parser and SHA-256 hash sees identical bytes. */
export function normalizeLf(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/** Cuts text without leaving half of an emoji, which strict JSON parsers refuse. */
export function clip(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

/**
 * Split a Markdown document into its YAML frontmatter object and body.
 * - `strict: true` (compiler & writers): throws on unterminated blocks, invalid YAML, or non-object YAML
 *   so malformed rules never silently degrade to always-on.
 * - `strict: false` (UI listings & loose previews): returns `{ data: {}, body: text }`.
 */
export function parseFrontmatter(
  raw: string,
  options: { strict?: boolean; label?: string } = {},
): ParsedFrontmatter {
  const text = normalizeLf(raw);
  const label = options.label ?? '<input>';
  if (!/^---[ \t]*(?:\n|$)/.test(text)) {
    return { data: {}, body: text };
  }

  const match = BLOCK_RE.exec(text);
  if (!match) {
    if (options.strict) throw new Error(`Unterminated YAML frontmatter in "${label}"`);
    return { data: {}, body: text };
  }

  const body = text.slice(match[0].length);
  let parsed: unknown;
  try {
    parsed = match[1] === undefined ? null : YAML.parse(match[1]);
  } catch (err) {
    if (options.strict) {
      throw new Error(`Invalid YAML frontmatter in "${label}": ${(err as Error).message}`);
    }
    return { data: {}, body: text };
  }

  if (parsed === null || parsed === undefined) {
    return { data: {}, body };
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (options.strict) throw new Error(`Frontmatter in "${label}" must be a YAML mapping/object`);
    return { data: {}, body: text };
  }

  return { data: parsed as Record<string, unknown>, body };
}

/** Serialize an object as clean YAML frontmatter + Markdown body with trailing LF. */
export function formatMarkdownWithFrontmatter(data: Record<string, unknown>, body: string): string {
  const cleanBody = normalizeLf(body).trim();
  const keys = Object.keys(data);
  if (keys.length === 0) {
    return cleanBody ? `${cleanBody}\n` : '';
  }
  const fm = YAML.stringify(data, { lineWidth: 0 }).trimEnd();
  return cleanBody ? `---\n${fm}\n---\n\n${cleanBody}\n` : `---\n${fm}\n---\n`;
}
