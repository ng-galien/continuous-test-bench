import { executedLines, type V8Function, type V8Script } from './coverage.ts';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export type ScriptWithSource = V8Script & { source?: string };

/** Lignes exécutées au chargement d'un script, sur la source que le processus a chargée. */
export type StartupScript = { source: string; lines: number[]; functions?: V8Function[] };

/** Couverture prise sur le serveur ; missed dit pourquoi elle n'a pas pu l'être. */
export type TakenCoverage = ScriptWithSource[] & { missed?: string };

const taken = (scripts: ScriptWithSource[], missed?: string): TakenCoverage => Object.assign(scripts, missed ? { missed } : {});

export class ServerCoverage {
  private resolveAddress: () => string;
  /** Adresse de l'inspecteur : celle du porteur de mesure quand il tient l'application, sinon celle de l'application. */
  get address(): string {
    return this.resolveAddress();
  }
  set address(value: string) {
    this.resolveAddress = () => value;
  }
  /** Session tenue par un porteur de mesure : elle survit à la relance du banc. */
  held = false;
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
  /** Scripts serveur du projet, par adresse : sert à savoir si le processus attend l'inspecteur avant son premier code. */
  private isServerScript: ((url: string) => boolean) | undefined;
  /** Jonction faite avant le premier code du processus : la prochaine prise est la couverture de son chargement. */
  startupPending = false;
  /** Couverture du chargement du processus joint, par adresse ; null quand le banc s'est joint après le démarrage. */
  startup: Map<string, StartupScript> | null = null;
  /**
   * Jonction faite après le chargement des scripts serveur du projet : V8 ne rend, pour les fonctions déjà compilées, que
   * leur appel sans leurs blocs, ni un arrêt-redémarrage de la couverture ni un ramasse-miettes n'y changent rien. La mesure
   * à la ligne revient au redémarrage de l'application.
   */
  joinedLate = false;

  constructor(address: string | (() => string), isServerScript?: (url: string) => boolean) {
    this.resolveAddress = typeof address === 'string' ? () => address : address;
    this.isServerScript = isServerScript;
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
    this.startup = null;
    this.startupPending = false;
    await this.send('Runtime.enable');
    await this.send('Debugger.enable');
    // Debugger.enable annonce les scripts déjà analysés : aucun script serveur du projet, le processus attend l'inspecteur.
    const before = this.isServerScript ? ![...this.parsed.keys()].some(this.isServerScript) : false;
    await this.send('Profiler.enable');
    await this.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    // Porteur de mesure : une session reprise garde le détail par bloc et la mesure du chargement d'avant la relance du banc.
    const holder = (await this.send('CTB.holderState').catch(() => null)) as { resumed: boolean; joinedLate: boolean | null; startup: ScriptWithSource[] | null } | null;
    this.held = Boolean(holder);
    if (holder?.resumed && holder.joinedLate !== null) {
      this.startupPending = false;
      this.joinedLate = holder.joinedLate;
      this.startup = holder.startup ? await this.startupFrom(holder.startup) : null;
    } else {
      this.startupPending = before;
      this.joinedLate = Boolean(this.isServerScript) && !before;
      if (this.held && !before) await this.send('CTB.holderState', { store: { joinedLate: this.joinedLate, startup: null } }).catch(() => null);
    }
    // Sans effet sur un processus déjà en marche ; libère un processus lancé avec --inspect-wait, qui n'évalue rien avant.
    await this.send('Runtime.runIfWaitingForDebugger');
    // Un processus tout juste libéré n'a pas encore son objet process : réessayer un court instant.
    this.pid = undefined;
    for (let i = 0; i < 40 && !Number.isInteger(this.pid); i++) {
      if (i) await new Promise((r) => setTimeout(r, 50));
      const evaluated = await this.send('Runtime.evaluate', { expression: 'process.pid', returnByValue: true });
      this.pid = evaluated?.result?.value;
    }
    this.target = targets[0].id;
    this.generation++;
  }

  /** Couverture du chargement, par adresse, sur la source que le processus a chargée. */
  private async startupFrom(scripts: ScriptWithSource[]): Promise<Map<string, StartupScript>> {
    const measured = new Map<string, StartupScript>();
    for (const s of scripts) {
      if (!s.scriptId || !s.url || !this.isServerScript?.(s.url)) continue;
      const source = await this.scriptSource(s.scriptId);
      measured.set(s.url, { source, lines: executedLines(source, s.functions).lines, functions: s.functions });
    }
    return measured;
  }

  /** Prend la couverture du chargement si elle est attendue ; sans effet sinon. */
  async settleStartup(): Promise<void> {
    if (this.startupPending && this.connected) await this.take();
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
    const startup = this.startupPending;
    this.startupPending = false;
    try {
      const result = await this.send('Profiler.takePreciseCoverage');
      const scripts = result.result as ScriptWithSource[];
      if (startup) {
        // Première prise après une jonction avant le premier code : couverture du chargement, attribuée à aucun pas.
        const own = scripts.filter((s) => s.scriptId && s.url && this.isServerScript?.(s.url));
        this.startup = await this.startupFrom(own);
        if (this.held) await this.send('CTB.holderState', { store: { joinedLate: false, startup: own } }, 10000).catch(() => null);
        return taken([]);
      }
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
    if (!this.connected) await this.ensure().catch(() => {});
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
