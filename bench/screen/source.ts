// Source ouverte dans Couverture : fichier, mode, arbre, largeur de l'explorateur, gardés d'une visite à l'autre.
import { route, covPath } from './links.ts';

const SRC_STORE = 'ctb.source';
const srcSaved = (() => {
  try {
    return JSON.parse(localStorage.getItem(SRC_STORE) || '{}');
  } catch {
    return {};
  }
})();
export const src: { [k: string]: any } = {
  path: (route().view === 'couverture' && covPath(route())) || srcSaved.path || null,
  mode: 'courante',
  missOnly: false,
  missIdx: -1,
  line: null,
  data: null,
  loading: null,
  key: '',
  error: null,
  exWidth: Math.min(560, Math.max(180, Number(srcSaved.exWidth) || 260)),
  exWide: srcSaved.exWide !== false,
  exNarrow: false,
  tree: null,
  treeKey: '',
  treeLoading: null,
  treeError: null,
};
export function saveSrc() {
  try {
    localStorage.setItem(SRC_STORE, JSON.stringify({ path: src.path, exWidth: src.exWidth, exWide: src.exWide }));
  } catch {}
}
