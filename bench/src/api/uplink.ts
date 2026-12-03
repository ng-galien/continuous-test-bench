import type { Scope } from './auth.ts';
import type { ApiDb } from './db.ts';
import { jsonRpcProtocol, JsonRpcSession } from './jsonrpc.ts';
import { connectWebSocket, type WsConnection } from './ws.ts';

export type UplinkOptions = {
  url: string;
  token: string | null;
  db: ApiDb;
  scopes: readonly Scope[];
  pollMs: number;
  after?: number | null;
  project?: string | null;
  kinds?: string[] | null;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  label?: string;
  log?: (line: string) => void;
};

export type UplinkHandle = {
  stop(): Promise<void>;
  state(): { connected: boolean; attempts: number; lastEventId: number | null };
};

/**
 * Connecteur WebSocket sortant (mode uplink) : CTB initie la connexion vers un pair distant en parlant
 * le même protocole JSON-RPC 2.0, pousse les événements du banc en temps réel et répond aux requêtes
 * entrantes (rapports, couverture, commits, tâches, sources), avec reconnexion à backoff borné et reprise.
 */
export function startUplink(options: UplinkOptions): UplinkHandle {
  const minMs = Math.max(options.reconnectMinMs ?? 200, 20);
  const maxMs = Math.max(options.reconnectMaxMs ?? 30000, minMs);
  const log = options.log ?? (() => {});
  const label = options.label ?? 'uplink';

  let stopped = false;
  let connected = false;
  let attempts = 0;
  let backoffMs = minMs;
  let lastEventId: number | null = options.after ?? null;
  let conn: WsConnection | null = null;
  let session: JsonRpcSession | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (stopped) return;
    const delay = backoffMs;
    backoffMs = Math.min(maxMs, Math.round(backoffMs * 2));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connectOnce();
    }, delay);
    retryTimer.unref?.();
  };

  const connectOnce = async () => {
    if (stopped) return;
    attempts++;
    try {
      const headers: Record<string, string> = {};
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      const ws = await connectWebSocket(options.url, { headers });
      if (stopped) {
        ws.close(1000, 'shutdown');
        return;
      }
      conn = ws;
      connected = true;
      backoffMs = minMs;

      const rpc = new JsonRpcSession(ws, {
        db: options.db,
        token: { id: 0, label, scopes: [...options.scopes], revokedAt: null },
        pollMs: options.pollMs,
        onEventDelivered: (id) => {
          lastEventId = id;
        },
      });
      session = rpc;

      ws.on('close', () => {
        connected = false;
        rpc.stop();
        if (conn === ws) conn = null;
        if (session === rpc) session = null;
        scheduleReconnect();
      });
      ws.on('error', (err: Error) => {
        log(`uplink erreur : ${err.message}`);
      });

      const sub = await rpc.subscribe({
        after: lastEventId,
        project: options.project ?? null,
        kinds: options.kinds ?? null,
        includeSummary: true,
      });
      if (lastEventId === null) lastEventId = sub.after;
      rpc.notify('uplink.hello', {
        protocol: jsonRpcProtocol,
        label,
        scopes: [...options.scopes],
        after: sub.after,
      });
    } catch (error) {
      connected = false;
      log(`uplink connexion refusée (${options.url}) : ${(error as Error).message}`);
      scheduleReconnect();
    }
  };

  void connectOnce();

  return {
    async stop() {
      stopped = true;
      connected = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      session?.stop();
      session = null;
      if (conn) {
        const current = conn;
        conn = null;
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            current.destroy();
            resolve();
          }, 500);
          t.unref?.();
          current.once('close', () => {
            clearTimeout(t);
            resolve();
          });
          current.close(1000, 'shutdown');
        });
      }
    },
    state: () => ({ connected, attempts, lastEventId }),
  };
}
