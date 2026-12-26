import type { Page, Request } from './browser.ts';
import type { DoubledResponse } from './settings/doubles.ts';

/** Conditions qu'un parcours pose sur sa seule page : réponses doublées, date. Le service réel ne reçoit pas les requêtes doublées. */

const failures = { refused: 'connectionrefused', offline: 'internetdisconnected', timeout: 'timedout' } as const;

export const doubleOf = (responses: readonly DoubledResponse[], asked: { method: string; url: string }): DoubledResponse | undefined =>
  responses.find(({ url, method }) => (method === undefined || method === asked.method) && new RegExp(url).test(asked.url));

const bodyOf = ({ json, text }: DoubledResponse): string => (json === undefined ? (text ?? '') : JSON.stringify(json));

/** Requêtes auxquelles un double a répondu : leur échec est voulu par le parcours. */
const answeredByDouble = new WeakSet<Request>();
export const isDoubled = (request: Request): boolean => answeredByDouble.has(request);

/** Remplace les réponses doublées de la page ; une liste vide rend les vraies réponses. */
export async function useDoubles(page: Page, responses: readonly DoubledResponse[]): Promise<void> {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  if (!responses.length) return;
  await page.route(
    (url) => responses.some((response) => new RegExp(response.url).test(url.href)),
    async (route) => {
      const request = route.request();
      const double = doubleOf(responses, { method: request.method(), url: request.url() });
      if (!double) return route.fallback();
      answeredByDouble.add(request);
      if (double.failure === 'pending') return undefined;
      if (double.failure) return route.abort(failures[double.failure]);
      const origin = (await request.headerValue('origin')) ?? '*';
      return route.fulfill({
        status: double.status ?? 200,
        contentType: double.contentType ?? (double.json === undefined ? 'text/plain; charset=utf-8' : 'application/json'),
        headers: { 'access-control-allow-origin': origin, ...(origin === '*' ? {} : { 'access-control-allow-credentials': 'true' }) },
        body: bodyOf(double),
      });
    },
  );
}

/** Dans la page : `Date` part de `start` à l'ouverture de chaque document, puis avance avec le temps réel. */
function startDateAt(start: number): void {
  const holder = window as { ctbDateStart?: number };
  const installed = holder.ctbDateStart !== undefined;
  holder.ctbDateStart = start - performance.now();
  if (installed) return;
  const now = () => Math.floor((holder.ctbDateStart ?? 0) + performance.now());
  window.Date = new Proxy(Date, {
    apply: (real) => new real(now()).toString(),
    construct: (real, given: unknown[], target) => Reflect.construct(real, given.length ? given : [now()], target),
    get: (real, key, receiver) => (key === 'now' ? now : Reflect.get(real, key, receiver)),
  });
}

/** Fixe la date de la page, maintenant et dans chaque document qu'elle ouvrira. */
export async function useDate(page: Page, date: string): Promise<void> {
  const start = Date.parse(date);
  if (Number.isNaN(start)) throw new Error(`date invalide : ${date} ; date et heure ISO 8601 avec fuseau attendues`);
  await page.addInitScript(startDateAt, start);
  await page.evaluate(startDateAt, start);
}

/** Dans la page : chargée, polices prêtes, et aucun témoin d'attente encore visible. */
export function sceneReady(waiting: readonly string[]): boolean {
  if (document.readyState !== 'complete' || document.fonts.status !== 'loaded') return false;
  return !waiting.some((selector) => [...document.querySelectorAll(selector)].some((element) => element.checkVisibility({ opacityProperty: true, visibilityProperty: true })));
}
