// Charge une base de banc jetable à un volume de production, pour mesurer les accès du banc à sa base.
// Les lignes sont multipliées à partir de celles déjà présentes (copie d'une base de travail restaurée par pg_restore) :
// parcours avec références, rejeux avec captures, pas, écarts et traces, sessions, changements et réponses, événements,
// retours, tâches et propositions en attente. Contenus réels, identifiants et dates nouveaux.
//
// CTB_STATE_DIR=<dossier jetable> CTB_PG_PORT=<port> node scripts/load-bench-db.ts [options]
//   --journeys 400        parcours au total, copies des parcours qui ont une référence active
//   --runs 150000         rejeux ajoutés, copies des rejeux clos
//   --run-steps 4         pas gardés par rejeu copié (ordinaux 1 à n)
//   --spans 2000000       traces au total
//   --deviations 1000000  écarts au total
//   --events 500000       événements au total
//   --sessions 50         copies de chaque session enregistrée
//   --changes 3000        changements de code au total, avec leur réponse
//   --feedback 2000       retours au total
//   --jobs 20000          tâches closes ajoutées
//   --pending 40          propositions de remplacement en attente ajoutées
//
// Refuse le dossier d'état par défaut, le port 5470 et une base déjà chargée.
import path from 'node:path';
import pg from 'pg';
import { pgDir, ports, root, stateDir } from '../bench/src/config.ts';

const option = (name: string, def: number) => {
  const at = process.argv.indexOf(`--${name}`);
  const value = at < 0 ? def : Number(process.argv[at + 1]);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} : entier positif attendu.`);
  return value;
};
const target = {
  journeys: option('journeys', 400),
  runs: option('runs', 150000),
  runSteps: option('run-steps', 4),
  spans: option('spans', 2000000),
  deviations: option('deviations', 1000000),
  events: option('events', 500000),
  sessions: option('sessions', 50),
  changes: option('changes', 3000),
  feedback: option('feedback', 2000),
  jobs: option('jobs', 20000),
  pending: option('pending', 40),
};

if (path.resolve(stateDir) === path.resolve(root) || ports.pg === 5470) {
  console.error(`Base refusée : ${stateDir}, port ${ports.pg}. Donnez CTB_STATE_DIR et CTB_PG_PORT d'une instance jetable.`);
  process.exit(2);
}

const db = new pg.Client({ host: pgDir, port: ports.pg, user: 'bench', database: 'bench' });
await db.connect();
await db.query('set synchronous_commit = off');
await db.query("set statement_timeout = '0'");

const scalar = async (sql: string, params: unknown[] = []) => Number(Object.values((await db.query(sql, params)).rows[0] ?? { n: 0 })[0] ?? 0);

async function step(label: string, sql: string, params: unknown[] = []) {
  const t = Date.now();
  const r = await db.query(sql, params);
  console.log(`${label} : ${r.rowCount ?? 0} lignes, ${((Date.now() - t) / 1000).toFixed(1)} s`);
}

/** Colonnes d'une table hors `id`, dans l'ordre ; `over` remplace l'expression de copie d'une colonne. */
async function columns(table: string, over: Record<string, string>, alias: string) {
  const { rows } = await db.query<{ column_name: string }>(
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name <> 'id' order by ordinal_position",
    [table],
  );
  const names = rows.map((r) => r.column_name);
  return { list: names.join(', '), values: names.map((c) => over[c] ?? `${alias}.${c}`).join(', ') };
}

if ((await scalar("select count(*) from journey where name ~ '-k[0-9]+($|@)'")) > 0) {
  console.error('Base déjà chargée : des copies de parcours existent.');
  process.exit(2);
}
const sources = await scalar('select count(*) from journey j join reference r on r.journey_id = j.id and r.replaced_at is null');
if (!sources) {
  console.error('Aucun parcours avec référence active à copier : restaurez d\'abord une base de banc.');
  process.exit(2);
}

