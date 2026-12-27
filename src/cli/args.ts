export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  'help',
  'version',
  'strict',
  'force',
  'json',
  'compact',
  'dry-run',
  'global',
  'shared',
  'no-prune',
  'device',
  'yes',
  'plugin',
  'replace', 'seen',
  'no-open',
  'claude-native-memory',
  'gitignore',
]);

const VALUE_FLAGS = new Set([
  'vault',
  'workspace',
  'project',
  'projects',
  'target',
  'targets',
  'scope',
  'out',
  'sync',
  'name',
  'topic',
  'title',
  'summary',
  'tags',
  'aliases',
  'supersedes',
  'by',
  'actor',
  'device-id',
  'harness',
  'branch',
  'status',
  'context',
  'decision',
  'description',
  'options',
  'consequences',
  'next',
  'files',
  'blockers',
  'kind',
  'limit',
  'max-tokens',
  'refs',
  'home',
  'client-id',
  'client-secret',
  'keep',
  'port',
  'connect',
  'data-dir',
  'base',
  'from',
]);

const SHORT_MAP: Record<string, string> = {
  h: 'help',
  v: 'version',
  p: 'project',
  t: 'target',
  s: 'scope',
  f: 'force',
};

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const setValue = (key: string, value: string) => {
    // Taking only the last one would leave out part of the request without a word.
    if (flags[key] !== undefined) throw new Error(`Flag --${key} was given twice. Pass it once; a list takes commas, such as a,b`);
    flags[key] = value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inlineVal = eq >= 0 ? arg.slice(eq + 1) : undefined;

      if (BOOLEAN_FLAGS.has(key)) {
        if (inlineVal !== undefined) {
          if (inlineVal === 'true') flags[key] = true;
          else if (inlineVal === 'false') flags[key] = false;
          else throw new Error(`Flag --${key} expects true/false, got "${inlineVal}"`);
        } else {
          flags[key] = true;
        }
        continue;
      }

      if (VALUE_FLAGS.has(key)) {
        const val = inlineVal ?? argv[++i];
        if (val === undefined || (inlineVal === undefined && val.startsWith('--'))) {
          throw new Error(`Flag --${key} requires a value`);
        }
        setValue(key, val);
        continue;
      }

      throw new Error(`Unknown flag "--${key}". Run "korsa --help" for valid options.`);
    }

    if (arg.startsWith('-') && arg.length > 1) {
      const short = arg.slice(1);
      const mapped = SHORT_MAP[short];
      if (!mapped) {
        throw new Error(`Unknown flag "-${short}". Run "korsa --help" for valid options.`);
      }
      if (BOOLEAN_FLAGS.has(mapped)) {
        flags[mapped] = true;
      } else {
        const val = argv[++i];
        if (val === undefined || val.startsWith('--')) {
          throw new Error(`Flag -${short} (--${mapped}) requires a value`);
        }
        setValue(mapped, val);
      }
      continue;
    }

    positional.push(arg);
  }

  return { positional, flags };
}

export function stringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

export function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true;
}

export function numberFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = stringFlag(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Flag --${key} must be a positive number, got "${raw}"`);
  }
  return Math.floor(n);
}

export function csvFlag(flags: Record<string, string | boolean>, key: string): string[] {
  const raw = stringFlag(flags, key);
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}
