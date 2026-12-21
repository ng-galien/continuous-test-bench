/* Modèle de l'arbre des sources : dossiers agrégés, lignes visibles selon les réglages, recherche approchée.
 Fonctions pures, sans page : l'explorateur de Couverture et le « Code du pas » de la trace s'en servent. */

/** Fichier de l'arbre servi par /api/coverage/tree (voir TreeFile côté serveur) ; k : type du fichier. */
export type TreeFile = { p: string; k?: string; s: 'server' | 'browser'; l: number | null; e: number; fh: number; fn: number; m: 0 | 1; u: number; j: number[] };
/** Fonction à plat : [indice du fichier, nom, première ligne, lignes, lignes exercées]. */
export type TreeFunction = [number, string, number, number, number];
export type CoverageTree = { key: string; files: TreeFile[]; functions: TreeFunction[]; journeys: string[] };

export type DirNode = { dir: true; name: string; path: string; children: Map<string, TreeNode>; kids: TreeNode[]; l: number; e: number; files: number; code: number; m: number; u: number; parent?: DirNode; merged?: boolean };
export type FileNode = { dir: false; name: string; path: string; f: TreeFile; idx: number; parent: DirNode };
export type TreeNode = DirNode | FileNode;
export type Row = { kind?: undefined; node: TreeNode; depth: number; open: boolean; match: number | null; flat?: boolean };
export type Result = { kind: 'file'; node: FileNode; score: number; pos: number[] } | { kind: 'fn'; fn: TreeFunction; file: TreeFile; score: number; pos: number[] };
export type Item = Row | Result;
export type Model = { root: DirNode; byPath: Map<string, TreeNode> };

/** Réglages de l'arbre : filtre, seuil, tri, parcours ; dossiers ouverts et fermés à la main. */
export type TreeSettings = {
  filter: string;
  maxPct: number;
  sort: 'weak' | 'missed' | 'tree';
  journey: string;
  expanded: Set<string>;
  closed: Set<string>;
};

/** Part exercée en pour cent entier, arrondie au plus proche ; 100 seulement quand tout est exercé, 0 seulement quand rien ne l'est. */
export const sharePercent = (e: number, l: number) => (l ? (e >= l ? 100 : e <= 0 ? 0 : Math.min(99, Math.max(1, Math.round((e / l) * 100)))) : 0);

/* Correspondance approchée : les lettres de la recherche dans l'ordre, avec un bonus pour les suites, les débuts de
   mot et le nom du fichier. */
export function match(text: string, q: string): { score: number; pos: number[] } | null {
  const t = text.toLowerCase();
  let ti = 0;
  let score = 0;
  let run = 0;
  const pos = [];
  for (let qi = 0; qi < q.length; qi++) {
    const c = q[qi];
    const found = t.indexOf(c, ti);
    if (found < 0) return null;
    const prev = text[found - 1];
    const boundary = found === 0 || '/-_. '.includes(prev) || (text[found] !== t[found] && prev === t[found - 1]);
    run = found === ti && qi ? run + 1 : 0;
    score += 1 + run * 3 + (boundary ? 4 : 0) - Math.min(3, (found - ti) * 0.2);
    pos.push(found);
    ti = found + 1;
  }
  return { score: score - text.length * 0.01, pos };
}

/** Modèle : dossiers agrégés, chaînes de dossiers à enfant unique réunies. */
export function buildModel(files: TreeFile[]): Model {
  const dirNode = (name: string, path: string, parent?: DirNode): DirNode => ({ dir: true, name, path, children: new Map(), kids: [], l: 0, e: 0, files: 0, code: 0, m: 0, u: 0, parent });
  const root = dirNode('', '');
  const byPath = new Map<string, TreeNode>();
  files.forEach((f, idx) => {
    const parts = f.p.split('/');
    let node: DirNode = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join('/');
      let next = node.children.get(parts[i]) as DirNode | undefined;
      if (!next) {
        next = dirNode(parts[i], path, node);
        node.children.set(parts[i], next);
      }
      node = next;
    }
    const leaf: FileNode = { dir: false, name: parts[parts.length - 1], path: f.p, f, idx, parent: node };
    node.children.set(leaf.name, leaf);
    byPath.set(f.p, leaf);
  });
  const finish = (n: DirNode) => {
    const kids = [...n.children.values()];
    for (const k of kids) {
      if (k.dir) {
        finish(k);
        n.l += k.l;
        n.e += k.e;
        n.files += k.files;
        n.code += k.code;
        n.m += k.m;
        n.u += k.u;
      } else {
        n.files++;
        if (k.f.l !== null) {
          n.code++;
          n.l += k.f.l;
          n.e += k.f.e;
        }
        n.m += k.f.m;
        n.u += k.f.u ? 1 : 0;
      }
    }
    n.kids = kids.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    while (n !== root && n.kids.length === 1 && n.kids[0].dir) {
      const only = n.kids[0] as DirNode;
      n.name = `${n.name}/${only.name}`;
      n.path = only.path;
      n.kids = only.kids;
      for (const k of n.kids) k.parent = n;
      n.merged = true;
    }
    byPath.set('dir:' + n.path, n);
  };
  finish(root);
  return { root, byPath };
}