await db.query('begin');

// Parcours : k copies de chaque parcours à référence active, chacune avec sa proposition, sa validation et sa référence.
const copies = Math.max(0, Math.ceil((target.journeys - (await scalar('select count(*) from journey'))) / sources));
await db.query(`create temp table jsrc as
  select j.id as journey_id, r.id as reference_id, r.capture_id, r.selection_capture_id, r.proposal_id, r.validation_id
    from journey j join reference r on r.journey_id = j.id and r.replaced_at is null`);
await db.query(`create temp table jmap as
  select s.*, k, nextval('journey_id_seq')::int as new_journey, nextval('proposal_id_seq')::int as new_proposal,
         nextval('validation_id_seq')::int as new_validation, nextval('reference_id_seq')::int as new_reference
    from jsrc s cross join generate_series(1, $1::int) k`, [copies]);
const copyName = (col: string) => `case when position('@' in ${col}) > 0 then split_part(${col}, '@', 1) || '-k' || m.k || '@' || split_part(${col}, '@', 2) else ${col} || '-k' || m.k end`;
let c = await columns('journey', { name: copyName('j.name') }, 'j');
await step('parcours', `insert into journey (id, ${c.list}) select m.new_journey, ${c.values} from jmap m join journey j on j.id = m.journey_id`);
c = await columns('proposal', { journey_name: copyName('p.journey_name') }, 'p');
await step('propositions des références', `insert into proposal (id, ${c.list}) select m.new_proposal, ${c.values} from jmap m join proposal p on p.id = m.proposal_id`);
c = await columns('validation', { proposal_id: 'm.new_proposal' }, 'v');
await step('validations', `insert into validation (id, ${c.list}) select m.new_validation, ${c.values} from jmap m join validation v on v.id = m.validation_id`);
c = await columns('reference', { journey_id: 'm.new_journey', proposal_id: 'm.new_proposal', validation_id: 'm.new_validation', replaced_by: 'null' }, 'r');
await step('références', `insert into reference (id, ${c.list}) select m.new_reference, ${c.values} from jmap m join reference r on r.id = m.reference_id`);
await db.query(`insert into jmap select s.*, 0, s.journey_id, s.proposal_id, s.validation_id, s.reference_id from jsrc s`);
await db.query('create index on jmap (journey_id, k)');
await db.query('analyze jmap');

// Rejeux : copies des rejeux clos des parcours copiés, chacune sur un parcours (original ou copie), datées sur les jours passés.
await db.query(`create temp table rsrc as
  select row_number() over (order by r.id) - 1 as rn, r.id as run_id, r.capture_id, r.journey_id, c.started_at as capture_started
    from run r join capture c on c.id = r.capture_id join jsrc s on s.journey_id = r.journey_id where r.finished_at is not null`);
const runSources = await scalar('select count(*) from rsrc');
await db.query(`create temp table plan as
  select g, s.run_id, s.capture_id as src_capture, s.capture_started, m.new_journey, m.new_reference, m.k,
         nextval('capture_id_seq')::int as new_capture, nextval('run_id_seq')::int as new_run,
         now() - (($1::int - g) * interval '20 seconds') as at
    from generate_series(1, $1::int) g
    join rsrc s on s.rn = g % $2::int
    join jmap m on m.journey_id = s.journey_id and m.k = g % ($3::int + 1)`, [target.runs, runSources, copies]);
