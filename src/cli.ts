#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { boolFlag, parseArgs } from './cli/args.js';
import { cmdChanges } from './cli/changes.js';
import { cmdCloud } from './cli/cloud.js';
import { cmdBudget, cmdBuild, cmdCheck, cmdDoctor, cmdInit, cmdSync } from './cli/commands.js';
import { cmdConfig } from './cli/config.js';
import { cmdConnect } from './cli/connect.js';
import { cmdFile } from './cli/file.js';
import { cmdGit } from './cli/git.js';
import { cmdMem } from './cli/mem.js';
import { cmdMcp, cmdRecall } from './cli/recall.js';
import { cmdSetup } from './cli/setup.js';
import { cmdUi } from './cli/ui.js';
import { cmdExport, cmdImport } from './cli/transfer.js';
import { KORSA_VERSION } from './core/version.js';

const HELP_TEXT = `korsa v${KORSA_VERSION} - AI agent context and memory compiler

Usage:
  korsa setup [--device-id <slug>] [--by <name>] [--sync gdrive,git|none] [--connect <agent>,...] [--yes]
  korsa init [dir] [--name <name>] [--sync gdrive,git] [--targets <agent>,...] [--force]
  korsa sync [--global] [--force] [--no-prune] [--claude-native-memory] [--gitignore] [--dry-run]
  korsa build [--out <dir>] [--force] [--no-prune]
  korsa check
  korsa budget
  korsa doctor
  korsa config <list|get|set|unset> ...
  korsa mem <add|patch|retract|compact|normalize|decide|handoff|log> ...
  korsa file <list|read|write|new|rename|delete|history|restore> ...
  korsa changes [--seen]
  korsa export <folder|file.zip|file.md|file.json> [--scope vault|project|memory] [--files a,b] [--force]
  korsa import <file|folder> ... [--replace] [--dry-run]
  korsa recall <query> [--limit n] [--max-tokens n] [--branch <name>] [--compact] [--refs a,b]
  korsa mcp
  korsa connect <antigravity|claude-code|codex|opencode> [--plugin] [--projects a,b] [--out <dir>]
  korsa cloud <login|logout|status|sync|conflicts|resolve> ...
  korsa git <connect|status|sync|install-hooks|check-commit> ...
  korsa ui [--port 4377] [--no-open]
  korsa ui stop [--port 4377]
  korsa ui autostart <on|off|status> [--port 4377]

Every command:
  --vault <dir>  --project <slug>  --home <dir>  --json

sync, build, check, budget, and doctor:
  --workspace <dir>  --target <agent>  --strict

  korsa --version
  korsa <command> --help
`;

/** Commands that explain their own subcommands. */
const HAS_SUBCOMMANDS = new Set(['config', 'mem', 'file', 'cloud', 'git']);

/** The lines about one command and the options it takes, or null when there is no such command. */
function helpFor(cmd: string): string | null {
  const [usage, everywhere, compiling] = HELP_TEXT.split('\n\n').slice(1);
  const lines = usage.split('\n').filter((line) => line.startsWith(`  korsa ${cmd}`) && !/[a-z]/.test(line[8 + cmd.length] ?? ''));
  if (lines.length === 0) return null;
  const usesWorkspace = compiling.split(':')[0].split(/\W+/).includes(cmd);
  return ['Usage:', ...lines, '', everywhere, ...(usesWorkspace ? ['', compiling] : [])].join('\n');
}

/** Commands that can show their result without writing. Anywhere else the option would be a false promise. */
const DRY_RUN = new Set(['sync', 'import', 'cloud sync', 'git sync']);

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (boolFlag(parsed.flags, 'version')) {
    console.log(KORSA_VERSION);
    return 0;
  }

  const wantsHelp = parsed.positional[0] === 'help' || boolFlag(parsed.flags, 'help');
  const cmd = parsed.positional[0] === 'help' ? parsed.positional[1] : parsed.positional[0];
  if (!cmd || (wantsHelp && !HAS_SUBCOMMANDS.has(cmd))) {
    console.log((cmd && helpFor(cmd)) ?? HELP_TEXT.trimEnd());
    return 0;
  }

  if (boolFlag(parsed.flags, 'dry-run') && !DRY_RUN.has(cmd) && !DRY_RUN.has(`${cmd} ${parsed.positional[1]}`)) {
    throw new Error(`--dry-run works with: ${[...DRY_RUN].map((name) => `korsa ${name}`).join(', ')}`);
  }

  const subArgs = { positional: wantsHelp ? ['help'] : parsed.positional.slice(1), flags: parsed.flags };
  switch (cmd) {
    case 'setup':
      return await cmdSetup(subArgs);
    case 'init':
      return cmdInit(subArgs);
    case 'sync':
      return await cmdSync(subArgs);
    case 'build':
      return await cmdBuild(subArgs);
    case 'check':
      return await cmdCheck(subArgs);
    case 'budget':
      return await cmdBudget(subArgs);
    case 'doctor':
      return await cmdDoctor(subArgs);
    case 'config':
      return await cmdConfig(subArgs);
    case 'mem':
      return cmdMem(subArgs);
    case 'file':
      return await cmdFile(subArgs);
    case 'changes':
      return cmdChanges(subArgs);
    case 'export':
      return cmdExport(subArgs);
    case 'import':
      return await cmdImport(subArgs);
    case 'recall':
      return cmdRecall(subArgs);
    case 'mcp':
      return await cmdMcp(subArgs);
    case 'connect':
      return cmdConnect(subArgs);
    case 'cloud':
      return await cmdCloud(subArgs);
    case 'git':
      return await cmdGit(subArgs);
    case 'ui':
      return await cmdUi(subArgs);
    default:
      throw new Error(`Unknown command "${cmd}". Run "korsa --help" for usage.`);
  }
}

export function isCliEntrypoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  let resolved: string;
  try {
    resolved = fs.realpathSync(argv1);
  } catch {
    resolved = path.resolve(argv1);
  }
  return moduleUrl === pathToFileURL(resolved).href;
}

const isMain = isCliEntrypoint(process.argv[1], import.meta.url);
if (isMain) {
  // A reader such as `head` closes the pipe early. The command still finishes and keeps its exit code.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
  });
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
