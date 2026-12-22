import { parse, stringify } from 'smol-toml';
import { normalizeLf } from './frontmatter.js';

export function renderToml(doc: Record<string, unknown>): string {
  return `${normalizeLf(stringify(doc)).trimEnd()}\n`;
}

/** Whether rewriting this TOML loses comments or layout, because Korsa did not render it. */
export function losesTomlLayout(raw: string): boolean {
  return renderToml(parse(raw)) !== normalizeLf(raw);
}
