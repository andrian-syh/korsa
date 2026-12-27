import path from 'node:path';
import { loadMachineConfig, loadVaultConfig } from '../core/config.js';
import {
  addTopicEntry,
  appendRecallLog,
  compactTopic,
  createDecision,
  normalizeTopic,
  refreshProjectCatalog,
  writeWorkingHandoff,
} from '../core/memory.js';
import { defaultDeviceSlug } from '../core/paths.js';
import { boolFlag, csvFlag, stringFlag, type ParsedArgs } from './args.js';
import { projectFlag } from './project.js';

function resolveMemContext(flags: Record<string, string | boolean>) {
  const homeDir = stringFlag(flags, 'home');
  const machine = loadMachineConfig(homeDir);
  const vaultDir = path.resolve(stringFlag(flags, 'vault') ?? machine.defaultVaultDir ?? process.cwd());
  const config = loadVaultConfig(vaultDir);
  const project = projectFlag(flags, vaultDir) ?? config.defaultProject;
  const device = defaultDeviceSlug(stringFlag(flags, 'device-id'), machine.deviceId);
  const harness = stringFlag(flags, 'harness') ?? 'cli';
  const actor = stringFlag(flags, 'by') ?? stringFlag(flags, 'actor') ?? `${harness}:${device}`;
  return { vaultDir, homeDir, project, device, harness, actor };
}

/** Tells about a problem after a write that is done, which must not look like a failed one. */
const warnOf = (problem: string | undefined) => {
  if (problem) console.warn(`WARN ${problem}`);
};

