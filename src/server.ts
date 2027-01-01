// HTTP API v1 (docs/architecture/api.md): node:http(s), bearer auth, JSON bodies, SSE events.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { checkBearer, type Config } from './config.ts';
import type { Manager } from './manager.ts';
import { isSessionKey } from './ids.ts';
import { RunnerError } from './paths.ts';
import type { EventStore, RunnerEvent } from './store.ts';
import { fetchFile, stageUpload } from './sandbox-files.ts';

export interface ServerOptions {
  config: Config;
  manager: Manager;
  store: EventStore;
  token: string;
  version: string;
  /** False while the runner is still reattaching to its hosts: every route but health answers 503. */
  ready?: () => boolean;
  /** Test hook: SSE backlog (bytes) above which a slow client is dropped. */
  sseBacklogMax?: number;
}

const MAX_BODY = 4 * 1024 * 1024;
const MAX_SSE_BACKLOG = 8 * 1024 * 1024;
const KEEPALIVE_MS = 15000;
const REFUSED_LOG_MS = 60000; // one log line per status and remote address per interval
const REFUSED_LOG_MAX = 1000;
const PATH_LOG_MAX = 200;

type Handler = (key: string, body: unknown) => { status: number; body?: unknown };

export function createRunnerServer(o: ServerOptions): http.Server & { closeStreams(): void } {
  const { manager, store } = o;
  const streams = new Set<http.ServerResponse>();
  let sseDropped = 0;
  const refusedLogged = new Map<string, number>(); // "status|remote address" -> last log time (bounded)
  // A refused request leaves a trace: method, path without the query, status and remote address; never a header or the body.
  const logRefused = (msg: string, status: number, req: http.IncomingMessage) => {
    const remote = req.socket.remoteAddress ?? '';
    const k = `${status}|${remote}`;
    const now = Date.now();
    if (now - (refusedLogged.get(k) ?? -Infinity) < REFUSED_LOG_MS) return;
    refusedLogged.delete(k);
    if (refusedLogged.size >= REFUSED_LOG_MAX) refusedLogged.delete(refusedLogged.keys().next().value as string);
    refusedLogged.set(k, now);
    manager.o.logger.write('warn', msg, {
      method: req.method,
      path: (req.url ?? '').split('?')[0]!.slice(0, PATH_LOG_MAX),
      status,
      remote,
    });
  };

  const send = (res: http.ServerResponse, status: number, body?: unknown, close = false) => {
    if (res.headersSent) return;
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(data),
      'cache-control': 'no-store',
      ...(close ? { connection: 'close' } : {}),
    });
    // The unread request body is abandoned (readBody drains it). Close only once the response is flushed AND the client has
    // finished sending: closing earlier makes the kernel reset the connection and the client never reads the response.
    // A client that keeps sending gets 10 s.
    res.end(
      data,
      close
        ? () => {
            const sock = res.socket;
            if (!sock || res.req.complete) return void sock?.destroySoon();
            const t = setTimeout(() => sock.destroy(), 10_000);
            t.unref();
            res.req.once('end', () => {
              clearTimeout(t);
              sock.destroySoon();
            });
          }
        : undefined,
    );
  };

  const readBody = (req: http.IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let n = 0;
      let over = false;
      req.on('data', (c: Buffer) => {
        if (over) return;
        n += c.length;
        if (n > MAX_BODY) {
          over = true;
          chunks.length = 0;
          req.resume(); // discard the rest, so closing the socket later does not reset the connection before the 413 is read
          reject(new RunnerError(413, 'body too large'));
        } else chunks.push(c);
      });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) return resolve({});
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new RunnerError(400, 'body is not valid JSON'));
        }
      });
      req.on('error', reject);
    });

  const sseWrite = (res: http.ServerResponse, e: RunnerEvent) => {
    if (res.destroyed) return;
    if (res.writableLength > (o.sseBacklogMax ?? MAX_SSE_BACKLOG)) {
      // a client that cannot keep up reconnects with since=
      sseDropped++;
      manager.o.logger.write('warn', 'SSE client dropped: backlog overflow', {
        remote: res.socket?.remoteAddress,
        lastSeq: e.seq,
        backlog: res.writableLength,
      });
      return void res.destroy();
    }
    res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
  };

  const events = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => {
    const raw = url.searchParams.get('since') ?? (req.headers['last-event-id'] as string | undefined);
    let backlog: RunnerEvent[] = [];
    if (raw !== null && raw !== undefined) {
      if (!/^\d+$/.test(raw)) throw new RunnerError(400, 'since must be a sequence number');
      const r = store.replay(Number(raw));
      if (!r) return send(res, 410, { error: 'since is older than the replay buffer; re-read GET /v1/sessions' });
      backlog = r;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(': ok\n\n');
    for (const e of backlog) sseWrite(res, e);
    // Replay and subscribe happen in one tick, so no event falls between them.
    const sub = (e: RunnerEvent) => sseWrite(res, e);
    store.subscribers.add(sub);
    streams.add(res);
    const ka = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
    res.on('close', () => {
      clearInterval(ka);
      store.subscribers.delete(sub);
      streams.delete(res);
    });
  };

  const sessionRoutes: Record<string, Record<string, Handler>> = {
    '': {
      PUT: (key, body) => {
        const { session, created } = manager.put(key, body);
        return { status: created ? 201 : 200, body: session.view() };
      },
      GET: (key) => ({ status: 200, body: manager.get(key).view() }),
      DELETE: (key) => {
        manager.delete(key);
        return { status: 204 };
      },
    },
    messages: { POST: (key, body) => ({ status: 202, body: { queued: manager.message(key, body) } }) },
    answer: {
      POST: (key, body) => {
        manager.answer(key, body);
        return { status: 202 };
      },
    },
    interrupt: {
      POST: (key) => {
        manager.interrupt(key);
        return { status: 202 };
      },
    },
    stop: {
      POST: (key) => {
        manager.stop(key);
        return { status: 202 };
      },
    },
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://runner');
    const method = req.method ?? 'GET';
    const authed = checkBearer(req.headers.authorization, o.token);

    if (url.pathname === '/v1/health' && method === 'GET') {
      const ok = !manager.closing;
      if (!authed) return send(res, ok ? 200 : 503, { ok });
      return send(res, ok ? 200 : 503, {
        ok,
        version: o.version,
        live: manager.liveCount,
        cap: o.config.cap,
        files: o.config.backend === 'openshell',
        sseDropped,
      });
    }
    if (!authed) {
      logRefused('unauthorized request', 401, req);
      return send(res, 401, { error: 'missing or wrong bearer token' });
    }
    if (manager.closing) return send(res, 503, { error: 'runner is shutting down' });
    if (o.ready && !o.ready()) return send(res, 503, { error: 'runner is starting' });

    if (url.pathname === '/v1/events' && method === 'GET') return events(req, res, url);
    if (url.pathname === '/v1/sessions' && method === 'GET') return send(res, 200, manager.list());

    // Files of a sandbox session (sandbox-files.ts): byte bodies, so outside the JSON routes below. Other backends: not found.
    const fm = /^\/v1\/sessions\/([^/]+)\/(file|upload)$/.exec(url.pathname);
    if (
      fm &&
      o.config.backend === 'openshell' &&
      o.config.openshell &&
      (fm[2] === 'file' ? method === 'GET' : method === 'PUT')
    ) {
      let k = '';
      try {
        k = decodeURIComponent(fm[1] ?? '');
      } catch {
        /* invalid below */
      }
      if (!isSessionKey(k)) return send(res, 400, { error: 'invalid key' });
      const sessionId = manager.get(k).rec.sessionId;
      if (fm[2] === 'file')
        return fetchFile(o.config.openshell, sessionId, url.searchParams.get('path') ?? '', res, (msg, f) =>
          manager.o.logger.write('warn', msg, { key: k, ...f }),
        );
      const p = await stageUpload(manager.o.stateDir, sessionId, url.searchParams.get('name') ?? '', req);
      return send(res, 201, { path: p });
    }

    const m = /^\/v1\/sessions\/([^/]+)(?:\/([a-z]+))?$/.exec(url.pathname);
    // own properties only: a path word such as "constructor" must not resolve to an inherited member
    const route = m ? (Object.hasOwn(sessionRoutes, m[2] ?? '') ? sessionRoutes[m[2] ?? ''] : undefined) : undefined;
    const handler = route && Object.hasOwn(route, method) ? route[method] : undefined;
    if (!m || !handler) return send(res, 404, { error: 'not found' });
    let key = '';
    try {
      key = decodeURIComponent(m[1] ?? '');
    } catch {
      /* invalid below */
    }
    if (!isSessionKey(key)) return send(res, 400, { error: 'invalid key' });
    const body = method === 'PUT' || method === 'POST' ? await readBody(req) : undefined;
    const r = handler(key, body);
    send(res, r.status, r.body);
  };

  const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    // Every other 4xx (400, 404, 409, 410, 413, ...) is logged once the response is out; 401 is logged where it is decided.
    res.on('finish', () => {
      if (res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 401)
        logRefused('request refused', res.statusCode, req);
    });
    handle(req, res).catch((e: unknown) => {
      if (e instanceof RunnerError) return send(res, e.status, { error: e.message }, e.status === 413);
      send(res, 500, { error: 'internal error' }); // details stay out of responses
      manager.o.logger.write('error', 'request failed', {
        method: req.method,
        path: (req.url ?? '').split('?')[0],
        remote: req.socket.remoteAddress,
        detail: String((e as Error)?.stack ?? e),
      });
    });
  };

  const { config } = o;
  const server =
    config.tlsCert && config.tlsKey
      ? https.createServer({ cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey) }, listener)
      : http.createServer(listener);
  return Object.assign(server, {
    closeStreams() {
      for (const r of streams) r.end();
      streams.clear();
    },
  });
}
