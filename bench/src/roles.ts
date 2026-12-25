import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { roleNames, type Mission, type Role } from './missions.ts';

/** Rôles d'une mission : outils de chacun, consigne lue de bench/agent/roles/<rôle>.md. */

export const rolesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent', 'roles');

/** Outils propres aux missions, donnés à chaque rôle. */
export const missionToolNames = ['mission_brief', 'mission_end'] as const;

const reads = ['journeys', 'deviation_read', 'run_read', 'step_screen', 'run_trace', 'project_status', 'coverage_read', 'coverage_lines', 'journey_search', 'journey_texts', 'display_rules', 'query', 'feedback', 'report', 'criteria', 'judgments', 'judge', 'judgment_follow_up'];
const sessionTools = ['session_open', 'session_act', 'session_undo', 'session_observe', 'session_targets', 'session_propose', 'session_close', 'hurl_check', 'hurl_apply', 'accept_runs'];

export const roles: Record<Role, { label: string; tools: readonly string[] }> = {
  proposer: {
    label: 'proposant',
    tools: [...reads, ...sessionTools, 'rehearse', 'replay', 'propose_replacement', 'change_response', 'proposal_read', 'proposal_withdraw'],
  },
  validator: {
    label: 'validateur',
    tools: [...reads, 'proposal_wait', 'proposal_read', 'rehearse'],
  },
  responder: {
    label: 'répondant à un changement',
    tools: [...reads, ...sessionTools, 'change_response', 'replay', 'rehearse', 'propose_replacement', 'proposal_read', 'proposal_withdraw'],
  },
  maintainer: {
    label: 'mainteneur du banc',
    tools: [...reads, 'tx_status', 'tx_rollback', 'tx_promote', 'tx_sync', 'feedback_follow_up', 'product_baseline', 'change_response', 'proposal_read', 'perf'],
  },
  coder: {
    label: 'développeur',
    tools: [
      ...reads,
      ...sessionTools,
      'tx_open',
      'tx_status',
      'tx_finish',
      'tx_scope',
      'tx_sync',
      'tx_commit',
      'tx_rollback',
      'replay',
      'rehearse',
      'propose_replacement',
      'proposal_read',
      'proposal_withdraw',
      'change_response',
    ],
  },
  reviewer: {
    label: 'relecteur',
    tools: [...reads, 'tx_status', 'tx_review', 'change_response', 'proposal_read'],
  },
};

export const isRole = (name: string): name is Role => (roleNames as readonly string[]).includes(name);

/** Vrai quand le rôle appelle cet outil. */
export function allowed(role: Role, tool: string): boolean {
  return roles[role].tools.includes(tool) || (missionToolNames as readonly string[]).includes(tool);
}

/** Consigne d'un rôle, celle des fichiers distribuables. */
export function roleText(role: Role): string {
  return fs.readFileSync(path.join(rolesDir, `${role}.md`), 'utf8');
}

/** Lignes de la mission pour l'agent : rôle, projet, produit, unité, objectif, limites, nom. */
export function missionText(m: Pick<Mission, 'id' | 'role' | 'project' | 'product' | 'unit' | 'objective' | 'limits' | 'agent' | 'expiresAt'>): string {
  return [
    `Mission ${m.id}, rôle ${roles[m.role].label}, agent ${m.agent}.`,
    `Projet : ${m.project ?? 'tous'} · produit : ${m.product ?? 'aucun'} · unité : ${m.unit ?? 'aucune'}.`,
    `Objectif : ${m.objective}`,
    ...(m.limits.length ? ['Limites :', ...m.limits.map((l) => `- ${l}`)] : []),
    ...(m.expiresAt ? [`Échéance : ${new Date(m.expiresAt).toISOString()}.`] : []),
  ].join('\n');
}

/** Première action d'une mission, selon son rôle et ses sessions ouvertes. */
export function firstAction(m: Pick<Mission, 'role' | 'product' | 'project'>, openSessions: { session: string }[] = []): string {
  if (openSessions.length && (m.role === 'proposer' || m.role === 'responder')) {
    return `session_observe {"session": "${openSessions[0].session}"} : reprenez la session ouverte de votre mission.`;
  }
  switch (m.role) {
    case 'proposer':
      return `journeys${m.product ? ` {"product": "${m.product}"}` : ''} : voyez les parcours et les unités, puis session_open.`;
    case 'validator':
      return 'proposal_wait : attendez la première proposition en attente.';
    case 'responder':
      return 'change_response : lisez la réponse du banc au dernier changement, puis attendez le suivant avec after.';
    case 'maintainer':
      return `query {"sql": "select id, agent, nature, text, about from feedback where status = 'ouvert' order by id"} : lisez les retours ouverts.`;
    case 'coder':
      return `tx_status${m.project ? ` {"project": "${m.project}"}` : ''} : vérifiez l'état de la file, puis ouvrez votre transaction par tx_open.`;
    case 'reviewer':
      return `tx_status${m.project ? ` {"project": "${m.project}"}` : ''} : inspectez la transaction en attente de relecture et son état candidat.`;
  }
}

/** Instruction du serveur MCP pour une mission : sa consigne de rôle et sa mission. */
export function missionInstructions(m: Mission): string {
  return `${roleText(m.role)}\n${missionText(m)}\nPremière action : mission_brief.`;
}
