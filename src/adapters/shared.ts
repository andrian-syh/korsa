import fs from 'node:fs';
import { normalizeLf } from '../core/frontmatter.js';
import { isDoc } from '../core/merge-ownership.js';
import { compareAscii } from '../core/sort.js';
import type { CanonicalIR, Diagnostic, HarnessId, McpServerSpec, OwnedValue } from '../core/types.js';

export function appliesTo(harness: HarnessId, harnesses?: readonly HarnessId[]): boolean {
  return !harnesses || harnesses.length === 0 || harnesses.includes(harness);
}

export function mcpEntries(
  ir: CanonicalIR,
  harness?: HarnessId,
): Array<[string, McpServerSpec, Record<string, unknown>]> {
  return Object.keys(ir.mcpServers)
    .sort(compareAscii)
    .filter((id) => (harness ? appliesTo(harness, ir.mcpServers[id].harnesses) : true))
    .map((id) => {
      const spec = ir.mcpServers[id];
      const base: Record<string, unknown> = {};
      if (spec.command) base.command = spec.command;
      if (spec.args && spec.args.length > 0) base.args = spec.args;
      if (spec.env && Object.keys(spec.env).length > 0) base.env = spec.env;
      return [id, spec, base];
    });
}

/** Events of a hooks section, which may be written with or without the outer `hooks` key of the agent's own file. */
function hookEvents(raw: Record<string, unknown>): Record<string, unknown> {
  const { version: _version, ...rest } = raw;
  return Object.keys(rest).length === 1 && isDoc(rest.hooks) ? rest.hooks : rest;
}

/** Adds the vault's hooks to the user's, event by event. */
export function mergeHooks(existing: unknown, incoming: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = isDoc(existing) ? { ...existing } : {};
  for (const [event, value] of Object.entries(hookEvents(incoming))) {
    if (!Array.isArray(value)) {
      merged[event] = value;
      continue;
    }
    const list: unknown[] = Array.isArray(merged[event]) ? [...(merged[event] as unknown[])] : [];
    const seen = new Set(list.map((item) => JSON.stringify(item)));
    for (const item of value) {
      const signature = JSON.stringify(item);
      if (!seen.has(signature)) list.push(item);
      seen.add(signature);
    }
    merged[event] = list;
  }
  return merged;
}

export function ownedHooks(raw: Record<string, unknown>): OwnedValue[] {
  return Object.entries(hookEvents(raw)).flatMap(([event, value]): OwnedValue[] =>
    Array.isArray(value) ? value.map((item) => ({ at: ['hooks', event], value: item, item: true })) : [{ at: ['hooks', event], value }]);
}

/**
 * Safely reads a user-owned config file before merging (`settings.json`, `config.toml`, `~/.claude.json`, `.vscode/mcp.json`).
 * Returns `{}` if absent, parsed object if valid, or `undefined` (pushing an error diagnostic) if corrupt
 * so Korsa never destroys a user's unparseable config file.
 */
export function readMergeBase(
  absFile: string,
  parse: (text: string) => unknown,
  diagnostic: Pick<Diagnostic, 'code' | 'harness'>,
  diagnostics: Diagnostic[],
): Record<string, unknown> | undefined {
  if (!fs.existsSync(absFile)) return {};
  try {
    const parsed = parse(normalizeLf(fs.readFileSync(absFile, 'utf8')));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Handled below alongside non-object parses.
  }
  diagnostics.push({
    ...diagnostic,
    severity: 'error',
    path: absFile,
    message: `Could not parse existing "${absFile}"; left untouched to protect user settings.`,
  });
  return undefined;
}
