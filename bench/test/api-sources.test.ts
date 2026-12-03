import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { tokenHash, type Token, type TokenStore } from '../src/api/auth.ts';
import type { ApiDb } from '../src/api/db.ts';
import { ApiError } from '../src/api/errors.ts';
import { diffProjectSource, listProjectSources, maxSourceBytes, readProjectSource } from '../src/api/resources/sources.ts';
import { routes } from '../src/api/routes.ts';
import { apiServer } from '../src/api/server.ts';

function git(cwd: string, args: string[]) {
  execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' },
    stdio: 'ignore',
  });
}

function makeDb(projects: { id: number; name: string; dir: string | null }[], heads: Record<string, string>, blobs: Record<string, string>): ApiDb {
  return {
    pool: {
      query: async (sql: string, params: any[] = []) => {
        if (sql === 'select 1') return { rows: [{ '?column?': 1 }] };
        if (sql.includes('from project where name = $1')) {
          const found = projects.find((p) => p.name === params[0]);
          return { rows: found ? [found] : [] };
        }
        if (sql.includes('from source_head where path like $1')) {
          const prefix = String(params[0]).replace(/%$/, '');
          return { rows: Object.entries(heads).filter(([k]) => k.startsWith(prefix)).map(([k, hash]) => ({ path: k, hash })) };
        }
        if (sql.includes('from source_blob where hash = $1')) {
          const content = blobs[params[0]];
          return { rows: content !== undefined ? [{ hash: params[0], content }] : [] };
        }
        if (sql.includes('from source_head h join source_blob b')) {
          const hash = heads[params[0]];
          const content = hash ? blobs[hash] : undefined;
          return { rows: content !== undefined ? [{ hash, content }] : [] };
        }
        return { rows: [] };
      },
    },
    rulesOf: async () => ({}),
  } as unknown as ApiDb;
}

