// Assembles the runner: config, token, state folder, event store, manager, HTTP server.
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadToken, type Config } from './config.ts';
import { Logger, type Level } from './log.ts';
import { Manager } from './manager.ts';
import { PathPolicy } from './paths.ts';
import { hostsDir } from './host-client.ts';
import { assertOwnerOnly, configDir, ensureOwnerDir, processInfo, stateDir } from './platform.ts';
import { createRunnerServer } from './server.ts';
import { EventStore } from './store.ts';

export interface Runner {
  config: Config;
  token: string;
  manager: Manager;
  store: EventStore;
  logger: Logger;
  server: http.Server;
  port: number;
  /** Stop serving and detach from the hosts; every Claude Code session keeps running. */
  shutdown(signal?: string): Promise<void>;
}

export interface RunnerOptions {
  configDir?: string;
  stateDir?: string;
  claudeHome?: string;
  quiet?: boolean;
  /** Minimum log level, default info. */
  logLevel?: Level;
  /** Log file instead of <state>/runner.log; its folder is created if missing. */
  logFile?: string;
}

const version = (logger: Logger): string => {
  try {
    return (
      JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
        version: string;
      }
    ).version;
  } catch (e) {
    logger.write('warn', 'package.json unreadable; reporting version 0.0.0', { detail: (e as Error).message });
    return '0.0.0';
  }
};

export async function startRunner(opts: RunnerOptions = {}): Promise<Runner> {
  const cdir = opts.configDir ?? configDir();
  const sdir = opts.stateDir ?? stateDir();
  // First: main.ts logs a startup refusal to runner.log only if the state folder already exists.
  // If this fails, the refusal reaches stderr only.
  await ensureOwnerDir(sdir);
  // Host secrets and launch configs are written here, and prompt files under prompts/: owner-only before any file goes in.
  await ensureOwnerDir(hostsDir(sdir));
  await ensureOwnerDir(path.join(sdir, 'prompts'));
  const config = await loadConfig(cdir);
  const token = await loadToken(cdir);
  if (config.tlsKey) await assertOwnerOnly(config.tlsKey); // a readable private key defeats TLS: refuse to start
  // The runner's own config (token) and state (host secrets) are never deliverable or usable as cwd, even under an allowed root.
  // A root inside either folder makes PathPolicy throw, so the runner refuses to start.
  const policy = new PathPolicy(config.allowedRoots, [...config.quarantine, cdir, sdir]);
  if (opts.logFile) fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
  const logger = new Logger(sdir, opts.quiet, { level: opts.logLevel, file: opts.logFile });
  logger.write('debug', 'config loaded', {
    cap: config.cap,
    idleMinutes: config.idleMinutes,
    roots: config.allowedRoots.length,
  });
  const store = new EventStore(sdir, Date.now, logger);
  // The own-identity lookup can fail transiently under load (PowerShell start-up); retry before refusing to start.
  let me = await processInfo(process.pid);
  for (let i = 0; !me && i < 2; i++) me = await processInfo(process.pid);
  if (!me) throw new Error('cannot determine the identity of the runner process');
  const manager = new Manager({
    config,
    policy,
    store,
    logger,
    stateDir: sdir,
    owner: me.owner,
    claudeHome: opts.claudeHome,
  });
  // Bind the port BEFORE touching the hosts: a second runner that cannot bind must not have taken the hosts over from the
  // running one (a host drops its previous client when a new one authenticates). Routes answer 503 until the reattach is done.
  let ready = false;
  const server = createRunnerServer({ config, manager, store, token, version: version(logger), ready: () => ready });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.bindAddress, resolve);
    });
    await manager.reattachAll();
  } catch (e) {
    server.closeAllConnections();
    if (server.listening) server.close();
    await manager.shutdown().catch(() => {}); // detach from whatever was attached; the hosts keep running
    throw e;
  }
  ready = true;
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : config.port;
  const prune = setInterval(() => {
    try {
      store.prune();
    } catch (e) {
      logger.write('warn', 'event prune failed', { detail: (e as Error).message });
    }
  }, 3600 * 1000);
  prune.unref();
  logger.write('info', 'runner started', { bind: config.bindAddress, port, tls: !!(config.tlsCert && config.tlsKey) });

  return {
    config,
    token,
    manager,
    store,
    logger,
    server,
    port,
    async shutdown(signal) {
      logger.write('info', 'runner stopping', signal ? { signal } : {});
      clearInterval(prune);
      await manager.shutdown();
      server.closeStreams();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      logger.write('info', 'runner stopped');
    },
  };
}
