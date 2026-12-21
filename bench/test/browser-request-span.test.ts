import assert from 'node:assert/strict';
import test from 'node:test';
import { SentSpans } from '../src/browser.ts';

test('le span d\'une requête du navigateur est celui que son traceparent a porté, dans l\'ordre d\'envoi', () => {
  const sent = new SentSpans();
  const step = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };
  const first = sent.draw('GET', 'http://app.test/api/budget', step);
  const second = sent.draw('GET', 'http://app.test/api/budget', step);
  const post = sent.draw('POST', 'http://app.test/api/budget', step);
  assert.notEqual(first, second);
  assert.deepEqual(sent.take('POST', 'http://app.test/api/budget'), { traceId: step.traceId, spanId: post, parentSpanId: step.spanId });
  assert.equal(sent.take('GET', 'http://app.test/api/budget')?.spanId, first);
  assert.equal(sent.take('GET', 'http://app.test/api/budget')?.spanId, second);
  assert.equal(sent.take('GET', 'http://app.test/api/budget'), undefined);
});

test('hors d\'un pas, aucun span de requête n\'est retenu', () => {
  const sent = new SentSpans();
  sent.draw('GET', 'http://app.test/', { traceId: null, spanId: null });
  assert.equal(sent.take('GET', 'http://app.test/'), undefined);
});

test('les spans jamais repris sont oubliés au-delà du plafond', () => {
  const sent = new SentSpans();
  const step = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16) };
  for (let i = 0; i < 1001; i++) sent.draw('GET', `http://app.test/${i}`, step);
  assert.equal(sent.take('GET', 'http://app.test/0'), undefined);
  assert.ok(sent.take('GET', 'http://app.test/1000'));
});
