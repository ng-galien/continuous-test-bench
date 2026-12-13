import path from 'node:path';
import { ports } from '../config.ts';
import { checkContract, type PortUse } from './contract.ts';
import type { Fault } from './versions.ts';

/** Ports du banc, que nul projet n'emploie : base, MCP, OTLP, écran, API d'intégration. */
export function benchPorts(): Record<string, number> {
  return { ...ports };
}

/** Ports d'un projet, tirés de son contrat. */
export type ProjectPorts = { dir: string; name: string | null; file: string; ports: PortUse[] };

/** Collisions : un port employé par deux projets sur le même hôte, deux fois par un projet, ou par un projet local et le banc. */
export function collisionsOf(projects: ProjectPorts[], bench: Record<string, number> = benchPorts()): Fault[] {
  const out: Fault[] = [];
  const seen = new Map<string, { who: string; project: string; role: string }>();
  for (const [service, port] of Object.entries(bench)) seen.set(`loopback:${port}`, { who: `le banc (${service})`, project: '', role: service });
  for (const p of projects) {
    for (const use of p.ports) {
      const key = `${use.host ?? 'loopback'}:${use.port}`;
      const prev = seen.get(key);
      const who = `${p.name ?? path.basename(p.dir)} (${use.role}, ${use.key})`;
      if (prev && !(prev.project === p.dir && prev.role === use.role)) out.push({ file: p.file, key: use.key, message: `port ${use.port} aussi employé par ${prev.who}` });
      else if (!prev) seen.set(key, { who, project: p.dir, role: use.role });
    }
  }
  return out;
}

/** Collisions de ports entre les projets de ces dossiers et avec le banc, d'après leurs seuls contrats. */
export function portCollisions(dirs: string[], bench: Record<string, number> = benchPorts()): Fault[] {
  return collisionsOf(
    dirs.map((d) => {
      const dir = path.resolve(d);
      const c = checkContract(dir);
      return { dir, name: c.contract?.name ?? null, file: c.file, ports: c.ports };
    }),
    bench,
  );
}
