import type { Tab } from '../browser.ts';
import { heightOf, type DisplayConfig } from '../display/config.ts';
import { measureDisplay, type DisplayFinding } from '../display/sweep.ts';
import type { DisplayReading } from './audit-model.ts';

/** Contrôle d'affichage d'une page de site, à toutes les largeurs du projet, avec l'image des largeurs en défaut. */

export type ShownFinding = DisplayFinding;

export async function readDisplay(tab: Tab, config: DisplayConfig): Promise<DisplayReading> {
  const { widths, findings, images, error } = await measureDisplay(tab.surface(), config);
  return {
    widths: widths.map(({ width, touch }) => ({ width, touch, height: heightOf(config, width) })),
    findings,
    images: images.map(({ jpeg, ...image }) => ({ ...image, jpeg: Buffer.from(jpeg).toString('base64') })),
    ...(error ? { error } : {}),
  };
}
