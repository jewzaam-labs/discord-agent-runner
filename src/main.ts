// Entry point: `npm start` or `node src/main.ts`. Stops serving on SIGINT/SIGTERM and leaves session hosts running.
import { startRunner } from './runner.ts';

try {
  const runner = await startRunner();
  const scheme = runner.config.tlsCert ? 'https' : 'http';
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
