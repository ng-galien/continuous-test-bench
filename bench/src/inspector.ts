import type { V8Script } from './coverage.ts';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export type ScriptWithSource = V8Script & { source?: string };

/** Couverture prise sur le serveur ; missed dit pourquoi elle n'a pas pu l'être. */
export type TakenCoverage = ScriptWithSource[] & { missed?: string };

const taken = (scripts: ScriptWithSource[], missed?: string): TakenCoverage => Object.assign(scripts, missed ? { missed } : {});

export class ServerCoverage {
  address: string;
  private socket: WebSocket | undefined;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private connecting: Promise<void> | undefined;
  private sources = new Map<string, string>();
  private scripts = new Map<string, string>();
  /** Scripts chargés par le processus observé : adresse et heure de l'analyse par V8. */
  parsed = new Map<string, number>();
  private suspendedUntil = 0;
  generation = 0;
  pid: number | undefined;
  /** Cible de l'inspecteur jointe en dernier : son identifiant change avec le processus. */
  target: string | undefined;
  onDetach: ((reason: string) => void) | undefined;

  constructor(address: string) {
    this.address = address;
  }

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private send(method: string, params: Record<string, unknown> = {}, timeoutMs = 3000): Promise<any> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('inspecteur non connecté'));
    const id = this.nextId++;
    socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`inspecteur : ${method} sans réponse`));
      }, timeoutMs);
    });
  }

  suspend(ms: number): void {
    this.suspendedUntil = Date.now() + ms;
    this.close('suspendu');
  }

  resume(): void {
    this.suspendedUntil = 0;
  }

  /** Identifiant de la cible que sert l'inspecteur, lu sans s'y joindre ; null sans inspecteur. */
  async targetId(): Promise<string | null> {
    try {
      const targets = (await (await fetch(`http://${this.address}/json/list`, { signal: AbortSignal.timeout(1000) })).json()) as { id?: string }[];
      return targets[0]?.id ?? null;
    } catch {
      return null;
    }
  }

  async ensure(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.connected) return;
    if (Date.now() < this.suspendedUntil) throw new Error('inspecteur suspendu pendant un redémarrage');
    this.connecting = this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<void> {
    const targets = (await (await fetch(`http://${this.address}/json/list`, { signal: AbortSignal.timeout(1000) })).json()) as {
      id?: string;
      webSocketDebuggerUrl: string;
    }[];
    if (!targets[0]) throw new Error('aucune cible inspecteur');
    const socket = new WebSocket(targets[0].webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('connexion inspecteur trop lente')), 1500);
      socket.addEventListener('open', () => (clearTimeout(t), resolve()), { once: true });
      socket.addEventListener('error', () => (clearTimeout(t), reject(new Error('connexion inspecteur refusée'))), { once: true });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === 'Debugger.scriptParsed' && message.params?.url) {
        this.parsed.set(message.params.url, Date.now());
        this.scripts.set(message.params.scriptId, message.params.url);
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const p = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        if (message.error) p.reject(new Error(message.error.message));
        else p.resolve(message.result);
        return;
      }
      // Le processus observé se termine : libérer l'inspecteur pour qu'il puisse sortir.
      if (message.method === 'Runtime.executionContextDestroyed' || message.method === 'Runtime.executionContextsCleared' || message.method === 'Inspector.detached') {
        this.close(message.method);
      }
    });
    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = undefined;
      for (const p of this.pending.values()) p.reject(new Error('inspecteur fermé'));
      this.pending.clear();
    });
    this.socket = socket;
    this.sources.clear();
    this.scripts.clear();
    this.parsed.clear();
    await this.send('Runtime.enable');
    await this.send('Debugger.enable');
    await this.send('Profiler.enable');
    await this.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const evaluated = await this.send('Runtime.evaluate', { expression: 'process.pid', returnByValue: true });
    this.pid = evaluated?.result?.value;
    this.target = targets[0].id;
    this.generation++;
  }

  private async scriptSource(id: string): Promise<string> {
    const cached = this.sources.get(id);
    if (cached !== undefined) return cached;
    const result = await this.send('Debugger.getScriptSource', { scriptId: id });
    if (typeof result.scriptSource !== 'string') throw new Error('source non lisible dans l’inspecteur');
    this.sources.set(id, result.scriptSource);
    return result.scriptSource;
  }

  async inspectSources(wanted: (url: string) => boolean) {
    await this.ensure();
    const generation = this.generation;
    const scripts = await Promise.all(
      [...this.scripts].filter(([, url]) => wanted(url)).map(async ([id, url]) => ({ url, source: await this.scriptSource(id) })),
    );
    const evaluated = await this.send('Runtime.evaluate', {
      expression: '({ pid: process.pid, cwd: process.cwd() })',
      returnByValue: true,
    });
    const process = evaluated?.result?.value;
    if (!this.connected || this.generation !== generation || !Number.isInteger(process?.pid)
      || process.pid !== this.pid || typeof process.cwd !== 'string') throw new Error('processus non attesté par l’inspecteur');
    return { generation, pid: process.pid as number, cwd: process.cwd as string, scripts };
  }

  /** Couverture accumulée depuis la prise précédente ; vide avec sa raison quand l'inspecteur ne la rend pas. */
  async take(withSources: (url: string) => boolean = () => false): Promise<TakenCoverage> {
    try {
      await this.ensure();
    } catch (e) {
      return taken([], `inspecteur non joint (${(e as Error).message})`);
    }
    try {
      const result = await this.send('Profiler.takePreciseCoverage');
      const scripts = result.result as ScriptWithSource[];
      for (const s of scripts) {
        if (!s.scriptId || !withSources(s.url)) continue;
        s.source = await this.scriptSource(s.scriptId);
      }
      return taken(scripts);
    } catch (e) {
      return taken([], `couverture non lue (${(e as Error).message})`);
    }
  }

  private holder: object | null = null;
  private queue: { owner: object; resolve: () => void }[] = [];

  /**
   * Fenêtre exclusive du serveur : un seul détenteur à la fois, les autres attendent leur tour dans l'ordre d'arrivée.
   * La couverture accumulée hors fenêtre est écartée à l'entrée ; un passage de main direct n'en a pas.
   */
  async hold(owner: object): Promise<void> {
    if (this.holder === owner) return;
    if (this.holder) {
      await new Promise<void>((resolve) => this.queue.push({ owner, resolve }));
      return;
    }
    this.holder = owner;
    await this.take();
  }

  /** Couverture exécutée pendant la fenêtre du détenteur, puis la fenêtre passe au suivant ; [] pour un autre que le détenteur. */
  async release(owner: object, withSources: (url: string) => boolean = () => false): Promise<TakenCoverage> {
    if (this.holder !== owner) return taken([], 'fenêtre du serveur non détenue');
    const scripts = await this.take(withSources);
    const next = this.queue.shift();
    this.holder = next?.owner ?? null;
    if (next) {
      const same = this.queue.filter((q) => q.owner === next.owner);
      this.queue = this.queue.filter((q) => q.owner !== next.owner);
      next.resolve();
      for (const q of same) q.resolve();
    }
    return scripts;
  }

  close(reason = 'fermeture'): void {
    if (this.socket) {
      this.socket.close();
      this.socket = undefined;
      this.onDetach?.(reason);
    }
  }
}
