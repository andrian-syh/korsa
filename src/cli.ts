#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { boolFlag, parseArgs } from './cli/args.js';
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
  korsa setup [--vault <dir>] [--device-id <slug>] [--sync gdrive,git] [--connect antigravity,claude-code,codex,opencode] [--yes]
  korsa init [dir] [--project <slug>] [--sync gdrive,git] [--targets ...]
  korsa sync [--vault <dir>] [--workspace <dir>] [--project <slug>] [--scope project|global] [--claude-native-memory] [--strict] [--dry-run]
  korsa build [--out <dir>] [--strict]
  korsa check [--strict] [--json]
  korsa budget [--json]
  korsa doctor [--json]
  korsa config <list|get|set|unset> ...
  korsa mem <add|patch|compact|decide|handoff|log> ...
  korsa file <new|rename|delete|history|restore> ...
  korsa export <folder|file.zip|file.md|file.json> [--scope vault|project|memory] [--files a,b] [--force]
  korsa import <file|folder> ... [--replace] [--dry-run]
  korsa recall <query> [--limit n] [--max-tokens n] [--compact] [--refs a,b] [--json]
  korsa mcp [--vault <dir>] [--project <slug>]
  korsa connect <antigravity|claude-code|codex|opencode> [--plugin] [--out <dir>] [--vault <dir>] [--project <slug>]
  korsa cloud <login|logout|status|sync|conflicts|resolve> ...
  korsa git <status|install-hooks|check-commit|sync> ...
  korsa ui [--port 4377] [--vault <dir>] [--no-open]
  korsa ui stop [--port 4377]
  korsa ui autostart <on|off|status> [--port 4377] [--vault <dir>]
`;

export async function runCli(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (boolFlag(parsed.flags, 'version')) {
    console.log(KORSA_VERSION);
    return 0;
  }

  const cmd = parsed.positional[0];
  if (!cmd || cmd === 'help' || boolFlag(parsed.flags, 'help')) {
    console.log(HELP_TEXT.trimEnd());
    return 0;
  }

  const subArgs = { positional: parsed.positional.slice(1), flags: parsed.flags };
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
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
