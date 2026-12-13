// Entry point: `npm start` or `node src/main.ts`. Stops serving on SIGINT/SIGTERM and leaves session hosts running.
import { startRunner } from './runner.ts';

// Last line of defence: report, never die silently on a stray rejection from a request or event path.
const NL = String.fromCharCode(10);
process.on('unhandledRejection', (e) =>
  process.stderr.write(`discord-agent-runner: unhandled rejection: ${String((e as Error)?.stack ?? e)}${NL}`),
);
process.on('uncaughtException', (e) => {
  process.stderr.write(`discord-agent-runner: uncaught exception: ${String(e?.stack ?? e)}${NL}`);
  process.exit(1);
});

try {
  const runner = await startRunner();
  const scheme = runner.config.tlsCert && runner.config.tlsKey ? 'https' : 'http';
  process.stderr.write(`discord-agent-runner listening on ${scheme}://${runner.config.bindAddress}:${runner.port}\n`);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    runner.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (e) {
  process.stderr.write(`discord-agent-runner: refusing to start: ${(e as Error).message}\n`);
  process.exit(1);
}