/** Fichier retenu par les réglages. */
export function passes(s: TreeSettings, journeys: string[], f: TreeFile) {
  if (s.filter === 'non exercé' && !(f.l !== null && f.e < f.l)) return false;
  if (s.filter === 'modifié' && !f.m && !f.u) return false;
  if (s.maxPct < 100 || s.sort !== 'tree') {
    if (f.l === null || f.l <= 0) return false;
    if (s.maxPct < 100 && sharePercent(f.e, f.l) > s.maxPct) return false;
  }
  if (s.journey) {
    const j = journeys.indexOf(s.journey);
    if (j < 0 || !f.j.includes(j)) return false;
  }
  return true;
}
export const filtering = (s: TreeSettings) => s.filter !== 'tout' || s.maxPct < 100 || Boolean(s.journey);
export const flatMode = (s: TreeSettings) => s.sort !== 'tree' || s.maxPct < 100;

/** Lignes visibles : à plat triées par part exercée, ou arbre des dossiers ouverts ; total et retenus. */
export function visibleRows(model: Model | null, s: TreeSettings, journeys: string[]): { rows: Row[]; total: number; shown: number } {
  const rows: Row[] = [];
  if (!model) return { rows, total: 0, shown: 0 };
  const ok = (f: TreeFile) => passes(s, journeys, f);
  if (flatMode(s)) {
    const files: FileNode[] = [];
    let totalCode = 0;
    for (const node of model.byPath.values()) {
      if (node.dir) continue;
      if (node.f.l !== null && node.f.l > 0) totalCode++;
      if (ok(node.f)) files.push(node);
    }
    files.sort((a, b) => {
      const al = a.f.l || 1;
      const bl = b.f.l || 1;
      const aMiss = Math.max(0, al - a.f.e);
      const bMiss = Math.max(0, bl - b.f.e);
      if (s.sort === 'missed') return bMiss - aMiss || a.f.e / al - b.f.e / bl || a.path.localeCompare(b.path);
      return a.f.e / al - b.f.e / bl || bMiss - aMiss || a.path.localeCompare(b.path);
    });
    for (const node of files) rows.push({ node, depth: 0, open: false, match: null, flat: true });
    return { rows, total: totalCode || model.root.files, shown: files.length };
  }
  const counts = new Map<TreeNode, number>();
  const count = (n: TreeNode): number => {
    if (!n.dir) return ok(n.f) ? 1 : 0;
    let c = 0;
    for (const k of n.kids) c += count(k);
    counts.set(n, c);
    return c;
  };
  const shown = filtering(s) ? count(model.root) : model.root.files;
  const walk = (n: DirNode, depth: number) => {
    for (const k of n.kids) {
      if (filtering(s) && (k.dir ? !counts.get(k) : !ok(k.f))) continue;
      const open = k.dir && (s.expanded.has(k.path) || (filtering(s) && shown <= 300 && !s.closed.has(k.path)));
      rows.push({ node: k, depth, open, match: k.dir ? (counts.get(k) ?? null) : null });
      if (open && k.dir) walk(k, depth + 1);
    }
  };
  walk(model.root, 0);
  return { rows, total: model.root.files, shown };
}

/** Recherche approchée des fichiers puis des fonctions ; les fichiers d'abord. */
export function search(model: Model | null, tree: CoverageTree | null, s: TreeSettings, query: string): Result[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, '');
  const out: Result[] = [];
  if (!q || !tree || !model) return out;
  const ok = (f: TreeFile) => passes(s, tree.journeys, f);
  for (const node of model.byPath.values()) {
    if (node.dir || !ok(node.f)) continue;
    const base = node.name;
    let m = q.includes('/') ? null : match(base, q);
    if (m) {
      m.score += 6;
      m.pos = m.pos.map((p) => p + node.path.length - base.length);
    } else m = match(node.path, q);
    if (m) out.push({ kind: 'file', node, score: m.score, pos: m.pos });
  }
  if (!q.includes('/')) {
    for (const fn of tree.functions) {
      const f = tree.files[fn[0]];
      if (!ok(f)) continue;
      if (s.filter === 'non exercé' && fn[4] >= fn[3]) continue;
      const m = match(fn[1], q);
      if (m) out.push({ kind: 'fn', fn, file: f, score: m.score + 2, pos: m.pos });
    }
  }
  out.sort((a, b) => (a.kind === b.kind ? b.score - a.score : a.kind === 'file' ? -1 : 1));
  return out;
}

/** Indice de la ligne parente d'une ligne d'arbre ; -1 à la racine ou pour une liste à plat. */
export function parentRow(rows: Row[], i: number): number {
  const r = rows[i];
  if (!r || r.flat || !r.node.parent) return -1;
  for (let j = i - 1; j >= 0; j--) if (rows[j].node === r.node.parent) return j;
  return -1;
}
