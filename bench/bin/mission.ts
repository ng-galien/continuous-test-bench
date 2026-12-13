#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { listen, ports } from '../src/config.ts';
import { connect, one } from '../src/db.ts';
import { BenchError } from '../src/common.ts';
import { launchKit, writeKit } from '../src/launch-kit.ts';
import * as missions from '../src/missions.ts';
import { roles } from '../src/roles.ts';
import { urlHost } from '../src/settings/bench-config.ts';

/** Missions d'agents : create, list, show, stop, kit. */

const usage = `Usage :
  node bench/bin/mission.ts create --role <proposer|validator|responder|maintainer|coder|reviewer> --objective "<objectif>" --agent <nom>
                                   [--project <projet>] [--product <produit>] [--unit <unité>] [--limit "<limite>"]… [--expires-in 2h] [--by <nom>] [--out <dossier>] [--json]
  node bench/bin/mission.ts list [--state <état>] [--project <projet>] [--json]
  node bench/bin/mission.ts show <id> [--json]
  node bench/bin/mission.ts stop <id> --by <nom> [--reason "<raison>"] [--json]
  node bench/bin/mission.ts kit <id> [--out <dossier>] [--json]    renouvelle le jeton ; l'ancien est révoqué`;

const mcpUrl = () => `http://${urlHost(listen)}:${ports.mcp}/mcp`;
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function kitOf(pool: ReturnType<typeof connect>, m: missions.Mission, token: string, out: string | undefined) {
  const dir = m.projectId !== null ? (await one<{ dir: string | null }>(pool, 'select dir from project where id = $1', [m.projectId]))?.dir ?? null : null;
  const kit = launchKit(m, token, { mcpUrl: mcpUrl(), workdir: dir });
  const files = out ? writeKit(path.resolve(out), kit) : [];
  return { kit, files };
}

function missionLine(m: missions.Mission & { durationMs?: number }) {
  const where = [m.project, m.product, m.unit].filter(Boolean).join(' / ') || 'tous projets';
  return `${String(m.id).padStart(4)}  ${missions.stateLabel[m.state].padEnd(9)} ${roles[m.role].label.padEnd(26)} ${m.agent.padEnd(20)} ${where} · ${missions.durationText(m.durationMs ?? missions.durationMs(m))} · ${m.objective}`;
}

function showKit(kit: ReturnType<typeof launchKit>, files: string[]) {
  console.log('\nKit de lancement (le jeton ne se montre qu\'ici) :');
  if (files.length) for (const f of files) console.log(`  ${f}`);
  else {
    console.log('Configuration MCP :');
    console.log(JSON.stringify(kit.mcpConfig, null, 2));
    console.log('Variables :');
    for (const [k, v] of Object.entries(kit.env)) console.log(`  ${k}=${v}`);
    console.log(`Dossier de travail : ${kit.workdir ?? 'aucun'}`);
    console.log('Texte de démarrage :');
    console.log(kit.startText);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') return console.log(usage);
  const pool = connect('bench', 1);
  try {
    if (command === 'create') {
      const { values } = parseArgs({
        args: rest,
        options: {
          role: { type: 'string' }, objective: { type: 'string' }, agent: { type: 'string' }, project: { type: 'string' }, product: { type: 'string' },
          unit: { type: 'string' }, limit: { type: 'string', multiple: true }, 'expires-in': { type: 'string' }, by: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' },
        },
      });
      if (!values.role || !values.objective || !values.agent) throw new BenchError(`create : --role, --objective et --agent sont obligatoires.\n${usage}`);
      const { mission, token } = await missions.createMission(pool, {
        role: values.role, objective: values.objective, agent: values.agent, project: values.project, product: values.product, unit: values.unit,
        limits: values.limit, by: values.by, ...(values['expires-in'] ? { expiresInMs: missions.parseDuration(values['expires-in']) } : {}),
      });
      const { kit, files } = await kitOf(pool, mission, token, values.out);
      if (values.json) return print({ mission, kit, files });
      console.log(`Mission ${mission.id} créée.`);
      console.log(missionLine(mission));
      return showKit(kit, files);
    }
    if (command === 'list') {
      const { values } = parseArgs({ args: rest, options: { state: { type: 'string' }, project: { type: 'string' }, json: { type: 'boolean' } } });
      const rows = await missions.listMissions(pool, { state: values.state, project: values.project });
      if (values.json) return print({ missions: rows });
      if (!rows.length) return console.log('Aucune mission.');
      for (const m of rows) console.log(missionLine(m));
      return;
    }
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { by: { type: 'string' }, reason: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' } },
    });
    const id = Number(positionals[0]);
    if (!Number.isInteger(id)) throw new BenchError(`${command} : numéro de mission attendu.\n${usage}`);
    if (command === 'show' || command === 'stop') {
      const read = command === 'show' ? await missions.readMission(pool, id) : await missions.stopMission(pool, id, values.by ?? '', values.reason);
      if (values.json) return print(read);
      const m = read.mission;
      if (command === 'stop') console.log(`Mission ${id} arrêtée : jeton révoqué ; le banc ferme ses sessions ouvertes.`);
      console.log(missionLine(m));
      console.log(`Objectif : ${m.objective}`);
      if (m.limits.length) console.log(`Limites : ${m.limits.join(' ; ')}`);
      console.log(`Créée ${new Date(m.createdAt).toISOString()}${m.startedAt ? ` · premier appel ${new Date(m.startedAt).toISOString()}` : ''}${m.lastSeenAt ? ` · dernier appel ${new Date(m.lastSeenAt).toISOString()}` : ''}${m.endedAt ? ` · finie ${new Date(m.endedAt).toISOString()}` : ''}${m.expiresAt ? ` · échéance ${new Date(m.expiresAt).toISOString()}` : ''}`);
      console.log(`Durée : ${read.duration}`);
      console.log(`Résultat : ${read.result ? `${read.result.outcome} · ${read.result.text}` : 'aucun'}${m.stoppedBy ? ` · arrêtée par ${m.stoppedBy}` : ''}`);
      console.log(`Produit : ${read.counts?.sessions ?? 0} session(s), ${read.counts?.proposals ?? 0} proposition(s), ${read.counts?.runs ?? 0} rejeu(x), ${read.counts?.feedback ?? 0} retour(s)`);
      console.log('Journal :');
      for (const e of read.journal) {
        const what = [e.journey, e.run ? `exécution ${e.run}` : null, e.proposal ? `proposition ${e.proposal}` : null].filter(Boolean).join(' · ');
        console.log(`  ${new Date(e.at).toISOString()}  ${e.kind}${what ? ` · ${what}` : ''}${e.actor ? ` · ${e.actor}` : ''}`);
      }
      return;
    }
    if (command === 'kit') {
      const { mission, token } = await missions.renewToken(pool, id);
      const { kit, files } = await kitOf(pool, mission, token, values.out);
      if (values.json) return print({ mission, kit, files });
      console.log(`Mission ${id} : nouveau jeton, l'ancien est révoqué.`);
      return showKit(kit, files);
    }
    throw new BenchError(`Commande inconnue : ${command}.\n${usage}`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof BenchError ? error.message : `Erreur : ${(error as Error).message}`);
  process.exit(1);
});
