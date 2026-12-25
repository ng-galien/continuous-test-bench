import type { CDPSession } from '../browser.ts';
import type { Rules } from '../config.ts';
import { livingRule } from '../living.ts';
import type { RequestSeen } from './audit-model.ts';

/** Trafic d'une page : chaque requête avec son type, son statut, son poids reçu et son échec, et les en-têtes du document. */

export class Traffic {
  private readonly requests = new Map<string, RequestSeen>();
  private document: { status: number; headers: Record<string, string> } = { status: 0, headers: {} };
  private readonly rules: Rules;

  private constructor(rules: Rules) {
    this.rules = rules;
  }

  static async on(cdp: CDPSession, rules: Rules): Promise<Traffic> {
    const traffic = new Traffic(rules);
    const { requests } = traffic;
    cdp.on('Network.requestWillBeSent', ({ requestId, request, type, redirectResponse }) => {
      const before = requests.get(requestId);
      if (before && redirectResponse) requests.set(`${requestId}:${request.url}`, { ...before, status: redirectResponse.status, bytes: redirectResponse.encodedDataLength });
      if (!/^https?:/.test(request.url)) return;
      const { pathname, search } = new URL(request.url);
      const living = livingRule(pathname + search, 'network', rules);
      requests.set(requestId, { url: request.url, method: request.method, type: type ?? 'Other', status: 0, bytes: 0, ...(living ? { living } : {}) });
    });
    cdp.on('Network.responseReceived', ({ requestId, response, type, frameId }) => {
      const seen = requests.get(requestId);
      if (seen) seen.status = response.status;
      if (type === 'Document' && frameId && !traffic.document.status) {
        traffic.document = { status: response.status, headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name.toLowerCase(), value])) };
      }
    });
    cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
      const seen = requests.get(requestId);
      if (seen) seen.bytes = encodedDataLength;
    });
    cdp.on('Network.loadingFailed', ({ requestId, errorText, blockedReason, canceled }) => {
      const seen = requests.get(requestId);
      if (seen && !canceled) seen.failure = blockedReason ? `${errorText} (${blockedReason})` : errorText;
    });
    await cdp.send('Network.enable');
    return traffic;
  }

  read(): { requests: RequestSeen[]; status: number; headers: Record<string, string> } {
    return { requests: [...this.requests.values()], ...this.document };
  }
}
