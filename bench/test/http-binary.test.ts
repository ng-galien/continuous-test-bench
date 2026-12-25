import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { saveStep } from '../src/common.ts';
import { compareStep, type Measures } from '../src/compare.ts';
import type { Rules } from '../src/config.ts';
import { listMigrations } from '../src/db.ts';
import { HttpClient, receivedText } from '../src/http.ts';
import { hurlFaults, inferAsserts, parseHurl, renderHurl, rereadText, type HurlEntry } from '../src/hurl.ts';
import { responseOf } from '../src/thread.ts';

const hasHurl = spawnSync('hurl', ['--version']).status === 0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-binary-'));
const data = path.join(dir, 'pg');
const port = 58000 + Math.floor(Math.random() * 1500);
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let pool: pg.Pool;
let captureId: number;
let base = '';
let calls = 0;
const received: Buffer[] = [];

/** PDF produit à la demande : une date qui change à chaque appel, des octets nuls. */
const pdf = () => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 1, 2, 0xff, 0xfe]), Buffer.from(`\n/CreationDate (D:${String(++calls).padStart(8, '0')})\n%%EOF\n`)]);
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0x41, 0x42, 0, 0]);
const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.url!.startsWith('/api/export-pdf')) res.writeHead(200, { 'content-type': 'application/pdf' }).end(pdf());
    else if (req.url!.startsWith('/api/export-atelier')) res.writeHead(200, { 'content-type': 'application/zip' }).end(zip);
    else if (req.url!.startsWith('/api/nul-text')) res.writeHead(200, { 'content-type': 'text/plain' }).end(Buffer.from('a\0b'));
    else if (req.url!.startsWith('/api/nul-json')) res.writeHead(200, { 'content-type': 'application/json' }).end('{"a":"x\\u0000y","b":1}');
    else if (req.url!.startsWith('/api/echo')) {
      received.push(Buffer.concat(chunks));
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.concat(chunks));
    } else res.writeHead(404).end();
  });
});

const rules: Rules = { version: 1, volatile: [], budgets: { requests: { ratio: 0.5, absolute: 2 }, latencyMs: { ratio: 100, absolute: 60000 }, pageHeight: { ratio: 0.25, absolute: 40 } } } as Rules;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ baseUrl: base, sources: [], coverage: {} }) as any;
const run = (action: HurlEntry, client = new HttpClient()) => client.step({ action, contract: contract(), pool, server: coverage, variables: {}, actionTimeoutMs: 3000 });

