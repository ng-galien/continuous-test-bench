/** Mesures de chargement et de réactivité d'une page (Web Vitals), relevées dans la page par ses propres compteurs. */

export type Vitals = {
  /** Premier octet, premier affichage, plus grand élément affiché, en ms depuis la demande de la page. */
  ttfbMs: number | null;
  fcpMs: number | null;
  lcpMs: number | null;
  lcpElement: string | null;
  /** Décalage de mise en page cumulé, sans unité. */
  cls: number;
  /** Plus longue réaction à un geste, en ms ; null tant qu'aucun geste n'a été mesuré. */
  inpMs: number | null;
};

type Shift = PerformanceEntry & { value: number; hadRecentInput: boolean };
type Paint = PerformanceEntry & { element?: Element | null };
type Gesture = PerformanceEntry & { interactionId?: number };
type VitalsWindow = Window & { __ctbVitals?: Vitals };

/** Posé dans chaque page avant ses scripts ; s'exécute seul dans la page. */
function recordVitals(): void {
  const page: VitalsWindow = window;
  if (page !== page.top || page.__ctbVitals) return;
  const vitals: Vitals = { ttfbMs: null, fcpMs: null, lcpMs: null, lcpElement: null, cls: 0, inpMs: null };
  page.__ctbVitals = vitals;
  const watch = (type: string, read: (entry: PerformanceEntry) => void, more: object = {}) => {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
    new PerformanceObserver((list) => list.getEntries().forEach(read)).observe({ type, buffered: true, ...more });
  };
  const shown = (element: Element | null | undefined) => (element ? element.tagName.toLowerCase() + (element.id ? `#${element.id}` : typeof element.className === 'string' && element.className ? `.${element.className.trim().split(/\s+/)[0]}` : '') : null);
  let windowStart = 0;
  let windowEnd = 0;
  let windowSum = 0;
  watch('navigation', (entry) => {
    vitals.ttfbMs = Math.round((entry as PerformanceNavigationTiming).responseStart);
  });
  watch('paint', (entry) => {
    if (entry.name === 'first-contentful-paint') vitals.fcpMs = Math.round(entry.startTime);
  });
  watch('largest-contentful-paint', (entry) => {
    vitals.lcpMs = Math.round(entry.startTime);
    vitals.lcpElement = shown((entry as Paint).element);
  });
  watch('layout-shift', (entry) => {
    const shift = entry as Shift;
    if (shift.hadRecentInput) return;
    const follows = shift.startTime - windowEnd < 1000 && shift.startTime - windowStart < 5000;
    if (!follows) windowStart = shift.startTime;
    windowSum = follows ? windowSum + shift.value : shift.value;
    windowEnd = shift.startTime;
    vitals.cls = Math.max(vitals.cls, Math.round(windowSum * 10000) / 10000);
  });
  watch(
    'event',
    (entry) => {
      if ((entry as Gesture).interactionId) vitals.inpMs = Math.max(vitals.inpMs ?? 0, Math.round(entry.duration));
    },
    { durationThreshold: 16 },
  );
}

export const vitalsScript = `(${recordVitals.toString()})();`;

/** Relevé courant de la page ; null sur une page où rien n'a été posé. */
export const readVitals = (): Vitals | null => {
  const page: VitalsWindow = window;
  return page.__ctbVitals ?? null;
};
