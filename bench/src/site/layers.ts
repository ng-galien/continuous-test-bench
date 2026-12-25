import type { DisplayFinding } from '../display/sweep.ts';

/** Couches superposées par construction, une carte sous ses commandes : leur recouvrement mutuel est toléré, celui de tout autre élément reste un défaut. */

export type Layers = { name: string; elements: readonly string[]; reason: string };
type Shown = Pick<DisplayFinding, 'rule' | 'element' | 'value' | 'width' | 'detail'>;

const segments = (path: string): string[] => path.replace(/ « [^]*$/, '').split(' › ').map((segment) => segment.replace(/:\d+$/, ''));
const isLayer = (path: string, { elements }: Layers): boolean => elements.includes(segments(path).at(-1) ?? '');
const inStack = (path: string, { elements }: Layers): boolean => segments(path).some((segment) => elements.includes(segment));

/** Éléments en face d'un constat : celui qu'il nomme, ou ceux de la même paire quand il se nomme lui-même. */
function facing(finding: Shown, all: readonly Shown[]): string[] {
  const named = finding.rule === 'covered-target' ? finding.value.replace(/^par /, '') : (finding.detail ?? '').replace(/^avec /, '');
  if (!named) return [];
  if (segments(named).join() !== segments(finding.element).join()) return [named];
  return all.filter((other) => other !== finding && other.rule === finding.rule && other.width === finding.width && other.value === finding.value && other.detail === finding.detail).map(({ element }) => element);
}

/** Nom de la règle qui admet ce constat ; undefined quand un élément étranger aux couches y a part. */
export function layerRule(finding: Shown, all: readonly Shown[], layers: Layers | undefined): string | undefined {
  if (!layers || (finding.rule !== 'overlap' && finding.rule !== 'covered-target') || !inStack(finding.element, layers)) return undefined;
  const others = facing(finding, all);
  const own = isLayer(finding.element, layers);
  return others.length && others.every((other) => (own ? inStack(other, layers) : isLayer(other, layers))) ? layers.name : undefined;
}
