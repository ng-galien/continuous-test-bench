import { products } from '../../products.ts';
import { appState, phaseCode } from '../codes.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { notFound } from '../errors.ts';
import { decodeCursor, pageOf, type Page } from '../pagination.ts';
import { link } from '../router.ts';
import { projectSources } from './states.ts';

/** Produits et projets. */

type ProductOut = {
  name: string;
  label: string;
  repository: string;
  projection: string;
  projects: { name: string; registered: boolean }[];
  units: { name: string; label: string; ci: boolean; position: number }[];
  links: { self: string; report: string; coverage: string; baselines: string; latestBaseline: string };
};

function productOut(p: Awaited<ReturnType<typeof products>>[number]): ProductOut {
  return {
    name: p.name,
    label: p.label,
    repository: p.repository,
    projection: p.projection,
    projects: p.projects.map((x) => ({ name: x.name, registered: x.active })),
    units: p.units.map((u: any) => ({ name: u.name, label: u.label, ci: Boolean(u.ci), position: u.position })),
    links: {
      self: link(`/products/${encodeURIComponent(p.name)}`),
      report: link(`/products/${encodeURIComponent(p.name)}/report`),
      coverage: link(`/products/${encodeURIComponent(p.name)}/coverage`),
      baselines: link(`/products/${encodeURIComponent(p.name)}/baselines`),
      latestBaseline: link(`/products/${encodeURIComponent(p.name)}/baselines/latest`),
    },
  };
}

export async function listProducts(db: ApiDb, cursor: string | null, limit: number): Promise<Page<ProductOut>> {
  const after = decodeCursor(cursor, 'string');
  const rows = (await products(db.pool)).filter((p) => after === null || p.name > after).sort((a, b) => (a.name < b.name ? -1 : 1));
  return pageOf(rows.slice(0, limit + 1), limit, (p) => p.name, productOut);
}

export async function readProduct(db: ApiDb, name: string): Promise<ProductOut> {
  const found = (await products(db.pool)).find((p) => p.name === name);
  if (!found) throw notFound(`Produit inconnu : ${name}.`);
  return productOut(found);
}

const projectSql = `
  select x.name, x.dir, x.created_at, x.registered_at, x.retired_at, s.updated_at as state_at, e.state,
         (select p.name from product_project px join product p on p.id = px.product_id and p.retired_at is null where px.project_id = x.id limit 1) as product
    from project x
    left join bench_state s on s.id = 1
    left join lateral (select v as state from jsonb_array_elements(s.projects) v where v->>'project' = x.name limit 1) e on true`;

function projectOut(r: any) {
  const s = r.state;
  return {
    name: r.name,
    registered: r.dir != null && r.retired_at == null,
    product: r.product ?? null,
    createdAt: isoOf(r.created_at),
    registeredAt: iso(r.registered_at),
    retiredAt: iso(r.retired_at),
    state: s
      ? {
          phase: { code: phaseCode(s.phase), label: String(s.phase ?? ''), since: iso(s.since) },
          activeRuns: Number(s.activeRuns ?? 0),
          sessions: Number(s.sessions ?? 0),
          app: { state: appState(s.app?.reachable), url: s.app?.url ?? null, since: iso(s.app?.since), failure: s.app?.failure ?? null },
          updatedAt: iso(r.state_at),
        }
      : null,
    links: { self: link(`/projects/${encodeURIComponent(r.name)}`), coverage: link(`/projects/${encodeURIComponent(r.name)}/coverage`), commits: link(`/projects/${encodeURIComponent(r.name)}/commits/{commit}`) },
  };
}

export async function listProjects(db: ApiDb, cursor: string | null, limit: number) {
  const after = decodeCursor(cursor, 'string');
  const { rows } = await db.pool.query(`${projectSql} where ($1::text is null or x.name > $1) order by x.name limit $2`, [after, limit + 1]);
  return pageOf(rows, limit, (r: any) => r.name, projectOut);
}

export async function readProject(db: ApiDb, name: string) {
  const { rows } = await db.pool.query(`${projectSql} where x.name = $1`, [name]);
  if (!rows[0]) throw notFound(`Projet inconnu : ${name}.`);
  return { ...projectOut(rows[0]), ...(await projectSources(rows[0].dir ?? null)) };
}

/** Identifiant d'un projet par son nom ; 404 quand il n'existe pas. */
export async function projectId(db: ApiDb, name: string): Promise<number> {
  const { rows } = await db.pool.query<{ id: number }>('select id from project where name = $1', [name]);
  if (!rows[0]) throw notFound(`Projet inconnu : ${name}.`);
  return rows[0].id;
}
