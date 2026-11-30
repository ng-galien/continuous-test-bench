import fs from 'node:fs';
import path from 'node:path';
import { roleText, missionText } from './roles.ts';
import type { Mission } from './missions.ts';

/** Kit de lancement d'une mission : ce qu'une solution donne à l'agent qu'elle démarre. */

export const mcpServerName = 'continuous-test-bench';

export type LaunchKit = {
  mission: number;
  mcpConfig: { mcpServers: Record<string, { type: 'http'; url: string; headers: { Authorization: string } }> };
  env: { CTB_MISSION: string; CTB_MISSION_TOKEN: string; CTB_MCP_URL: string };
  workdir: string | null;
  startText: string;
};

export function launchKit(m: Mission, token: string, options: { mcpUrl: string; workdir: string | null }): LaunchKit {
  return {
    mission: m.id,
    mcpConfig: { mcpServers: { [mcpServerName]: { type: 'http', url: options.mcpUrl, headers: { Authorization: `Bearer ${token}` } } } },
    env: { CTB_MISSION: String(m.id), CTB_MISSION_TOKEN: token, CTB_MCP_URL: options.mcpUrl },
    workdir: options.workdir,
    startText: `${roleText(m.role)}\n${missionText(m)}\n${options.workdir ? `Dossier de travail : ${options.workdir}\n` : ''}Première action : mission_brief.\n`,
  };
}

/** Fichiers du kit écrits dans `dir` : .mcp.json, mission.env, start.md ; lisibles par leur seul propriétaire. */
export function writeKit(dir: string, kit: LaunchKit): string[] {
  fs.mkdirSync(dir, { recursive: true });
  const files: [string, string][] = [
    ['.mcp.json', JSON.stringify(kit.mcpConfig, null, 2) + '\n'],
    ['mission.env', Object.entries({ ...kit.env, ...(kit.workdir ? { CTB_MISSION_WORKDIR: kit.workdir } : {}) }).map(([k, v]) => `${k}=${v}`).join('\n') + '\n'],
    ['start.md', kit.startText],
  ];
  return files.map(([name, content]) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return file;
  });
}