await db.query('create index on plan (src_capture)');
await db.query('analyze plan');
c = await columns('capture', { journey_id: 'p.new_journey', journey_name: 'j.name', started_at: 'p.at', finished_at: 'p.at + (c.finished_at - c.started_at)', mission_id: 'null' }, 'c');
await step('captures des rejeux', `insert into capture (id, ${c.list}) select p.new_capture, ${c.values} from plan p join capture c on c.id = p.src_capture join journey j on j.id = p.new_journey`);
c = await columns('run', { journey_id: 'p.new_journey', reference_id: 'p.new_reference', capture_id: 'p.new_capture', started_at: 'p.at', finished_at: 'p.at + (r.finished_at - r.started_at)', mission_id: 'null' }, 'r');
await step('rejeux', `insert into run (id, ${c.list}) select p.new_run, ${c.values} from plan p join run r on r.id = p.run_id`);
c = await columns('capture_step', { capture_id: 'p.new_capture', trace_id: "s.trace_id || '-' || p.g", started_at: 'p.at + (s.started_at - p.capture_started)' }, 's');
await step('pas des rejeux', `insert into capture_step (${c.list}) select ${c.values} from plan p join capture_step s on s.capture_id = p.src_capture and s.ordinal <= $1`, [target.runSteps]);
c = await columns('run_step', { run_id: 'p.new_run' }, 'x');
await step('pas comparés', `insert into run_step (${c.list}) select ${c.values} from plan p join run_step x on x.run_id = p.run_id and x.ordinal <= $1`, [target.runSteps]);

// Écarts : ceux du rejeu source, répétés jusqu'au volume visé.
const perRound = await scalar('select count(*) from plan p join deviation d on d.run_id = p.run_id and d.ordinal <= $1', [target.runSteps]);
const rounds = perRound ? Math.max(0, Math.ceil((target.deviations - (await scalar('select count(*) from deviation'))) / perRound)) : 0;
c = await columns('deviation', { run_id: 'p.new_run', trace_id: "d.trace_id || '-' || p.g" }, 'd');
await step(`écarts (${rounds} tours)`, `insert into deviation (${c.list}) select ${c.values} from plan p join deviation d on d.run_id = p.run_id and d.ordinal <= $1 cross join generate_series(1, $2::int)`, [target.runSteps, rounds]);

// Sessions : copies des captures de session et de leurs pas.
await db.query(`create temp table splan as
  select c.id as src_capture, g, nextval('capture_id_seq')::int as new_capture, c.started_at - (g * interval '1 day') as at
    from capture c cross join generate_series(1, $1::int) g where c.origin = 'session'`, [target.sessions]);
c = await columns('capture', { started_at: 'p.at', finished_at: 'p.at + (c.finished_at - c.started_at)', mission_id: 'null' }, 'c');
await step('captures de session', `insert into capture (id, ${c.list}) select p.new_capture, ${c.values} from splan p join capture c on c.id = p.src_capture`);
c = await columns('capture_step', { capture_id: 'p.new_capture', trace_id: "s.trace_id || '-s' || p.g", started_at: 'p.at + (s.started_at - c.started_at)' }, 's');
await step('pas de session', `insert into capture_step (${c.list}) select ${c.values} from splan p join capture c on c.id = p.src_capture join capture_step s on s.capture_id = p.src_capture`);

// Traces : les premières traces de chaque pas source, sous la trace du pas copié.
const stepCopies = await scalar('select count(*) from plan p join capture_step s on s.capture_id = p.src_capture and s.ordinal <= $1', [target.runSteps]);
const spansNeeded = Math.max(0, target.spans - (await scalar('select count(*) from span')));
// Une trace source peut porter moins de traces que la part visée : marge de deux par pas, total borné au volume visé.
const perTrace = stepCopies ? Math.ceil(spansNeeded / stepCopies) + 2 : 0;
c = await columns('span', { trace_id: "t.trace_id || '-' || p.g" }, 't');
await step(`traces (${perTrace} au plus par pas)`, `insert into span (${c.list})
  select ${c.values} from plan p join capture_step s on s.capture_id = p.src_capture and s.ordinal <= $1
    join lateral (select * from span x where x.trace_id = s.trace_id order by x.start_ns limit $2) t on true
   limit $3`, [target.runSteps, perTrace, spansNeeded]);

