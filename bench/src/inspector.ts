import type { V8Script } from './coverage.ts';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export class ServerCoverage {
  address: string;
  private socket: WebSocket | undefined;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private connecting: Promise<void> | undefined;
  generation = 0;
  pid: number | undefined;

  constructor(address: string) {
    this.address = address;
  }

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('inspecteur non connecté'));
    const id = this.nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`inspecteur : ${method} sans réponse`));
      }, 5000);
    });
  }

  async ensure(): Promise<void> {
    if (this.connected) return;
    if (!this.connecting) {
      this.connecting = this.open().finally(() => {
        this.connecting = undefined;
      });
    }
    return this.connecting;
  }

  private async open(): Promise<void> {
    const targets = (await (await fetch(`http://${this.address}/json/list`)).json()) as { webSocketDebuggerUrl: string }[];
    if (!targets[0]) throw new Error('aucune cible inspecteur');
    const socket = new WebSocket(targets[0].webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('connexion inspecteur refusée')), { once: true });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const p = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        if (message.error) p.reject(new Error(message.error.message));
        else p.resolve(message.result);
      }
    });
    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = undefined;
      for (const p of this.pending.values()) p.reject(new Error('inspecteur fermé'));
      this.pending.clear();
    });
    this.socket = socket;
    await this.send('Profiler.enable');
    await this.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const evaluated = await this.send('Runtime.evaluate', { expression: 'process.pid', returnByValue: true });
    this.pid = evaluated?.result?.value;
    this.generation++;
  }

  async take(): Promise<V8Script[]> {
    try {
      await this.ensure();
      const result = await this.send('Profiler.takePreciseCoverage');
      return result.result as V8Script[];
    } catch {
      return [];
    }
  }

  close(): void {
    this.socket?.close();
  }
}
