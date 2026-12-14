// Entry point: `npm start` or `node src/main.ts`. Stops serving on SIGINT/SIGTERM and leaves session hosts running.
import fs from 'node:fs';
import { dryRun, parseCli, USAGE, type Cli } from './cli.ts';
import { Logger } from './log.ts';
import { configDir, stateDir } from './platform.ts';
import { startRunner } from './runner.ts';

const NL = String.fromCharCode(10);
const stack = (e: unknown) => String((e as Error)?.stack ?? e);

let cli: Cli;
try {
  cli = parseCli(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`Error: ${(e as Error).message}${NL}${USAGE}`);
  process.exit(2);
}
if (cli.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (cli.dryrun) {
  try {
    process.stdout.write(dryRun(configDir(), cli).join(NL) + NL);
    process.exit(0);
  } catch (e) {
    process.stderr.write(`Error: ${(e as Error).message}${NL}`);
    process.exit(1);
  }
}

// Best effort: startRunner creates the owner-only state folder before anything can refuse; if that failed, stderr is all we have.
let logger: Logger | null = null;
const errorLog = (msg: string, e: unknown) => {
  try {
    if (!logger) {
      const dir = stateDir();
      if (!fs.existsSync(dir)) return;
      logger = new Logger(dir, true, { file: cli.logFile });
    }
    logger.write('error', msg, { detail: stack(e) });
  } catch {
    /* the stderr line is the fallback */
  }
};

// Last line of defence: report, never die silently on a stray rejection from a request or event path.
process.on('unhandledRejection', (e) => {
  process.stderr.write(`discord-agent-runner: unhandled rejection: ${stack(e)}${NL}`);
  errorLog('unhandled rejection', e);
});
process.on('uncaughtException', (e) => {
  process.stderr.write(`discord-agent-runner: uncaught exception: ${stack(e)}${NL}`);
  errorLog('uncaught exception', e);
  process.exit(1);
});

try {
  const runner = await startRunner({ logLevel: cli.level, logFile: cli.logFile });
  logger = runner.logger;
  const scheme = runner.config.tlsCert && runner.config.tlsKey ? 'https' : 'http';
  process.stderr.write(`discord-agent-runner listening on ${scheme}://${runner.config.bindAddress}:${runner.port}\n`);
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    runner.shutdown(signal).then(
      () => process.exit(0),
      (e: unknown) => {
        errorLog('shutdown failed', e);
        process.exit(1);
      },
    );
    setTimeout(() => {
      runner.logger.write('warn', 'forced exit after shutdown timeout', { signal });
      process.exit(1);
    }, 10000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
} catch (e) {
  process.stderr.write(`discord-agent-runner: refusing to start: ${(e as Error).message}\n`);
  errorLog('refusing to start', e);
  process.exit(1);
}