// Changements de code et leurs réponses.
const changeCopies = Math.max(0, target.changes - (await scalar('select count(*) from code_change')));
await db.query(`create temp table cplan as
  select c.id as src, g, nextval('code_change_id_seq')::int as new_change, now() - (($1::int - g) * interval '15 minutes') as at
    from generate_series(1, $1::int) g join (select id, row_number() over (order by id) - 1 as rn from code_change) c on c.rn = g % $2::int`, [changeCopies, await scalar('select count(*) from code_change')]);
c = await columns('code_change', { detected_at: 'p.at', ready_at: 'p.at + (c.ready_at - c.detected_at)' }, 'c');
await step('changements', `insert into code_change (id, ${c.list}) select p.new_change, ${c.values} from cplan p join code_change c on c.id = p.src`);
c = await columns('response', { change_id: 'p.new_change', ready_at: 'p.at + (r.ready_at - c.detected_at)' }, 'r');
await step('réponses', `insert into response (${c.list}) select ${c.values} from cplan p join code_change c on c.id = p.src join response r on r.change_id = p.src`);

// Retours.
const feedbackCopies = Math.max(0, target.feedback - (await scalar('select count(*) from feedback')));
c = await columns('feedback', { at: "f.at - (g * interval '1 hour')", mission_id: 'null' }, 'f');
await step('retours', `insert into feedback (${c.list}) select ${c.values} from generate_series(1, $1::int) g
  join (select *, row_number() over (order by id) - 1 as rn from feedback) f on f.rn = g % $2::int`, [feedbackCopies, await scalar('select count(*) from feedback')]);

// Événements.
const eventCopies = Math.max(0, target.events - (await scalar('select count(*) from loop_event')));
c = await columns('loop_event', { at: "now() - (($1::int - g) * interval '5 seconds')", mission_id: 'null' }, 'e');
await step('événements', `insert into loop_event (${c.list}) select ${c.values} from generate_series(1, $1::int) g
  join (select *, row_number() over (order by id) - 1 as rn from loop_event) e on e.rn = g % $2::int`, [eventCopies, await scalar('select count(*) from loop_event')]);

// Tâches closes, une par rejeu copié parmi les derniers.
await step('tâches', `insert into job (kind, project_id, journey, account, state, requested_by, request_hash, created_at, started_at, finished_at, run_id)
  select 'replay', j.project_id, split_part(j.name, '@', 1), j.account, 'succeeded', case when p.g % 3 = 0 then 'écran' else 'intégration' end,
         md5(p.g::text), p.at, p.at, p.at + interval '30 seconds', p.new_run
    from plan p join journey j on j.id = p.new_journey order by p.g desc limit $1`, [target.jobs]);

// Propositions de remplacement en attente, sur les derniers rejeux copiés en écart.
c = await columns('proposal', { kind: "'replacement'", capture_id: 'p.new_capture', run_id: 'p.new_run', status: "'pending'", journey_name: 'j.name', created_at: 'p.at', withdrawn_by: 'null', withdrawn_at: 'null', mission_id: 'null', reason: "'copie de charge'", explanations: "'[]'" }, 'x');
await step('propositions en attente', `insert into proposal (${c.list})
  select ${c.values} from (select distinct on (p.new_journey) p.* from plan p join run r on r.id = p.new_run where r.outcome = 'deviations' order by p.new_journey, p.g desc) p
    join journey j on j.id = p.new_journey join reference f on f.id = p.new_reference join proposal x on x.id = f.proposal_id
   order by p.g desc limit $1`, [target.pending]);

await db.query('commit');
await step('statistiques', 'analyze');
const sizes = await db.query(`select relname as table, n_live_tup as rows, pg_size_pretty(pg_total_relation_size(relid)) as size
  from pg_stat_user_tables order by pg_total_relation_size(relid) desc limit 12`);
console.table(sizes.rows);
console.log(`base : ${(await db.query("select pg_size_pretty(pg_database_size('bench')) as s")).rows[0].s}`);
await db.end();
