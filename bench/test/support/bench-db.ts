import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../../src/cluster.ts';
import { migrate } from '../../src/db.ts';

/**
 * Base PostgreSQL jetable pour un fichier de test : grappe dans un dossier temporaire, joignable par son seul socket,
 * schéma du banc migré, jeu de règles « r1 » des captures ; `close` l'arrête et efface le dossier. Les constructeurs posent les lignes qu'un test lit :
 * projet, produit et unité, parcours, capture et pas, proposition validée et référence active, rejeu.
 */
export type BenchDb = { pool: pg.Pool; dir: string; seed: Seed; close(): Promise<void> };

export async function startBenchDb(prefix = 'ctb-test-'): Promise<BenchDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const data = path.join(dir, 'pg');
  const port = 58000 + Math.floor(Math.random() * 7000);
  const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  const bin = pgBin();
  let started = false;
  let pool: pg.Pool | undefined;
  const close = async () => {
    await pool?.end().catch(() => {});
    try {
      if (started) execFileSync(path.join(bin, 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
    execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'pg.log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
    started = true;
    execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
    pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 4 });
    await migrate(pool);
    await pool.query("insert into ruleset (hash, kind, content) values ('r1', 'rules', '{}')");
  } catch (error) {
    await close();
    throw error;
  }
  return { pool, dir, seed: seeder(pool), close };
}

export type Seed = ReturnType<typeof seeder>;

/** Constructeurs de lignes du banc ; chacun rend l'identifiant créé. */
export function seeder(pool: pg.Pool) {
  const id = async (sql: string, params: unknown[]) => (await pool.query<{ id: number }>(sql, params)).rows[0].id;
  return {
    project: (name: string, dir = `/srv/${name}`) => id('insert into project (name, dir, registered_at) values ($1, $2, now()) returning id', [name, dir]),

    /** Produit sur ces projets, avec une unité : { product, unit }. */
    async product(name: string, projects: number[], o: { repository?: string; projection?: string; unit?: string } = {}) {
      const product = await id('insert into product (name, label, repository, projection) values ($1, $1, $2, $3) returning id', [name, o.repository ?? `/srv/${name}`, o.projection ?? 'bench']);
      for (const p of projects) await pool.query('insert into product_project (product_id, project_id) values ($1, $2)', [product, p]);
      const unit = await id('insert into product_unit (product_id, name, label, ci, position) values ($1, $2, $2, true, 0) returning id', [product, o.unit ?? name]);
      return { product, unit };
    },

    journey: (name: string, project: number, o: { unit?: number | null; definition?: object } = {}) =>
      id('insert into journey (name, title, definition, project_id, unit_id) values ($1, $1, $2, $3, $4) returning id', [name, JSON.stringify(o.definition ?? { actions: [] }), project, o.unit ?? null]),

    capture: (journey: number, name: string, project: number, o: { origin?: 'session' | 'run'; finished?: boolean } = {}) =>
      id(
        `insert into capture (journey_id, journey_name, origin, rules_hash, project_id, finished_at) values ($1, $2, $3, 'r1', $4, case when $5 then now() end) returning id`,
        [journey, name, o.origin ?? 'session', project, o.finished ?? true],
      ),

    async step(capture: number, ordinal: number, o: { action?: object; outcome?: string; measures?: object; coverage?: object; trace?: string; display?: object | null; durationMs?: number } = {}) {
      await pool.query(
        `insert into capture_step (capture_id, ordinal, action, outcome, measures, coverage, trace_id, started_at, duration_ms, display)
         values ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9)`,
        [
          capture, ordinal, JSON.stringify(o.action ?? { goto: '/' }), o.outcome ?? 'done', JSON.stringify(o.measures ?? { network: [] }),
          JSON.stringify(o.coverage ?? {}), o.trace ?? `t${capture}-${ordinal}`, o.durationMs ?? 5, o.display ? JSON.stringify(o.display) : null,
        ],
      );
    },

    /** Proposition validée et référence active (la précédente du parcours remplacée) : { reference, proposal, validation }. */
    async reference(journey: number, capture: number, name: string, project: number, o: { unit?: number | null } = {}) {
      const proposal = await id(
        "insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ($1, 'reference', $2, 'agent', 'essai', '{}', 'validated', $3, $4) returning id",
        [name, capture, project, o.unit ?? null],
      );
      const validation = await id("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'relecteur', 'essai') returning id", [proposal]);
      await pool.query('update reference set replaced_at = now() where journey_id = $1 and replaced_at is null', [journey]);
      const reference = await id(
        'insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id',
        [journey, capture, proposal, validation, project],
      );
      return { reference, proposal, validation };
    },

    /** Rejeu ; outcome null le laisse en cours. */
    run: (journey: number, reference: number, capture: number, project: number, outcome: string | null = 'clean', trigger = 'agent') =>
      id(
        `insert into run (journey_id, reference_id, capture_id, trigger, project_id, outcome, finished_at) values ($1, $2, $3, $4, $5, $6, case when $6::text is null then null else now() end) returning id`,
        [journey, reference, capture, trigger, project, outcome],
      ),

    /** Parcours validé d'un coup : parcours, capture finie, référence active : { journey, capture, reference }. */
    async activeJourney(name: string, project: number, o: { unit?: number | null; definition?: object } = {}) {
      const journey = await this.journey(name, project, o);
      const capture = await this.capture(journey, name, project);
      const { reference } = await this.reference(journey, capture, name, project, { unit: o.unit });
      return { journey, capture, reference };
    },
  };
}