const recorded = (text: string) => `# Exporter le PDF
GET ${base}/api/export-pdf?name=doc
HTTP 200
${text}
# Exporter l archive
GET ${base}/api/export-atelier?name=doc
HTTP 200

# Lire un texte à octet nul
GET ${base}/api/nul-text

# Lire un JSON à \\u0000
GET ${base}/api/nul-json
`;

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 4 });
  for (const m of listMigrations()) await pool.query(fs.readFileSync(m.file, 'utf8'));
  await pool.query("insert into ruleset (hash, kind, content) values ('r1', 'rules', '{}')");
  const project = (await pool.query("insert into project (name, dir, registered_at) values ('atelier', '/srv/atelier', now()) returning id")).rows[0].id;
  captureId = (await pool.query("insert into capture (journey_name, origin, rules_hash, project_id) values ('export', 'session', 'r1', $1) returning id", [project])).rows[0].id;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  server.close();
  await pool?.end();
  execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('une réponse binaire, ou textuelle à octet nul, s enregistre en base par son type, sa taille et son empreinte, jamais par son texte', async () => {
  const entries = parseHurl(recorded(''), base);
  const steps: unknown[] = [];
  for (const [i, e] of entries.entries()) {
    const step = await run(e);
    assert.equal(step.outcome, 'done', String(step.error));
    await saveStep(pool, captureId, i + 1, step, []);
    steps.push(step);
  }
  const rows = (await pool.query('select measures from capture_step where capture_id = $1 order by ordinal', [captureId])).rows.map((r) => r.measures as Measures);
  const [p, z, t, j] = rows.map((m) => m.http!);
  assert.equal(p.binary!.type, 'application/pdf');
  assert.equal(p.binary!.head.slice(0, 10), '255044462d');
  assert.match(String(p.body), /^binaire application\/pdf, \d+ octets, sha256 [0-9a-f]{64}, début 255044462d/);
  assert.ok(!String(p.body).includes('%PDF'));
  assert.deepEqual([z.binary!.type, z.binary!.size, z.binary!.sha256], ['application/zip', 12, createHash('sha256').update(zip).digest('hex')]);
  assert.equal(t.binary!.type, 'text/plain', 'type textuel contredit par un octet nul');
  assert.equal(j.binary, undefined);
  assert.equal(j.body, '{"a":"x\\u0000y","b":1}', 'JSON à \\u0000 gardé en texte');

  // Rejeu propre : un PDF dont la date change reste conforme ; type et statut stricts.
  const replayed: Measures[] = [];
  for (const e of entries) replayed.push((await run(e)).measures);
  replayed.forEach((obs, i) => assert.deepEqual(compareStep(rows[i], obs, rules, {}, {}).deviations, [], `pas ${i + 1}`));
  assert.notEqual(replayed[0].http!.binary!.sha256, p.binary!.sha256);
  const asText = structuredClone(replayed[1]);
  delete asText.http!.binary;
  asText.http!.body = 'PK';
  assert.deepEqual(compareStep(rows[1], asText, rules, {}, {}).deviations.map((d) => [d.measure, d.reference, d.observed]), [['body', 'corps binaire', 'corps textuel']]);

  // Assertions déduites des deux passages : signature et type, ni taille ni empreinte ; le texte rendu se relit sur l enregistrement.
  const inferred = entries.map((e, i) => {
    const one = rows[i].http!;
    const two = replayed[i].http!;
    const { asserts } = inferAsserts({ body: one.body, headers: one.headers, vars: {}, binary: one.binary }, { body: two.body, headers: two.headers, vars: {}, binary: two.binary });
    return { ...e, status: one.status, asserts };
  });
  assert.deepEqual(inferred[0].asserts, ['header "content-type" == "application/pdf"', 'bytes startsWith hex,25504446;']);
  const text = renderHurl(inferred.map(({ line: _l, ...e }) => e), base);
  assert.deepEqual(hurlFaults(text, base), []);
  assert.deepEqual(rereadText(text, base, rows.map((m) => ({ response: responseOf(m.http), vars: {} }))), []);
});

test('assertions sur les octets : tenues, non tenues avec statut, type, taille et premiers octets ; relues hors ligne', async () => {
  const size = pdf().length;
  const asserts = `[Asserts]
bytes startsWith hex,255044462d;
bytes count == ${size}
bytes count > 10
bytes contains hex,000102;
bytes endsWith hex,0a;
sha256 isCollection
md5 exists
`;
  const [ok] = parseHurl(recorded(asserts), base);
  const held = await run(ok);
  assert.deepEqual(held.measures.http!.failed, []);
  assert.equal(held.outcome, 'done');

  const sha = held.measures.http!.binary!.sha256;
  const [strict] = parseHurl(recorded(`[Asserts]\nsha256 == hex,${sha};\nbytes startsWith hex,504b;\nbytes count == 3\nbody contains "PDF"\n`), base);
  const unmet = (await run(strict)).measures.http!;
  assert.deepEqual(
    unmet.failed!.map((f) => f.expected),
    [`sha256 == hex,${sha};`, 'bytes startsWith hex,504b;', 'bytes count == 3', 'body contains "PDF"'],
    'empreinte stricte seulement par assertion : le PDF redemandé a une autre date',
  );
  assert.match(unmet.failed![1].actual, /^octets 255044462d312e340a000102fffe0a[0-9a-f]{34}… \(\d+\)$/);
  assert.match(receivedText(unmet.status, unmet.body), /^reçu HTTP 200, corps « binaire application\/pdf, \d+ octets, sha256 [0-9a-f]{64}, début 255044462d312e34/);

  // Hors ligne : count et startsWith se jugent sur le relevé ; contains ne se juge pas sans les octets.
  const text = renderHurl([{ ...ok, asserts: ['bytes startsWith hex,25504446;', `bytes count == ${size}`, 'bytes contains hex,ffff;', `sha256 == hex,${sha};`] }], base);
  assert.deepEqual(hurlFaults(text, base), []);
  assert.deepEqual(rereadText(text, base, [{ response: responseOf(held.measures.http), vars: {} }]), []);
  const wrong = renderHurl([{ ...ok, asserts: ['bytes startsWith hex,504b;', 'bytes count == 2'] }], base);
  assert.equal(rereadText(wrong, base, [{ response: responseOf(held.measures.http), vars: {} }]).length, 2);
});

