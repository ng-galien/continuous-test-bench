import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchSourceProvider } from '../src/source-provider.ts';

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
