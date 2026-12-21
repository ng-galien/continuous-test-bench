import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchSourceProvider, fileKindOf } from '../src/source-provider.ts';

test('une version se lit par son empreinte, même enregistrée d abord sous un autre chemin', async () => {
  const blobs = [{ hash: 'h1', path: 'app/ancien.js', content: 'contenu' }];
  const pool: any = {
    query: async (sql: string, params: unknown[]) => {
      assert.doesNotMatch(sql, /path\s*=/);
      return { rows: blobs.filter((b) => b.hash === params[0]).map(({ hash, content }) => ({ hash, content })) };
    },
  };
  const provider = new BenchSourceProvider(pool, { sources: [] } as any);
  assert.deepEqual(await provider.read('app/renomme.js', 'h1'), { path: 'app/renomme.js', version: 'h1', content: 'contenu' });
  assert.equal(await provider.read('app/renomme.js', 'inconnue'), null);
});

test('le type d un fichier vient de son chemin : test et configuration avant le langage', () => {
  const kinds = Object.fromEntries(
    ['app/src/a.ts', 'app/src/b.mjs', 'app/sql/schema.sql', 'app/index.html', 'app/s.css', 'app/data.json', 'app/README.md', 'app/test/a.test.ts', 'app/src/x.spec.js', 'app/package.json', 'app/tsconfig.build.json', 'app/vite.config.ts', 'app/compose.yaml', 'app/logo.svg'].map((p) => [p, fileKindOf(p)]),
  );
  assert.deepEqual(kinds, {
    'app/src/a.ts': 'ts', 'app/src/b.mjs': 'js', 'app/sql/schema.sql': 'sql', 'app/index.html': 'html', 'app/s.css': 'css', 'app/data.json': 'json', 'app/README.md': 'md',
    'app/test/a.test.ts': 'test', 'app/src/x.spec.js': 'test', 'app/package.json': 'config', 'app/tsconfig.build.json': 'config', 'app/vite.config.ts': 'config', 'app/compose.yaml': 'config', 'app/logo.svg': 'other',
  });
});
