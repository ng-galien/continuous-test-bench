import type pg from 'pg';
import { BenchError, insertEvent } from './common.ts';
import { fromFile } from './concurrency-file.ts';
import { overlappingProjections, type ProductSpec, type Unit } from './product-spec.ts';
import path from 'node:path';

type Query = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;
type ProductRow = Pick<ProductSpec, 'name' | 'label' | 'projection'> & { id: number; repository: string };
type UnitRow = Unit & { id: number; product_id: number };

export type Product = ProductRow & { projects: { id: number; name: string; dir: string | null; active: boolean }[]; units: UnitRow[] };

export async function products(db: Query): Promise<Product[]> {
  const { rows } = await db.query<Product>(`
    select p.id, p.name, p.label, p.repository, p.projection,
      coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'dir', x.dir, 'active', x.retired_at is null and x.dir is not null) order by x.id)
        from product_project px join project x on x.id = px.project_id where px.product_id = p.id), '[]') as projects,
      coalesce((select jsonb_agg(u order by u.position) from product_unit u where u.product_id = p.id), '[]') as units
    from product p where p.retired_at is null order by p.name
  `);
  return rows;
}

export async function unitsOf(db: Query, project: number): Promise<UnitRow[]> {
  const { rows } = await db.query<UnitRow>(`
    select u.* from product_project px join product p on p.id = px.product_id and p.retired_at is null
    join product_unit u on u.product_id = p.id where px.project_id = $1 order by u.position
  `, [project]);
  return rows;
}

/**
 * Unité d'une proposition : celle donnée, sinon celle du parcours déjà enregistré. L'unité d'un parcours existant ne se
 * change que par l'affectation du fichier du produit (assignments), relu par ctb product add ; une autre unité est refusée.
 */
export async function proposalUnit(db: Query, project: number, journey: string, unit: string | undefined): Promise<UnitRow> {
  const units = await unitsOf(db, project);
  if (!units.length) throw new BenchError('Projet sans produit inscrit.');
  const labels = units.map((candidate) => candidate.name).join(', ');
  const { rows: [existing] } = await db.query<{ unit_id: number }>(
    'select unit_id from journey where name = $1 and project_id = $2',
    [journey, project],
  );
  const current = existing?.unit_id ? units.find((candidate) => candidate.id === existing.unit_id) : undefined;
  const chosen = unit === undefined && current ? current : units.find((candidate) => candidate.name === unit);
  if (!chosen) throw new BenchError(`${unit ? `Unité inconnue : ${unit}` : 'Unité requise'} · Unités du produit : ${labels}`);
  if (existing?.unit_id && existing.unit_id !== chosen.id) {
    throw new BenchError(
      `Unité du parcours ${journey} : ${current?.name ?? 'indisponible'}, demandée : ${chosen.name}. ` +
        `L'unité d'un parcours existant se change dans le fichier du produit : "assignments": { "${journey}": "${chosen.name}" }, puis ctb product add <fichier> ; ` +
        `ou relancez sans --unit pour garder ${current?.name ?? 'son unité'}.`,
    );
  }
  return chosen;
}