export function cmdMem(args: ParsedArgs): number {
  const sub = args.positional[0];
  const asJson = boolFlag(args.flags, 'json');

  if (!sub || sub === 'help') {
    console.log(
      [
        'Usage:',
        '  korsa mem add --topic <slug> "<text>" [--tags a,b] [--aliases a,b] [--shared] [--supersedes id]',
        '  korsa mem patch --topic <slug> --supersedes <id> "<replacement text>"',
        '  korsa mem retract --topic <slug> --supersedes <id> "<reason>"',
        '  korsa mem compact --topic <slug> [--shared]',
        '  korsa mem normalize [--topic <slug>] [--shared]',
        '  korsa mem decide <slug> --title "..." --summary "..." --context "..." --decision "..."',
        '  korsa mem handoff "<objective>" [--branch main] [--status active|paused|completed] [--next a,b]',
        '  korsa mem log "<text>" [--kind fact|gotcha|decision|todo] [--tags topic1,topic2]',
      ].join('\n'),
    );
    return 0;
  }

  const { vaultDir, homeDir, project, device, harness, actor } = resolveMemContext(args.flags);

  if (sub === 'add' || sub === 'patch' || sub === 'retract') {
    const topic = stringFlag(args.flags, 'topic');
    if (!topic) throw new Error(`korsa mem ${sub} requires --topic <slug>`);
    const text = args.positional.slice(1).join(' ').trim();
    if (!text) throw new Error(`korsa mem ${sub} requires non-empty text`);
    const supersedes = csvFlag(args.flags, 'supersedes');
    if (sub !== 'add' && supersedes.length === 0) {
      throw new Error(`korsa mem ${sub} requires --supersedes <6-hex-id>`);
    }
    const res = addTopicEntry({
      vaultDir,
      project,
      topic,
      text,
      actor,
      scope: boolFlag(args.flags, 'shared') ? 'shared' : 'project',
      title: stringFlag(args.flags, 'title'),
      summary: stringFlag(args.flags, 'summary'),
      tags: csvFlag(args.flags, 'tags'),
      aliases: csvFlag(args.flags, 'aliases'),
      supersedes,
      retract: sub === 'retract',
    });
    warnOf(refreshProjectCatalog(vaultDir, project));
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.action} [id:${res.id}] -> ${res.relPath}`);
      if (res.similarTo) {
        console.warn(
          `WARN SIMILAR_ENTRY: closely matches [id:${res.similarTo.id}] (Jaccard ${res.similarTo.score.toFixed(2)}). Consider --supersedes ${res.similarTo.id}.`,
        );
      }
    }
    return 0;
  }

  if (sub === 'decide') {
    const slug = args.positional[1];
    if (!slug) throw new Error('korsa mem decide requires a <slug> positional argument');
    const title = stringFlag(args.flags, 'title') ?? slug;
    const summary = stringFlag(args.flags, 'summary') ?? title;
    const context = stringFlag(args.flags, 'context');
    const decision = stringFlag(args.flags, 'decision');
    if (!context || !decision) {
      throw new Error('korsa mem decide requires --context "..." and --decision "..."');
    }
    const res = createDecision({
      vaultDir,
      project,
      slug,
      title,
      summary,
      context,
      decision,
      optionsConsidered: csvFlag(args.flags, 'options'),
      consequences: csvFlag(args.flags, 'consequences'),
      supersedes: csvFlag(args.flags, 'supersedes'),
      actor,
      tags: csvFlag(args.flags, 'tags'),
      scope: boolFlag(args.flags, 'shared') ? 'shared' : 'project',
    });
    warnOf(refreshProjectCatalog(vaultDir, project));
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`created decision ${res.id} -> ${res.relPath}`);
    return 0;
  }

  if (sub === 'handoff') {
    const objective = args.positional.slice(1).join(' ').trim();
    if (!objective) throw new Error('korsa mem handoff requires an "<objective>" message');
    const rawStatus = stringFlag(args.flags, 'status') ?? 'active';
    if (rawStatus !== 'active' && rawStatus !== 'paused' && rawStatus !== 'completed') {
      throw new Error(`Invalid --status "${rawStatus}": expected active | paused | completed`);
    }
    const res = writeWorkingHandoff({
      vaultDir,
      homeDir,
      project,
      device,
      harness,
      branch: stringFlag(args.flags, 'branch') ?? 'main',
      status: rawStatus,
      objective,
      nextSteps: csvFlag(args.flags, 'next'),
      activeFiles: csvFlag(args.flags, 'files'),
      blockers: csvFlag(args.flags, 'blockers'),
    });
    warnOf(refreshProjectCatalog(vaultDir, project));
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`updated working handoff -> ${res.relPath}`);
    return 0;
  }

  if (sub === 'log') {
    const text = args.positional.slice(1).join(' ').trim();
    if (!text) throw new Error('korsa mem log requires non-empty "<text>"');
    const rawKind = stringFlag(args.flags, 'kind') ?? 'fact';
    if (rawKind !== 'fact' && rawKind !== 'gotcha' && rawKind !== 'decision' && rawKind !== 'todo') {
      throw new Error(`Invalid --kind "${rawKind}": expected fact | gotcha | decision | todo`);
    }
    const res = appendRecallLog({
      vaultDir,
      project,
      device,
      harness,
      branch: stringFlag(args.flags, 'branch'),
      kind: rawKind,
      topics: csvFlag(args.flags, 'tags'),
      text,
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`logged [${res.id}] -> ${res.relPath}`);
    return 0;
  }

  if (sub === 'compact') {
    const topic = stringFlag(args.flags, 'topic');
    if (!topic) throw new Error('korsa mem compact requires --topic <slug>');
    const res = compactTopic({
      vaultDir,
      homeDir,
      project,
      topic,
      scope: boolFlag(args.flags, 'shared') ? 'shared' : 'project',
    });
    warnOf(refreshProjectCatalog(vaultDir, project));
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`compacted ${res.relPath}: removed ${res.removed} superseded, kept ${res.kept} live`);
    return 0;
  }

  if (sub === 'normalize') {
    const topic = stringFlag(args.flags, 'topic');
    const res = normalizeTopic({
      vaultDir,
      homeDir,
      project,
      topic,
      scope: boolFlag(args.flags, 'shared') ? 'shared' : 'project',
      actor,
    });
    warnOf(refreshProjectCatalog(vaultDir, project));
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`normalized ${res.normalized} fact(s), removed ${res.duplicatesRemoved} duplicate(s) across ${res.topics.length} topic(s)${res.skipped > 0 ? `, left ${res.skipped} as typed, because the fact was replaced or taken back before or its id is in use` : ''}`);
    return 0;
  }

  throw new Error(`Unknown mem subcommand "${sub}". Expected: add | patch | retract | compact | normalize | decide | handoff | log`);
}
