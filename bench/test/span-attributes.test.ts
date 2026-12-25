import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactSpanAttributes } from '../src/api/resources/journeys.ts';

test('les attributs de code, de base et d outil d IA passent avant la limite des 40 clés d un span', () => {
  const noise = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`aaa.${String(i).padStart(2, '0')}`, 'x']));
  const wanted = {
    'code.function.name': 'readMeta',
    'code.file.path': 'store/browser/player.ts',
    'code.line.number': 149,
    'db.system.name': 'sqlite',
    'db.collection.name': 'document',
    'gen_ai.tool.name': 'publish_document',
  };
  const out = compactSpanAttributes({ ...noise, ...wanted })!;
  assert.equal(Object.keys(out).length, 40);
  for (const [k, v] of Object.entries(wanted)) assert.equal(out[k], v, k);
});

test('les spans d un pas s ordonnent sur leur début en nanosecondes, et le banc horodate les siens sous la milliseconde', async () => {
  const { formatStepSpans } = await import('../src/api/resources/journeys.ts');
  const { hrNs } = await import('../src/clock.ts');
  const ms = 1766340000000n * 1_000_000n;
  const row = (id: string, start: bigint) => ({ span_id: id, parent_span_id: 'p', service: 's', name: id, kind: 3, start_ns: String(start), end_ns: String(start + 10n), status_code: 1, attributes: {} }) as any;
  // Deux frères de la même milliseconde, reçus dans le désordre.
  assert.deepEqual(formatStepSpans([row('second', ms + 700_000n), row('premier', ms + 200_000n)]).map((s) => s.spanId), ['premier', 'second']);
  const a = hrNs();
  const b = hrNs();
  assert.ok(b >= a);
  const spread = new Set(Array.from({ length: 50 }, () => hrNs() % 1_000_000n));
  assert.ok(spread.size > 1 && [...spread].some((x) => x !== 0n), 'des instants sous la milliseconde');
  assert.ok(Math.abs(Number(hrNs() / 1_000_000n) - Date.now()) < 50, 'même époque que Date.now');
});