export async function registerProduct(pool: pg.Pool, spec: ProductSpec, repository: string) {
  const db = await pool.connect();
  try {
    await db.query('begin');
    await db.query('lock table product, product_project in share row exclusive mode');
    const { rows: members } = await db.query<{ id: number; name: string; owner: string | null }>(`
      select x.id, x.name, p.name as owner
      from project x left join product_project px on px.project_id = x.id left join product p on p.id = px.product_id
      where x.name = any($1::text[]) and x.dir is not null and x.retired_at is null
    `, [spec.projects]);
    const missing = spec.projects.filter((name) => !members.some((member) => member.name === name));
    if (missing.length) throw new BenchError(`Projets non inscrits : ${missing.join(', ')}.`);
    const owned = members.find((member) => member.owner && member.owner !== spec.name);
    if (owned) throw new BenchError(`Produit de ${owned.name} : ${owned.owner}.`);
    const { rows: others } = await db.query<{ name: string; repository: string; projection: string }>(
      'select name, repository, projection from product where name <> $1 and retired_at is null', [spec.name],
    );
    const nested = others.find((other) => overlappingProjections(
      path.join(repository, spec.projection), path.join(other.repository, other.projection),
    ));
    if (nested) throw new BenchError(`Dossier de projection emboîté avec le produit ${nested.name}.`);
    const { rows: [saved] } = await db.query<ProductRow>(`
      insert into product (name, label, repository, projection) values ($1, $2, $3, $4)
      on conflict (name) do update set label = excluded.label, repository = excluded.repository, projection = excluded.projection, retired_at = null
      returning id
    `, [spec.name, spec.label, repository, spec.projection]);
    const ids = members.map((member) => member.id);
    const { rows: [removed] } = await db.query<{ name: string }>(`
      select x.name from product_project px join project x on x.id = px.project_id
      where px.product_id = $1 and not (x.id = any($2::int[])) and (
        exists (select 1 from journey where project_id = x.id) or
        exists (select 1 from proposal where project_id = x.id and status = 'pending')
      ) limit 1
    `, [saved.id, ids]);
    if (removed) throw new BenchError(`Projet avec parcours : ${removed.name}.`);
    await db.query('delete from product_project where product_id = $1 and not (project_id = any($2::int[]))', [saved.id, ids]);
    await db.query('insert into product_project select $1, unnest($2::int[]) on conflict (project_id) do nothing', [saved.id, ids]);
    const units = new Map<string, number>();
    for (const [position, unit] of spec.units.entries()) {
      const { rows: [row] } = await db.query<{ id: number }>(`
        insert into product_unit (product_id, name, label, ci, position) values ($1, $2, $3, $4, $5)
        on conflict (product_id, name) do update set label = excluded.label, ci = excluded.ci, position = excluded.position
        returning id
      `, [saved.id, unit.name, unit.label, unit.ci, position]);
      units.set(unit.name, row.id);
    }
    const assign = async (table: 'journey' | 'proposal', nameColumn: 'name' | 'journey_name', filter: string) => {
      const { rows } = await db.query<{ id: number; name: string; unit_id: number | null }>(
        `select id, ${nameColumn} as name, unit_id from ${table} where project_id = any($1::int[]) ${filter} for update`, [ids],
      );
      const allowed = new Set(units.values());
      for (const row of rows) {
        const name = spec.assignments?.[row.name];
        const next = name ? units.get(name) : row.unit_id;
        if (!next || !allowed.has(next)) throw new BenchError(`Unité requise : ${row.name}.`);
        if (next !== row.unit_id) await db.query(`update ${table} set unit_id = $1 where id = $2`, [next, row.id]);
      }
    };
    await assign('journey', 'name', '');
    // Concurrence déclarée par le fichier : posée sur les parcours nommés ; un parcours absent du fichier garde la sienne.
    for (const [journey, declared] of Object.entries(spec.concurrency ?? {})) {
      const next = fromFile(declared);
      const { rows } = await db.query<{ id: number; project_id: number; exclusive: boolean; state_group: string | null }>(
        'select id, project_id, exclusive, state_group from journey where project_id = any($1::int[]) and name = $2', [ids, journey],
      );
      for (const row of rows) {
        if (row.exclusive === next.exclusive && row.state_group === next.group) continue;
        await db.query('update journey set exclusive = $2, state_group = $3 where id = $1', [row.id, next.exclusive, next.group]);
        await insertEvent(db, row.project_id, 'journey-concurrency', { journey, actor: 'ctb product add', detail: { ...next, previous: { exclusive: row.exclusive, group: row.state_group }, via: 'product' } });
      }
    }
    await assign('proposal', 'journey_name', "and status = 'pending'");
    await db.query(`
      delete from product_unit u where u.product_id = $1 and not (u.name = any($2::text[]))
      and not exists (select 1 from proposal where unit_id = u.id)
    `, [saved.id, [...units.keys()]]);
    const { rows: [kept] } = await db.query<{ name: string }>(
      'select name from product_unit where product_id = $1 and not (name = any($2::text[])) limit 1',
      [saved.id, [...units.keys()]],
    );
    if (kept) throw new BenchError(`Unité avec historique : ${kept.name}.`);
    await db.query('commit');
  } catch (error) {
    await db.query('rollback');
    throw error;
  } finally {
    db.release();
  }
}

export async function retireProduct(db: Query, name: string) {
  const result = await db.query('update product set retired_at = now() where name = $1 and retired_at is null', [name]);
  if (!result.rowCount) throw new BenchError(`Produit inconnu : ${name}.`);
}
