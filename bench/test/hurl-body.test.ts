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

const mustache = (base: string) =>
  [
    `# Gabarit JSON\nPOST ${base}/j\n{"html": "<h1>\\u007b{ title }}</h1>", "slug": "{{slug}}"}`,
    `# Gabarit texte\nPOST ${base}/t\nX-Gabarit: \\u{7b}{ title }}\n\`<h1>\\u{7b}{ title }} {{slug}}</h1>\``,
    `# Gabarit formulaire\nPOST ${base}/f\n[Form]\nhtml: \\u{7b}{ title }}`,
  ].join('\n\n') + '\n';

test('accolades doubles littérales (gabarit {{ title }}) : formes d échappement de hurl 8 lues, envoyées et réécrites à l identique', { skip: !hasHurl && 'hurl absent' }, async () => {
  const { HttpClient } = await import('../src/http.ts');
  const { renderHurl, hurlFaults, literalBraces } = await import('../src/hurl.ts');
  const sent: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      sent.push(`${req.headers['x-gabarit'] ?? ''}|${body}`);
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const hurl = (text: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('hurl', ['--no-output', '--variable', 'slug=s1'], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', reject);
      child.on('close', () => resolve());
      child.stdin!.end(text);
    });
  const bench = async (text: string) => {
    const client = new HttpClient();
    const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
    for (const action of parseHurl(text, base)) {
      await client.step({ action, contract: { baseUrl: base, sources: [], coverage: {} } as any, pool, server: { hold: async () => {}, release: async () => [] } as any, variables: { slug: 's1' } });
    }
  };
  try {
    await hurl(mustache(base));
    const expected = [...sent];
    assert.deepEqual(expected, ['|{"html": "<h1>\\u007b{ title }}</h1>", "slug": "s1"}', '{{ title }}|<h1>{{ title }} s1</h1>', '|html=%7B%7B%20title%20%7D%7D']);
    sent.length = 0;
    await bench(mustache(base));
    // Formulaire : le banc encode l'espace en +, hurl en %20 ; même valeur décodée.
    assert.deepEqual(sent.map((x) => x.replace(/\+/g, '%20')), expected);
    const rewritten = renderHurl(parseHurl(mustache(base), base).map(({ line: _l, ...e }) => e), base);
    assert.deepEqual(hurlFaults(rewritten, base), []);
    sent.length = 0;
    await hurl(rewritten);
    assert.deepEqual(sent, expected);
    assert.match(literalBraces, /\\u007b\{ title \}\} dans un corps JSON, \\u\{7b\}\{ title \}\}/);
  } finally {
    server.close();
  }
});

test('valeurs d en-tête, de [Query], [Form] et [Cookies] comme hurl 8 : guillemets gardés, échappements décodés, réécriture à l identique', { skip: !hasHurl && 'hurl absent' }, async () => {
  const { HttpClient } = await import('../src/http.ts');
  const { renderHurl } = await import('../src/hurl.ts');
  const sent: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      sent.push(JSON.stringify([req.url, req.headers['x-t'], req.headers.cookie, body]));
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const text = [
    `# Valeurs entre guillemets\nPOST ${base}/a\nX-T: "h v" a\\tb\\\\c\\#d # commentaire\n[Query]\nq: "a b"\nr: x\\#y\n[Form]\nf: "x\\ty"\ng: {"k":"v"}\n[Cookies]\nc: "v"`,
    `# Valeurs nues\nPOST ${base}/b\nX-T: plain\n[Form]\nf: a\\\\b\\"c`,
  ].join('\n\n') + '\n';
  const hurl = (t: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('hurl', ['--no-output'], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', reject);
      child.on('close', () => resolve());
      child.stdin!.end(t);
    });
  const bench = async (t: string) => {
    const client = new HttpClient();
    const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
    for (const action of parseHurl(t, base)) {
      await client.step({ action, contract: { baseUrl: base, sources: [], coverage: {} } as any, pool, server: { hold: async () => {}, release: async () => [] } as any, variables: {} });
    }
  };
  // Formulaire : le banc encode l'espace en +, hurl en %20 ; même valeur décodée.
  const norm = (xs: string[]) => xs.map((x) => x.replace(/\+/g, '%20'));
  try {
    await hurl(text);
    const expected = [...sent];
    assert.deepEqual(JSON.parse(expected[0]), ['/a?q=%22a%20b%22&r=x%23y', '"h v" a\tb\\c#d', 'c="v"', 'f=%22x%09y%22&g=%7B%22k%22%3A%22v%22%7D']);
    sent.length = 0;
    await bench(text);
    assert.deepEqual(norm(sent), norm(expected));
    const rewritten = renderHurl(parseHurl(text, base).map(({ line: _l, ...e }) => e), base);
    sent.length = 0;
    await hurl(rewritten);
    assert.deepEqual(norm(sent), norm(expected));
    assert.throws(() => parseHurl(`# Inconnu\nGET ${base}/x\nX-T: a\\xb\n`, base), /échappement inconnu \\x/);
  } finally {
    server.close();
  }
});
