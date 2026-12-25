import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { allowed, firstAction, missionInstructions, roles, roleText, rolesDir } from '../src/roles.ts';
import { ownSession, projectFor, declared, type Caller } from '../src/mission-tools.ts';
import { roleNames, type Mission } from '../src/missions.ts';

const allTools = [
  'journeys', 'session_open', 'session_act', 'session_undo', 'session_observe', 'session_targets', 'session_propose', 'session_close', 'hurl_check', 'hurl_apply', 'accept_runs', 'product_baseline', 'replay', 'rehearse',
  'propose_replacement', 'change_response', 'deviation_read', 'run_read', 'step_screen', 'run_trace', 'project_status', 'proposal_read', 'proposal_withdraw', 'proposal_wait', 'coverage_read', 'coverage_lines', 'journey_search', 'journey_texts', 'display_rules', 'query',
  'feedback', 'feedback_follow_up', 'report', 'perf', 'criteria', 'judgments', 'judge', 'judgment_follow_up',
  'tx_open', 'tx_status', 'tx_finish', 'tx_scope', 'tx_sync', 'tx_review', 'tx_commit', 'tx_rollback', 'tx_promote',
];

const mission = (over: Partial<Mission> = {}): Mission => ({
  id: 7, role: 'proposer', projectId: 1, project: 'sample-app', productId: 1, product: 'bibliotheque', unitId: 2, unit: 'etageres', objective: 'Enregistrer la création d\'étagère',
  limits: ['ne touche pas aux comptes'], agent: 'agent-7', state: 'running', createdBy: 'solution', createdAt: new Date(), startedAt: null, lastSeenAt: null, expiresAt: null,
  endedAt: null, result: null, stoppedBy: null, ...over,
});

test('chaque rôle ne nomme que des outils du banc et reçoit les outils de mission', () => {
  for (const role of roleNames) {
    for (const tool of roles[role].tools) assert.ok(allTools.includes(tool), `${role} : ${tool}`);
    assert.ok(allowed(role, 'mission_brief') && allowed(role, 'mission_end'));
  }
});

test('un agent de chaque rôle voit l outil report', async () => {
  const { buildServer } = await import('../src/mcp.ts');
  for (const role of roleNames) {
    assert.ok(allowed(role, 'report'), role);
    const server = buildServer({} as any, { mode: 'mission', mission: mission({ role }) });
    assert.ok(Object.keys((server as any)._registeredTools).includes('report'), role);
  }
});

test('le validateur lit et attend, sans session ni dépôt de proposition', () => {
  assert.ok(allowed('validator', 'proposal_wait') && allowed('validator', 'proposal_read'));
  for (const tool of ['session_open', 'session_propose', 'propose_replacement', 'feedback_follow_up', 'product_baseline']) assert.equal(allowed('validator', tool), false, tool);
});

test('seul le mainteneur consigne la suite des retours, crée une baseline et promeut vers main', () => {
  for (const role of roleNames) {
    assert.equal(allowed(role, 'feedback_follow_up'), role === 'maintainer', role);
    assert.equal(allowed(role, 'product_baseline'), role === 'maintainer', role);
    assert.equal(allowed(role, 'tx_promote'), role === 'maintainer', role);
  }
});

test('coder pilote sa transaction sans outil MCP ws_* ni relecture/promotion ; reviewer relit sans écriture ni outil MCP ws_*', () => {
  for (const tool of ['tx_open', 'tx_status', 'tx_finish', 'tx_scope', 'tx_sync', 'tx_commit', 'tx_rollback', 'replay']) {
    assert.equal(allowed('coder', tool), true, `coder devrait avoir ${tool}`);
  }
  for (const tool of ['ws_list', 'ws_read', 'ws_grep', 'ws_diff', 'ws_write', 'ws_edit', 'ws_delete', 'ws_move', 'ws_mkdir', 'ws_exec', 'tx_review', 'tx_promote', 'product_baseline', 'feedback_follow_up', 'proposal_wait']) {
    assert.equal(allowed('coder', tool), false, `coder ne doit pas avoir ${tool}`);
  }
  for (const tool of ['tx_status', 'tx_review', 'report', 'change_response']) {
    assert.equal(allowed('reviewer', tool), true, `reviewer devrait avoir ${tool}`);
  }
  for (const tool of ['ws_list', 'ws_read', 'ws_grep', 'ws_diff', 'ws_write', 'ws_edit', 'ws_delete', 'ws_exec', 'tx_open', 'tx_finish', 'tx_commit', 'tx_rollback', 'tx_promote', 'product_baseline', 'session_open']) {
    assert.equal(allowed('reviewer', tool), false, `reviewer ne doit pas avoir ${tool}`);
  }
});

test('la consigne rendue est celle du fichier distribuable', () => {
  for (const role of roleNames) {
    const file = fs.readFileSync(path.join(rolesDir, `${role}.md`), 'utf8');
    assert.equal(roleText(role), file);
    assert.ok(missionInstructions(mission({ role })).startsWith(file));
  }
});

test('la première action suit le rôle et reprend une session ouverte', () => {
  assert.match(firstAction(mission()), /^journeys \{"product": "bibliotheque"\}/);
  assert.match(firstAction(mission(), [{ session: 'abc' }]), /session_observe \{"session": "abc"\}/);
  assert.match(firstAction(mission({ role: 'validator' })), /^proposal_wait/);
  assert.match(firstAction(mission({ role: 'responder' })), /^change_response/);
  assert.match(firstAction(mission({ role: 'maintainer' })), /^query/);
  assert.match(firstAction(mission({ role: 'coder' })), /^tx_status/);
  assert.match(firstAction(mission({ role: 'reviewer' })), /^tx_status/);
});

test('une session appartient à la mission qui l a ouverte', () => {
  const mine: Caller = { mode: 'mission', mission: mission() };
  const other: Caller = { mode: 'mission', mission: mission({ id: 8 }) };
  assert.doesNotThrow(() => ownSession(mine, { id: 's1', mission: 7 }));
  assert.throws(() => ownSession(other, { id: 's1', mission: 7 }), /Session s1 de la mission 7 : hors de votre mission 8/);
  assert.throws(() => ownSession(declared, { id: 's1', mission: 7 }), /ne se pilote que par le jeton de sa mission/);
  assert.throws(() => ownSession(mine, { id: 's2', mission: null }), /ouverte en mode déclaré/);
  assert.doesNotThrow(() => ownSession(declared, { id: 's2', mission: null }));
});

test('le projet de la mission s applique par défaut et un autre est refusé', () => {
  const mine: Caller = { mode: 'mission', mission: mission() };
  assert.equal(projectFor(mine, undefined), 'sample-app');
  assert.equal(projectFor(mine, 'sample-app'), 'sample-app');
  assert.throws(() => projectFor(mine, 'notes-app'), /hors de la mission 7/);
  assert.equal(projectFor(declared, 'notes-app'), 'notes-app');
  assert.equal(projectFor({ mode: 'mission', mission: mission({ project: null }) }, 'notes-app'), 'notes-app');
});