test('lecture : octets en hex ou base64, captures d octets comparées par assertion et refusées dans une requête', async () => {
  const text = `# Envoyer des octets
POST ${base}/api/echo
hex,00ff10;
HTTP 200
[Captures]
h: sha256
n: bytes count
[Asserts]
bytes == hex,00FF10;

# Renvoyer en base64
POST ${base}/api/echo?n={{n}}
base64,AP8Q;
HTTP 200
[Asserts]
sha256 == {{h}}
`;
  const entries = parseHurl(text, base);
  assert.deepEqual(entries.map((e) => [e.request.body, e.request.bodyType]), [['00ff10', 'hex'], ['AP8Q', 'base64']]);
  const client = new HttpClient();
  received.length = 0;
  const first = await run(entries[0], client);
  assert.deepEqual(first.measures.http!.failed, []);
  const second = await client.step({ action: entries[1], contract: contract(), pool, server: coverage, variables: first.measures.http!.captured, actionTimeoutMs: 3000 });
  assert.deepEqual(second.measures.http!.failed, []);
  assert.deepEqual(received.map((b) => b.toString('hex')), ['00ff10', '00ff10']);
  assert.equal(renderHurl(entries.map(({ line: _l, ...e }) => e), base).includes('hex,00ff10;\nHTTP 200'), true);
  assert.deepEqual(hurlFaults(renderHurl(entries.map(({ line: _l, ...e }) => e), base), base), []);
  assert.throws(() => parseHurl(text.replace('?n={{n}}', '?h={{h}}'), base), /capture d'octets \(sha256\)/);
  assert.throws(() => parseHurl(`# Fichier\nPOST ${base}/api/echo\nfile,a.pdf;\n`, base), /file,…; non pris en charge/);
});

test('le vrai hurl rend le même verdict et reçoit les mêmes octets que le banc', { skip: !hasHurl && 'hurl absent' }, async () => {
  const size = pdf().length;
  const verdict = async (asserts: string) => {
    const text = recorded(`[Asserts]\n${asserts}\n`);
    const [entry] = parseHurl(text, base);
    const bench = (await run(entry)).measures.http!.failed!.length === 0;
    const hurl = await new Promise<boolean>((resolve, reject) => {
      const child = spawn('hurl', ['--test', '--no-color'], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', reject);
      child.on('close', (code) => resolve(code === 0));
      child.stdin!.end(text);
    });
    return [bench, hurl];
  };
  const size2 = size + 0;
  for (const [asserts, expected] of [
    ['bytes startsWith hex,255044462d;', true],
    [`bytes count == ${size2}\nbytes count >= 2`, true],
    ['bytes contains hex,000102;\nbytes endsWith hex,0a;\nbytes not startsWith hex,00;', true],
    ['sha256 isCollection\nmd5 exists\nbytes isCollection', true],
    ['bytes startsWith hex,504b;', false],
    ['bytes count == 3', false],
    ['sha256 == hex,00;', false],
    ['bytes startsWith "%PDF"', false],
  ] as const) assert.deepEqual(await verdict(asserts), [expected, expected], asserts);

  received.length = 0;
  const text = `# Envoyer\nPOST ${base}/api/echo\nbase64,AP8Q;\nHTTP 200\n[Asserts]\nbytes == hex,00ff10;\nmd5 == hex,${createHash('md5').update(Buffer.from([0, 0xff, 0x10])).digest('hex')};\n`;
  const ok = await new Promise<number | null>((resolve) => {
    const child = spawn('hurl', ['--test'], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('close', resolve);
    child.stdin!.end(renderHurl(parseHurl(text, base).map(({ line: _l, ...e }) => e), base));
  });
  assert.equal(ok, 0);
  assert.deepEqual(received.map((b) => b.toString('hex')), ['00ff10']);
});
