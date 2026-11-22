import type pg from 'pg';
import type { Contract } from './config.ts';
import { BenchError } from './common.ts';
import { loadAccounts } from './accounts.ts';
import { loadSecrets } from './http.ts';
import { products, type Product } from './products.ts';
import { projectionDir } from './product-spec.ts';
import { browserRuntimeFile, replaceProjection, sha256, type ProjectionJourney, type ProjectionManifest, type ProjectedJourney } from './projection.ts';
import { playwrightRuntime, projectBrowser } from './playwright-projection.ts';
import { baselineSources } from './baseline-sources.ts';
import type { Project } from './project.ts';
import { proposalView } from './proposals.ts';
import { agentReplay } from './selection.ts';

type Reference = { name: string; project: string; unit_id: number; http: boolean; reference: number; proposal: number };
type Operator = { text: string; secrets: string[]; variables: ProjectedJourney['variables'] };

async function references(db: pg.PoolClient, product: Product): Promise<Reference[]> {
  const { rows } = await db.query<Reference>(`
    select j.name, p.name as project, j.unit_id, s.action ? 'request' as http, r.id as reference, r.proposal_id as proposal
    from product_project px join project p on p.id = px.project_id
    join journey j on j.project_id = p.id
    join reference r on r.journey_id = j.id and r.replaced_at is null
    join capture_step s on s.capture_id = r.capture_id and s.ordinal = 1
    where px.product_id = $1 order by p.name, j.name
  `, [product.id]);
  return rows;
}

function checkSecrets(text: string, contracts: Map<string, Contract>) {
  const values = [...contracts.values()].flatMap((contract) => Object.values(loadSecrets(contract)));
  const jwt = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/;
  if (jwt.test(text) || values.some((value) => value.length >= 4 && (text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1))))) {
    throw new BenchError('Valeur secrète dans la projection.');
  }
}

function projectJourney(ref: Reference, unit: Product['units'][number], operator: Operator, contracts: Map<string, Contract>, files: Map<string, string>): ProjectedJourney {
  const file = `${unit.name}/${ref.name}${ref.http ? '.hurl' : '.spec.ts'}`;
  const text = ref.http ? '# Généré par le banc. Ne pas modifier à la main.\n\n' + operator.text : operator.text;
  checkSecrets(text, contracts);
  files.set(file, text);
  return { journey: ref.name, project: ref.project, file, sha256: sha256(text), secrets: [...operator.secrets].sort(), variables: operator.variables };
}

export async function baseline(pool: pg.Pool, name: string, activeProjects: ReadonlyMap<string, Project>, signal?: AbortSignal) {
  const db = await pool.connect();
  try {
    const { rows: [{ locked }] } = await db.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtext('ctb-baseline'), hashtext($1)) as locked", [name],
    );
    if (!locked) throw new BenchError(`Baseline en cours : ${name}.`);
    try {
      const registered = await products(db);
      const product = registered.find((p) => p.name === name);
      if (!product) throw new BenchError(`Produit inconnu : ${name} · Produits : ${registered.map((p) => p.name).join(', ')}`);
      const stopped = product.projects.filter((p) => !p.active || !p.dir);
      if (stopped.length) throw new BenchError(`Projets retirés : ${stopped.map((p) => p.name).join(', ')}.`);
      const projects = new Map(product.projects.map((row) => {
        const project = activeProjects.get(row.name);
        if (!project || project.id !== row.id || project.contract.dir !== row.dir) {
          throw new BenchError(`Version servie non attestable : ${row.name} n’est pas observé sur son dépôt inscrit.`);
        }
        return [row.name, project];
      }));
      const contracts = new Map([...projects].map(([key, project]) => [key, project.contract]));
      const dir = projectionDir(product.repository, product.projection);
      const current = await references(db, product);
      if (!current.length) throw new BenchError(`Aucune référence : ${name}.`);
      const badUnit = current.find((ref) => !product.units.some((unit) => unit.id === ref.unit_id));
      if (badUnit) throw new BenchError(`Unité requise : ${badUnit.name}.`);
      const proof = await baselineSources([...projects.values()]);
      const interrupted = () => signal?.aborted ? 'baseline annulée' : proof.changed();
      const failures: string[] = [];
      const runs: { project: string; journey: string; run: number }[] = [];
      for (const ref of current) {
        const { run } = await agentReplay(projects.get(ref.project)!, ref.name, 'baseline', {
          shouldAbort: interrupted,
          verify: proof.verify,
          sourceState: proof.versions,
        });
        if (run.outcome === 'interrupted') throw new BenchError(`Baseline refusée · ${ref.name} : ${run.error}.`);
        if (run.reference !== ref.reference) throw new BenchError(`Baseline refusée : référence changée · ${ref.name}.`);
        if (run.outcome !== 'clean') failures.push(`${ref.name} (${run.outcome})`);
        runs.push({ project: ref.project, journey: ref.name, run: run.run });
      }
      if (failures.length) throw new BenchError(`Baseline refusée : ${failures.join(', ')}.`);

      const files = new Map<string, string>();
      const manifest: ProjectionManifest = { version: 2, product: name, units: [] };
      for (const unit of product.units) {
        const journeys: ProjectionJourney[] = [];
        for (const ref of current.filter((ref) => ref.unit_id === unit.id)) {
          const item = { journey: ref.name, project: ref.project };
          if (!unit.ci) {
            journeys.push({ ...item, reason: 'unité banc seulement' });
          } else if (!ref.http) {
            const operator = await projectBrowser(db, ref, contracts.get(ref.project)!);
            journeys.push(projectJourney(ref, unit, operator, contracts, files));
            if (!manifest.browserRuntime) {
              const runtime = playwrightRuntime();
              manifest.browserRuntime = sha256(runtime);
              files.set(browserRuntimeFile, runtime);
            }
          } else {
            const view = await proposalView(projects.get(ref.project)!, ref.proposal);
            const operator = view.operator as Operator | undefined;
            if (!operator?.text) throw new BenchError(`Projection refusée : ${ref.name}.`);
            const contract = contracts.get(ref.project)!;
            const account = view.proposal?.account ?? ref.name.split('@')[1];
            const oauth = account && loadAccounts({ contract })[account]?.oauth;
            const secretVariable = /^\{\{\s*\w+\s*\}\}$/;
            if (oauth && [oauth.secret, oauth.password].some((value) => value !== undefined && !secretVariable.test(value))) {
              throw new BenchError(`Secret sans variable : ${ref.name}.`);
            }
            journeys.push(projectJourney(ref, unit, operator, contracts, files));
          }
        }
        manifest.units.push({ name: unit.name, label: unit.label, ci: unit.ci, journeys });
      }
      const after = (await products(db)).find((p) => p.id === product.id);
      if (JSON.stringify(product) !== JSON.stringify(after) || JSON.stringify(current) !== JSON.stringify(await references(db, product))) {
        throw new BenchError('Baseline refusée : références ou produit modifiés pendant le rejeu.');
      }
      await proof.verify(true);
      const interruption = interrupted();
      if (interruption) throw new BenchError(`Baseline refusée : ${interruption}.`);
      replaceProjection(dir, manifest, files);
      return { references: current.length, projected: files.size - Number(Boolean(manifest.browserRuntime)), projection: product.projection, versions: proof.versions, runs };
    } finally {
      await db.query("select pg_advisory_unlock(hashtext('ctb-baseline'), hashtext($1))", [name]);
    }
  } finally {
    db.release();
  }
}
