/** Format d'écran d'un parcours : taille de la fenêtre, au doigt ou à la souris ; il vaut du pas qui le pose au suivant qui le change. */

export type Screen = { width: number; height: number; touch?: boolean };

export const screenSchema = {
  type: 'object',
  required: ['width', 'height'],
  properties: { width: { type: 'integer', minimum: 280, maximum: 2560 }, height: { type: 'integer', minimum: 280, maximum: 1600 }, touch: { type: 'boolean' } },
  additionalProperties: false,
} as const;

export const describeScreen = ({ width, height, touch }: Screen): string => `passer à l'écran ${width} × ${height}, ${touch ? 'au doigt' : 'à la souris'}`;
