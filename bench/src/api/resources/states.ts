import { loadProject, type Contract } from '../../config.ts';
import { products } from '../../products.ts';
import { commitReading, productCommitReading, repositoryView, stateReading, untrackedNote } from '../../states.ts';
import type { ApiDb } from '../db.ts';
import { invalidParameter, notFound } from '../errors.ts';

/** États des sources, dépôts observés et lecture d'un commit ; lecture seule de la base et des dépôts. */

type Registered = { id: number; name: string; dir: string | null };

async function registered(db: ApiDb, name: string): Promise<Registered> {
  const { rows } = await db.pool.query<Registered>('select id, name, dir from project where name = $1', [name]);
  if (!rows[0]) throw notFound(`Projet inconnu : ${name}.`);
  return rows[0];
}

function contractOf(p: Registered): Contract | null {
  if (!p.dir) return null;
  try {
    return loadProject(p.dir);
  } catch {
    return null;
  }
}

const revision = (value: string) => {
  if (!/^[A-Za-z0-9._\/~^@{}-]{1,200}$/.test(value) || value.startsWith('-')) throw invalidParameter(`Révision invalide : ${value}.`);
  return value;
};

/** État courant des sources d'un projet et observation de son dépôt ; null pour un projet retiré ou au contrat illisible. */
export async function projectSources(dir: string | null) {
  const contract = dir ? (() => { try { return loadProject(dir); } catch { return null; } })() : null;
  if (!contract) return { sources: null, repository: null };
  const view = await repositoryView(contract);
  const untracked = 'untracked' in view && view.untracked ? view.untracked : [];
  return {
    sources: { state: view.state, algorithm: view.algorithm, untracked, note: untracked.length ? untrackedNote(untracked) : null },
    repository: view.repository
      ? { present: true, root: view.root, prefix: view.prefix, remote: view.remote, branch: view.branch, commit: view.commit, clean: view.clean, headState: view.headState ?? false }
      : { present: false, root: null, prefix: null, remote: null, branch: null, commit: null, clean: null, headState: null },
  };
}

export async function projectCommit(db: ApiDb, name: string, commit: string) {
  const p = await registered(db, name);
  const contract = contractOf(p);
  if (!contract) throw notFound(`Projet retiré ou contrat illisible : ${name}.`);
  return commitReading(db.pool, { id: p.id, name: p.name, contract }, revision(commit));
}

export async function productCommit(db: ApiDb, name: string, commit: string) {
  const product = (await products(db.pool)).find((p) => p.name === name);
  if (!product) throw notFound(`Produit inconnu : ${name}.`);
  const projects = [];
  for (const x of product.projects) {
    const contract = contractOf(x);
    if (!contract) throw notFound(`Projet retiré ou contrat illisible : ${x.name}.`);
    projects.push({ id: x.id, name: x.name, contract });
  }
  return productCommitReading(db.pool, product, projects, revision(commit));
}

export async function projectState(db: ApiDb, name: string, state: string, against: string | null) {
  const p = await registered(db, name);
  const found = await stateReading(db.pool, p, state, against ?? undefined);
  if (!found) throw notFound(`État inconnu du projet ${name} : ${state}.`);
  return found;
}