test('fournisseur de sources : listage, lecture, diffs staged/unstaged, versions CTB et garde-fous de sécurité', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-sources-test-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-sources-outside-'));
  try {
    const outsideSecret = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'hors-dossier\n');

    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'bench'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), '# Demo\n');
    fs.writeFileSync(path.join(root, 'src/app.js'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(root, 'bench/contract.json'), JSON.stringify({ secrets: 'bench/secrets.json' }));
    fs.writeFileSync(path.join(root, 'bench/secrets.json'), JSON.stringify({ api_key: 'SUPER-SECRET-VALUE' }));
    fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from([0x61, 0x00, 0x62]));
    fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(maxSourceBytes + 10));
    fs.symlinkSync(outsideSecret, path.join(root, 'link.txt'));

    git(root, ['init', '-b', 'main']);
    git(root, ['add', 'README.md', 'src/app.js', 'bench/contract.json']);
    git(root, ['commit', '-m', 'init']);

    // Modification indexée (staged) puis modification non indexée (unstaged)
    fs.writeFileSync(path.join(root, 'src/app.js'), 'export const v = 2;\n');
    git(root, ['add', 'src/app.js']);
    fs.writeFileSync(path.join(root, 'src/app.js'), 'export const v = 3;\n');
    // Nouveau fichier non suivi
    fs.writeFileSync(path.join(root, 'src/new.js'), 'export const n = 1;\n');

    const h1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const h2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const db = makeDb(
      [
        { id: 1, name: 'demo', dir: root },
        { id: 2, name: 'db-only', dir: null },
      ],
      { 'demo/src/app.js': h2, 'db-only/index.js': h1 },
      { [h1]: 'const old = 1;\n', [h2]: 'const old = 2;\n' },
    );

    // Listage dépôt Git complet sans secrets ni liens symboliques ni fichiers > 1 Mio
    const listed = await listProjectSources(db, 'demo');
    assert.equal(listed.origin, 'repository');
    const paths = listed.items.map((i) => i.path);
    assert.ok(paths.includes('README.md'));
    assert.ok(paths.includes('src/app.js'));
    assert.ok(paths.includes('src/new.js'));
    assert.ok(!paths.includes('bench/secrets.json'));
    assert.ok(!paths.includes('link.txt'));
    assert.ok(!paths.includes('big.txt'));

    // Lecture fichier hors sources[] (README.md) et version historique CTB
    const readme = await readProjectSource(db, 'demo', 'README.md');
    assert.equal(readme.origin, 'repository');
    assert.equal(readme.content, '# Demo\n');

    const hist = await readProjectSource(db, 'demo', 'src/app.js', h1);
    assert.equal(hist.origin, 'database');
    assert.equal(hist.version, h1);
    assert.equal(hist.content, 'const old = 1;\n');

    // Repli en base hors Git / sans dossier
    const dbOnly = await readProjectSource(db, 'db-only', 'index.js');
    assert.equal(dbOnly.origin, 'database');
    assert.equal(dbOnly.content, 'const old = 1;\n');

    // Diff Git séparant staged (HEAD->index) et unstaged (index->working)
    const diff = await diffProjectSource(db, 'demo', 'src/app.js');
    assert.equal(diff.mode, 'git');
    assert.equal(diff.changed, true);
    assert.equal(diff.comparisons.length, 2);
    assert.equal(diff.comparisons[0]!.id, 'staged');
    assert.equal(diff.comparisons[0]!.before, 'export const v = 1;\n');
    assert.equal(diff.comparisons[0]!.after, 'export const v = 2;\n');
    assert.equal(diff.comparisons[1]!.id, 'unstaged');
    assert.equal(diff.comparisons[1]!.before, 'export const v = 2;\n');
    assert.equal(diff.comparisons[1]!.after, 'export const v = 3;\n');

    // Diff entre deux versions CTB
    const vdiff = await diffProjectSource(db, 'demo', 'src/app.js', { from: h1, to: h2 });
    assert.equal(vdiff.mode, 'versions');
    assert.equal(vdiff.changed, true);
    assert.equal(vdiff.comparisons[0]!.before, 'const old = 1;\n');
    assert.equal(vdiff.comparisons[0]!.after, 'const old = 2;\n');

    // Refus de sécurité (AC-10.1), variantes de casse (FS insensible à la casse) et lien dur vers secrets
    fs.linkSync(path.join(root, 'bench/secrets.json'), path.join(root, 'hardlink-secret.json'));
    const refusedCases: [string, string][] = [
      ['../outside/secret.txt', 'invalid_parameter'],
      ['link.txt', 'forbidden'],
      ['.git/config', 'forbidden'],
      ['.GIT/config', 'forbidden'],
      ['bench/secrets.json', 'forbidden'],
      ['bench/Secrets.json', 'forbidden'],
      ['BENCH/SECRETS.JSON', 'forbidden'],
      ['hardlink-secret.json', 'forbidden'],
      ['binary.dat', 'invalid_parameter'],
      ['big.txt', 'payload_too_large'],
    ];
    for (const [badPath, expectedCode] of refusedCases) {
      await assert.rejects(
        () => readProjectSource(db, 'demo', badPath),
        (err: unknown) => err instanceof ApiError && err.code === expectedCode && !err.message.includes('SUPER-SECRET-VALUE'),
        `read ${badPath}`,
      );
      await assert.rejects(
        () => diffProjectSource(db, 'demo', badPath),
        (err: unknown) => err instanceof ApiError && err.code === expectedCode && !err.message.includes('SUPER-SECRET-VALUE'),
        `diff ${badPath}`,
      );
    }

    // Routes REST avec contrôle de portée sources:read
    const tokens: Record<string, Token> = {
      [tokenHash('ctb_read')]: { id: 1, label: 'read', scopes: ['bench:read'], revokedAt: null },
      [tokenHash('ctb_src')]: { id: 2, label: 'src', scopes: ['sources:read'], revokedAt: null },
    };
    const store: TokenStore = { byHash: async (h) => tokens[h], activeCount: async () => 2 };
    const server = apiServer(routes({ pollMs: 50 }), db, store);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const reqJson = (p: string, tok: string) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path: p, headers: { authorization: `Bearer ${tok}` } }, (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(raw) }));
        });
        r.on('error', reject);
        r.end();
      });
    try {
      assert.equal((await reqJson('/api/v1/projects/demo/sources', 'ctb_read')).status, 403);
      const listRes = await reqJson('/api/v1/projects/demo/sources', 'ctb_src');
      assert.equal(listRes.status, 200);
      assert.ok(listRes.body.items.some((i: any) => i.path === 'README.md'));
      const readRes = await reqJson('/api/v1/projects/demo/sources?path=README.md', 'ctb_src');
      assert.equal(readRes.status, 200);
      assert.equal(readRes.body.content, '# Demo\n');
      const diffRes = await reqJson('/api/v1/projects/demo/sources/diff?path=src/app.js', 'ctb_src');
      assert.equal(diffRes.status, 200);
      assert.equal(diffRes.body.comparisons.length, 2);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
