import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as z from 'zod';
import { unknownArguments } from '../src/mcp.ts';

const shape = { after: z.number().optional(), change: z.number().optional(), waitMs: z.number().optional() };

test('un argument inconnu est refusé avec les arguments admis', () => {
  assert.equal(
    unknownArguments('change_response', shape, { chnage: 119 }),
    'change_response : argument inconnu chnage. Arguments admis : after, change, waitMs.',
  );
});

test('les arguments admis passent', () => {
  assert.equal(unknownArguments('change_response', shape, { change: 119, waitMs: 10 }), undefined);
  assert.equal(unknownArguments('change_response', shape, {}), undefined);
});

test('chaque outil MCP refuse un argument inconnu en donnant les arguments admis', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { buildServer } = await import('../src/mcp.ts');
  const server = buildServer({} as any);
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  assert.ok(tools.length >= 15);
  for (const tool of tools) {
    const admitted = Object.keys((tool.inputSchema as any).properties ?? {});
    const result: any = await client.callTool({ name: tool.name, arguments: { inconnu: 1 } });
    assert.equal(result.isError, true, tool.name);
    const text = result.content[0].text as string;
    assert.match(text, new RegExp(`${tool.name} : argument inconnu inconnu\\. Arguments admis : ${admitted.join(', ') || 'aucun'}\\.`), tool.name);
  }
  await client.close();
});
