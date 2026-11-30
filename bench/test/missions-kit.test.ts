import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchKit, mcpServerName, writeKit } from '../src/launch-kit.ts';
import { roleText } from '../src/roles.ts';
import type { Mission } from '../src/missions.ts';

const mission: Mission = {
  id: 3, role: 'responder', projectId: 1, project: 'sample-app', productId: null, product: null, unitId: null, unit: null, objective: 'Répondre aux changements de features/shelf',
  limits: ['features/shelf seulement'], agent: 'repondant-3', state: 'created', createdBy: null, createdAt: new Date(), startedAt: null, lastSeenAt: null, expiresAt: null,
  endedAt: null, result: null, stoppedBy: null,
};

test('le kit rend la configuration MCP avec le jeton, les variables, le dossier et le texte de démarrage', () => {
  const kit = launchKit(mission, 'ctbm_secret', { mcpUrl: 'http://127.0.0.1:4470/mcp', workdir: '/srv/sample-app' });
  assert.deepEqual(kit.mcpConfig.mcpServers[mcpServerName], { type: 'http', url: 'http://127.0.0.1:4470/mcp', headers: { Authorization: 'Bearer ctbm_secret' } });
  assert.deepEqual(kit.env, { CTB_MISSION: '3', CTB_MISSION_TOKEN: 'ctbm_secret', CTB_MCP_URL: 'http://127.0.0.1:4470/mcp' });
  assert.equal(kit.workdir, '/srv/sample-app');
  assert.ok(kit.startText.startsWith(roleText('responder')));
  assert.match(kit.startText, /Objectif : Répondre aux changements de features\/shelf/);
  assert.match(kit.startText, /- features\/shelf seulement/);
  assert.match(kit.startText, /Dossier de travail : \/srv\/sample-app/);
  assert.match(kit.startText, /Première action : mission_brief\./);
});

test('les fichiers du kit ne sont lisibles que par leur propriétaire', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-'));
  try {
    const files = writeKit(dir, launchKit(mission, 'ctbm_secret', { mcpUrl: 'http://127.0.0.1:4470/mcp', workdir: null }));
    assert.deepEqual(files.map((f) => path.basename(f)), ['.mcp.json', 'mission.env', 'start.md']);
    for (const f of files) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);
    assert.equal(JSON.parse(fs.readFileSync(files[0], 'utf8')).mcpServers[mcpServerName].headers.Authorization, 'Bearer ctbm_secret');
    assert.match(fs.readFileSync(files[1], 'utf8'), /^CTB_MISSION=3\nCTB_MISSION_TOKEN=ctbm_secret\n/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
