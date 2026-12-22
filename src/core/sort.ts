/**
 * Deterministic UTF-16 code-unit comparison, independent of OS locale or ICU build,
 * so generated outputs and SHA-256 hashes match identically across Windows, macOS, and Linux.
 */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Throws a descriptive error naming both sources when two items collide on key. */
export function assertUnique<T>(
  items: readonly T[],
  key: (item: T) => string,
  source: (item: T) => string,
  kind: string,
): void {
  const seen = new Map<string, string>();
  for (const item of items) {
    const k = key(item);
    const prev = seen.get(k);
    if (prev !== undefined) {
      throw new Error(`Duplicate ${kind} "${k}" in "${prev}" and "${source(item)}"`);
    }
    seen.set(k, source(item));
  }
}
