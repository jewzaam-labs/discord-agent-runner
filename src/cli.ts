// Command line of the runner (see docs/operations.md). Unknown options are refused.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseConfig } from './config.ts';
import type { Level } from './log.ts';

export interface Cli {
  help: boolean;
  dryrun: boolean;
  /** Minimum log level: --debug wins over --quiet. */
  level: Level;
  /** Absolute path (~ expanded) or undefined for <state>/runner.log. */
  logFile?: string;
}

export const USAGE = `Usage: node src/main.ts [options]

  --debug           log debug entries too
  -q, --quiet       log warnings and errors only (--debug wins)
  --log-file PATH   write the log to PATH instead of <state folder>/runner.log
  --dryrun          check config.json and report what would start; write nothing, start nothing
  -h, --help        show this help
`;

/** Throws an Error with a message fit for the operator on any unknown or malformed option. */
export function parseCli(argv: string[], home = process.env.HOME ?? process.env.USERPROFILE ?? ''): Cli {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      debug: { type: 'boolean' },
      quiet: { type: 'boolean', short: 'q' },
      'log-file': { type: 'string' },
      dryrun: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (positionals.length) throw new Error(`unexpected argument: ${positionals[0]}`);
  let logFile = values['log-file'];
  if (logFile !== undefined) {
    if (!logFile) throw new Error('--log-file needs a path');
    if (logFile === '~' || logFile.startsWith('~/') || logFile.startsWith('~' + path.sep))
      logFile = path.join(home, logFile.slice(1));
    logFile = path.resolve(logFile);
  }
  return {
    help: !!values.help,
    dryrun: !!values.dryrun,
    level: values.debug ? 'debug' : values.quiet ? 'warn' : 'info',
    logFile,
  };
}

/** --dryrun: validate config.json without creating any file or folder; returns the lines to print. */
export function dryRun(configDir: string, cli: Cli): string[] {
  const file = path.join(configDir, 'config.json');
  const exists = fs.existsSync(file);
  const raw = exists ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) : {};
  const c = parseConfig(raw);
  const tls = c.tlsCert && c.tlsKey ? 'https' : 'http';
  return [
    `[DRYRUN] ${exists ? 'config.json is valid' : 'no config.json yet; the defaults are valid'}`,
    `[DRYRUN] Would listen on ${tls}://${c.bindAddress}:${c.port}`,
    ...(exists ? [] : [`[DRYRUN] Would write ${file} and a token`]),
    `[DRYRUN] Would log to ${cli.logFile ?? 'runner.log in the state folder'} at level ${cli.level}`,
  ];
}
