import { sha256, toWriteBuffer } from './fs-atomic.js';
import { detectCaseCollisions, toPosixRelPath } from './paths.js';
import type {
  AdapterContext,
  AdapterOutput,
  CanonicalIR,
  Diagnostic,
  HarnessAdapter,
  HarnessId,
  PlannedWrite,
} from './types.js';

export class AdapterRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>();

  register(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): HarnessAdapter | undefined {
    return this.adapters.get(id);
  }

  require(id: string): HarnessAdapter {
    const found = this.adapters.get(id);
    if (!found) {
      throw new Error(`Unknown harness adapter "${id}". Registered: ${this.list().map((a) => a.id).join(', ')}`);
    }
    return found;
  }

  list(): HarnessAdapter[] {
    return [...this.adapters.values()];
  }

  async planAll(ir: CanonicalIR, ctx: AdapterContext): Promise<AdapterOutput> {
    const writesByKey = new Map<string, PlannedWrite>();
    const diagnostics: Diagnostic[] = [];

    // Layer 0 Universal AAIF floor always runs first.
    const orderedIds: Array<HarnessId | 'universal'> = [];
    if (this.adapters.has('universal')) orderedIds.push('universal');
    for (const target of ctx.targets) {
      if (target !== 'universal' && !orderedIds.includes(target)) orderedIds.push(target);
    }

    for (const id of orderedIds) {
      const adapter = this.require(id);
      if (ctx.scope === 'project' && !adapter.capabilities.supportsProject) {
        diagnostics.push({
          severity: 'warn',
          code: 'SCOPE_UNSUPPORTED',
          harness: id,
          message: `Adapter "${id}" does not support project scope`,
        });
        continue;
      }
      if (ctx.scope === 'global' && !adapter.capabilities.supportsGlobal) {
        diagnostics.push({
          severity: 'warn',
          code: 'SCOPE_UNSUPPORTED',
          harness: id,
          message: `Adapter "${id}" does not support global scope`,
        });
        continue;
      }

      const out = await adapter.plan(ir, ctx);
      diagnostics.push(...out.diagnostics);

      for (const write of out.writes) {
        if (write.scope !== ctx.scope) {
          throw new Error(
            `Scope isolation violation: adapter "${id}" emitted "${write.scope}" write "${write.path}" during "${ctx.scope}" compile`,
          );
        }
        const key = `${write.scope}:${toPosixRelPath(write.path)}`;
        const existing = writesByKey.get(key);
        if (existing) {
          const same = sha256(toWriteBuffer(existing.content)) === sha256(toWriteBuffer(write.content));
          if (!same) {
            throw new Error(`Conflicting writes to "${write.path}" from "${existing.harness}" and "${write.harness}"`);
          }
          writesByKey.set(key, {
            ...existing,
            harness: 'shared',
            mergeStrategy: existing.mergeStrategy ?? write.mergeStrategy,
          });
        } else {
          writesByKey.set(key, write);
        }
      }
    }

    const writes = [...writesByKey.values()];
    detectCaseCollisions(writes.filter((w) => w.scope === 'project').map((w) => w.path));
    return { writes, diagnostics };
  }
}

export function createAdapterRegistry(adapters: readonly HarnessAdapter[] = []): AdapterRegistry {
  const registry = new AdapterRegistry();
  for (const adapter of adapters) registry.register(adapter);
  return registry;
}
