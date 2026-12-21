import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { bodyText, parseHurl } from '../src/hurl.ts';
import { receivedText } from '../src/http.ts';

const hasHurl = spawnSync('hurl', ['--version']).status === 0;

const one = '`{"a":"x\\"y","b":"\\\\n","c":"l1\\nl2"}`';
const multi = ['```', '{"a":"x\\"y"}', '', '```'].join('\n');
const texts = (base: string) => [`# Une ligne\nPOST ${base}/a\n${one}`, `# Multiligne\nPOST ${base}/b\n${multi}`].join('\n\n') + '\n';

test('le banc lit un corps entre accents graves comme hurl 8 : \\" devient ", et un corps multiligne finit par un saut de ligne', () => {
  const [a, b] = parseHurl(texts('http://127.0.0.1:1'), 'http://127.0.0.1:1');
  assert.equal(a.request.body, '{"a":"x"y","b":"\\n","c":"l1\nl2"}');
  assert.equal(b.request.body, '{"a":"x\\"y"}\n\n');
});

test('les octets du banc sont ceux que hurl 8 envoie, à la lecture et après réécriture du corps', { skip: !hasHurl && 'hurl absent' }, async () => {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      bodies.push(body);
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const run = (text: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('hurl', ['--no-output'], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', reject);
      child.on('close', () => resolve());
      child.stdin!.end(text);
    });
  try {
    await run(texts(base));
    const parsed = parseHurl(texts(base), base).map((e) => e.request.body);
    assert.deepEqual(bodies, parsed);
    const rewritten = parsed.map((body, i) => `# Pas ${i}\nPOST ${base}/r\n${bodyText(body!)}`).join('\n\n') + '\n';
    bodies.length = 0;
    await run(rewritten);
    assert.deepEqual(bodies, parsed);
    assert.deepEqual(parseHurl(rewritten, base).map((e) => e.request.body), parsed);
  } finally {
    server.close();
  }
});

test('un échec de capture ou d assertion cite le statut reçu et le début du corps, borné', () => {
  assert.equal(receivedText(500, '{"error":\n "boom"}'), 'reçu HTTP 500, corps « {"error": "boom"} »');
  assert.equal(receivedText(204, ''), 'reçu HTTP 204, corps vide');
  assert.equal(receivedText(200, { token: null }), 'reçu HTTP 200, corps « {"token":null} »');
  const long = receivedText(400, 'x'.repeat(1000));
  assert.ok(long.endsWith('… »') && long.length < 340);
});
