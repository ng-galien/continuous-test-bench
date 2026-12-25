import type { Frame } from '../browser.ts';

/**
 * Son d'un jeu relevé dans la page : chaque nœud relié à la sortie l'est aussi à un analyseur, que rien n'écoute. Le
 * relevé se fait avant la sortie de la machine, coupée par le navigateur du banc.
 */

/** Niveau du silence, en décibels sous la pleine échelle. */
export const silenceDb = -120;

/** Durée écoutée par défaut. */
export const listenMs = 600;

export type SoundRead = 'level' | 'peak' | 'centroid' | 'band';
export type HeardSound = {
  /** Contextes audio du jeu reliés à la sortie, et ceux d'entre eux qui tournent. */
  outputs: number;
  running: number;
  /** Puissance moyenne de la durée écoutée ; plus forte puissance depuis le dernier oubli. */
  power: number;
  peak: number;
  /** Puissance par bande de `hertz` de large, sur la durée écoutée. */
  spectrum: number[];
  hertz: number;
};

type Ear = { hear: (ms: number) => Promise<HeardSound>; forget: () => void };
declare global {
  interface Window {
    __ctbSound?: Ear;
  }
}

/** S'exécute seule dans la page, avant les scripts du jeu. */
function installEar(): void {
  if (!('AudioContext' in window)) return;
  const size = 4096;
  const bands = 512;
  const taps = new Map<BaseAudioContext, AnalyserNode>();
  const wait = window.setTimeout.bind(window);
  const { connect, disconnect } = AudioNode.prototype;
  let peak = 0;
  const powerOf = (tap: AnalyserNode): number => {
    const wave = new Float32Array(size);
    tap.getFloatTimeDomainData(wave);
    return wave.reduce((sum, sample) => sum + sample * sample, 0) / size;
  };
  const running = () => [...taps].filter(([context]) => context.state === 'running').map(([, tap]) => tap);
  // Une fenêtre d'analyse dure plus longtemps qu'un relevé : un son bref n'échappe pas.
  const watch = () => {
    peak = Math.max(peak, running().reduce((sum, tap) => sum + powerOf(tap), 0));
    wait(watch, 40);
  };
  const tapOf = (context: BaseAudioContext): AnalyserNode => {
    let tap = taps.get(context);
    if (!tap) {
      tap = new AnalyserNode(context, { fftSize: size, smoothingTimeConstant: 0 });
      if (!taps.size) wait(watch, 40);
      taps.set(context, tap);
    }
    return tap;
  };
  const heard = (to: unknown): to is AudioDestinationNode => to instanceof AudioDestinationNode && to.context instanceof AudioContext;
  Object.assign(AudioNode.prototype, {
    connect(this: AudioNode, ...link: unknown[]) {
      const [to, output] = link;
      const linked: unknown = Reflect.apply(connect, this, link);
      if (heard(to)) Reflect.apply(connect, this, output === undefined ? [tapOf(to.context)] : [tapOf(to.context), output]);
      return linked;
    },
    disconnect(this: AudioNode, ...link: unknown[]) {
      Reflect.apply(disconnect, this, link);
      const [to, output] = link;
      const tap = heard(to) && taps.get(to.context);
      if (tap) Reflect.apply(disconnect, this, output === undefined ? [tap] : [tap, output]);
    },
  });
  window.__ctbSound = {
    forget: () => {
      peak = 0;
    },
    hear: async (ms) => {
      const spectrum = new Array<number>(bands).fill(0);
      let [power, takes, hertz] = [0, 0, 0];
      // Le son d'avant sort de la fenêtre d'analyse, et les réglages progressifs du jeu s'établissent.
      const settle = 400;
      const from = [...taps.keys()].map((context) => ({ context, at: context.currentTime }));
      await new Promise((done) => wait(done, settle));
      // Une sortie qui vient de s'ouvrir reste muette jusqu'à ce que son horloge avance : elle est attendue, 3 s au plus.
      const late = () => from.some(({ context, at }) => (context.currentTime - at) * 1000 < settle);
      for (let left = 3000; left > 0 && late(); left -= 50) await new Promise((done) => wait(done, 50));
      for (let left = ms; left > 0; left -= 50) {
        await new Promise((done) => wait(done, 50));
        takes++;
        for (const tap of running()) {
          power += powerOf(tap);
          const bins = new Float32Array(tap.frequencyBinCount);
          tap.getFloatFrequencyData(bins);
          const wide = bins.length / bands;
          hertz = (tap.context.sampleRate / 2 / bins.length) * wide;
          bins.forEach((db, i) => {
            const band = Math.floor(i / wide);
            if (Number.isFinite(db)) spectrum[band] = (spectrum[band] ?? 0) + 10 ** (db / 10);
          });
        }
      }
      return { outputs: taps.size, running: running().length, power: power / Math.max(1, takes), peak, spectrum: spectrum.map((sum) => sum / Math.max(1, takes)), hertz };
    },
  };
}

export const soundScript = `(${installEar.toString()})();`;

/** Écoute la page pendant `ms` de temps réel. */
export async function hearSound(frame: Pick<Frame, 'evaluate'>, ms: number): Promise<HeardSound> {
  const sound = await frame.evaluate((during) => window.__ctbSound?.hear(during), ms);
  if (!sound) throw new Error('navigateur sans AudioContext');
  return sound;
}

const decibels = (power: number): number => Math.max(silenceDb, 10 * Math.log10(Math.max(power, 1e-30)));

/** Valeur d'un relevé : niveau moyen ou plus fort (dB), fréquence moyenne (Hz), part de la puissance dans une bande. */
export function soundValue(sound: HeardSound, read: SoundRead, band: readonly [number, number] = [0, Infinity]): number {
  if (sound.outputs && !sound.running) throw new Error('sortie audio du jeu en pause : aucun geste ne l’a mise en marche');
  if (read === 'level') return decibels(sound.power);
  if (read === 'peak') return decibels(sound.peak);
  const total = sound.spectrum.reduce((sum, power) => sum + power, 0);
  if (!total || decibels(sound.power) <= silenceDb) throw new Error('aucun son à répartir : silence');
  const middle = (i: number): number => (i + 0.5) * sound.hertz;
  if (read === 'centroid') return sound.spectrum.reduce((sum, power, i) => sum + power * middle(i), 0) / total;
  return sound.spectrum.reduce((sum, power, i) => sum + (middle(i) >= band[0] && middle(i) <= band[1] ? power : 0), 0) / total;
}
