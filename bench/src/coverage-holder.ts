import crypto from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';

/**
 * Porteur de mesure : tient la seule session d'inspecteur ouverte vers une application mesurée dès son démarrage et la
 * relaie au banc. Quand le banc se relance, la session reste ouverte : V8 garde la couverture précise par bloc. Sans état
 * métier : relais, scripts annoncés gardés pour le banc qui revient, mesure du démarrage gardée pour lui.
 */

/** Méthodes jamais transmises : elles rendraient la couverture au mode sans détail pour tout le processus. */
const kept = new Set(['Debugger.disable', 'Profiler.disable', 'Profiler.stopPreciseCoverage', 'Runtime.disable']);
const enables = new Set(['Runtime.enable', 'Debugger.enable', 'Profiler.enable']);

/** État que le banc confie au porteur : jonction tardive ou non, couverture du chargement (scripts serveur bruts). */
export type HeldState = { joinedLate: boolean; startup: unknown[] | null };

type Down = { socket: Duplex; send: (text: string) => void; close: () => void; resumed: boolean };

/** Serveur WebSocket minimal (RFC 6455) : trames texte, fragments, ping, fermeture. */
function accept(socket: Duplex, key: string, onText: (text: string) => void, onClose: () => void): Pick<Down, 'send' | 'close'> {
  const digest = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${digest}\r\n\r\n`);
  const frame = (opcode: number, payload: Buffer) => {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    if (n >= 126) {
      head[0] = 0x80 | opcode;
      if (n < 65536) {
        head[1] = 126;
        head.writeUInt16BE(n, 2);
      } else {
        head[1] = 127;
        head.writeBigUInt64BE(BigInt(n), 2);
      }
    }
    if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
  };
  let buffer = Buffer.alloc(0);
  let parts: Buffer[] = [];
  let closed = false;
  const end = () => {
    if (closed) return;
    closed = true;
    onClose();
  };
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let at = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = Number(buffer.readBigUInt64BE(2));
        at = 10;
      }
      const mask = masked ? buffer.subarray(at, at + 4) : null;
      if (masked) at += 4;
      if (buffer.length < at + len) return;
      const payload = Buffer.from(buffer.subarray(at, at + len));
      buffer = buffer.subarray(at + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      if (opcode === 8) {
        frame(8, Buffer.alloc(0));
        socket.end();
        return end();
      }
      if (opcode === 9) {
        frame(10, payload);
        continue;
      }
      if (opcode === 1 || opcode === 0) {
        parts.push(payload);
        if (fin) {
          const text = Buffer.concat(parts).toString('utf8');
          parts = [];
          onText(text);
        }
      }
    }
  });
  socket.on('close', end);
  socket.on('error', end);
  return {
    send: (text) => frame(1, Buffer.from(text, 'utf8')),
    close: () => {
      frame(8, Buffer.alloc(0));
      socket.end();
      end();
    },
  };
}

export async function startHolder(options: { upstream: string; port?: number; host?: string; log?: (line: string) => void }) {
  const host = options.host ?? '127.0.0.1';
  const log = options.log ?? (() => {});
  let up: WebSocket | null = null;
  let opening: Promise<WebSocket> | null = null;
  let down: Down | null = null;
  let nextId = 1;
  const pending = new Map<number, { down: Down; id: number; method: string }>();
  const enabled = new Map<string, unknown>();
  const parsed = new Map<string, unknown>();
  let held: HeldState | null = null;

  const toUp = (method: string, params: unknown, owner: { down: Down; id: number } | null) => {
    const id = nextId++;
    if (owner) pending.set(id, { ...owner, method });
    up!.send(JSON.stringify({ id, method, params: params ?? {} }));
    return id;
  };

  const dropUpstream = (reason: string) => {
    if (!up && !opening) return;
    log(`application détachée : ${reason}`);
    up = null;
    opening = null;
    enabled.clear();
    parsed.clear();
    held = null;
    pending.clear();
    // Le banc voit l'arrêt de l'application comme un détachement de l'inspecteur.
    down?.close();
    down = null;
  };

  const openUpstream = (): Promise<WebSocket> => {
    if (up) return Promise.resolve(up);
    opening ??= (async () => {
      const targets = (await (await fetch(`http://${options.upstream}/json/list`, { signal: AbortSignal.timeout(1000) })).json()) as { webSocketDebuggerUrl: string }[];
      if (!targets[0]) throw new Error('aucune cible inspecteur');
      const socket = new WebSocket(targets[0].webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('connexion inspecteur trop lente')), 1500);
        socket.addEventListener('open', () => (clearTimeout(t), resolve()), { once: true });
        socket.addEventListener('error', () => (clearTimeout(t), reject(new Error('connexion inspecteur refusée'))), { once: true });
      });
      socket.addEventListener('message', (event) => {
        const text = String(event.data);
        const message = JSON.parse(text);
        if (message.id !== undefined) {
          const p = pending.get(message.id);
          pending.delete(message.id);
          if (!p) return;
          if (enables.has(p.method) && !message.error) enabled.set(p.method, message.result);
          if (p.method === 'Debugger.enable' && !message.error) {
            // Une session tenue sans banc ne doit jamais rester arrêtée sur une instruction debugger.
            toUp('Debugger.setSkipAllPauses', { skip: true }, null);
          }
          if (down === p.down) down.send(JSON.stringify({ ...message, id: p.id }));
          return;
        }
        if (message.method === 'Debugger.scriptParsed') parsed.set(message.params.scriptId, message.params);
        down?.send(text);
        // Le processus se termine : relâcher sa session pour qu'il puisse sortir, comme le banc le fait sans porteur.
        if (message.method === 'Runtime.executionContextDestroyed' || message.method === 'Runtime.executionContextsCleared' || message.method === 'Inspector.detached') {
          socket.close();
          dropUpstream(message.method);
        }
      });
      socket.addEventListener('close', () => {
        if (up === socket) dropUpstream('session fermée');
      });
      up = socket;
      opening = null;
      log('jointe à l’application');
      return socket;
    })().catch((e) => {
      opening = null;
      throw e;
    });
    return opening;
  };

  const handle = (d: Down, text: string) => {
    const message = JSON.parse(text) as { id: number; method: string; params?: any };
    const reply = (result: unknown) => d.send(JSON.stringify({ id: message.id, result }));
    if (message.method === 'CTB.holderState') {
      if (message.params?.store) held = message.params.store as HeldState;
      return reply({ resumed: d.resumed, joinedLate: held?.joinedLate ?? null, startup: held?.startup ?? null });
    }
    if (!up) return d.send(JSON.stringify({ id: message.id, error: { code: -32000, message: 'application non jointe' } }));
    if (kept.has(message.method)) return reply({});
    if (enables.has(message.method) && enabled.has(message.method)) {
      if (message.method === 'Debugger.enable') for (const params of parsed.values()) d.send(JSON.stringify({ method: 'Debugger.scriptParsed', params }));
      return reply(enabled.get(message.method));
    }
    toUp(message.method, message.params, { down: d, id: message.id });
  };

  const server = http.createServer(async (req, res) => {
    if (req.url !== '/json/list' && req.url !== '/json') {
      res.statusCode = 404;
      return res.end();
    }
    try {
      const targets = (await (await fetch(`http://${options.upstream}/json/list`, { signal: AbortSignal.timeout(1000) })).json()) as Record<string, unknown>[];
      const address = `${host}:${(server.address() as { port: number }).port}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(targets.map((t) => ({ ...t, webSocketDebuggerUrl: `ws://${address}/${t.id}`, devtoolsFrontendUrl: undefined }))));
    } catch (e) {
      res.statusCode = 502;
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  });
  server.on('upgrade', async (req, socket: Duplex) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') return socket.destroy();
    const resumed = Boolean(up);
    try {
      await openUpstream();
    } catch (e) {
      log(`jonction refusée : ${(e as Error).message}`);
      socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return socket.destroy();
    }
    // Un seul banc à la fois : le nouveau remplace l'ancien.
    down?.close();
    const queue: string[] = [];
    let d: Down | null = null;
    const ws = accept(
      socket,
      key,
      (text) => (d ? handle(d, text) : queue.push(text)),
      () => {
        if (down === d) down = null;
        log('banc détaché');
      },
    );
    d = { socket, ...ws, resumed };
    down = d;
    log(resumed ? 'banc rejoint, session reprise' : 'banc joint');
    for (const text of queue.splice(0)) handle(d, text);
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, host, resolve));
  return {
    port: (server.address() as { port: number }).port,
    close: async () => {
      down?.close();
      up?.close();
      up = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
