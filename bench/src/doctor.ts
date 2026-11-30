import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { benchConfig, configFault, runDir, stateDir } from './config.ts';
import { pgBin } from './cluster.ts';
import { servedHost } from './settings/bench-config.ts';

/** Un prérequis du banc : présent ou absent, obligatoire ou non, avec ce qui a été trouvé. */
export type Check = { name: string; ok: boolean; required: boolean; detail: string };

function onPath(binary: string): string | null {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const file = path.join(dir, binary);
    if (dir && fs.existsSync(file)) return file;
  }
  return null;
}

function playwrightCache(): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || os.homedir(), 'ms-playwright');
  return path.join(os.homedir(), '.cache', 'ms-playwright');
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, servedHost, () => server.close(() => resolve(true)));
  });
}

/** Révision de Chromium et de son shell sans fenêtre qu'attend la bibliothèque du navigateur du banc, lue dans browsers.json de playwright-core. */
function expectedChromium(): { version: string; revision: string; dirs: string[] } | null {
  try {
    const fromPlaywright = createRequire(createRequire(import.meta.url).resolve('playwright/package.json'));
    const core = path.dirname(fromPlaywright.resolve('playwright-core/package.json'));
    const version = JSON.parse(fs.readFileSync(path.join(core, 'package.json'), 'utf8')).version as string;
    const browsers = JSON.parse(fs.readFileSync(path.join(core, 'browsers.json'), 'utf8')).browsers as { name: string; revision: string }[];
    const revisionOf = (name: string) => browsers.find((b) => b.name === name)?.revision;
    const headed = revisionOf('chromium');
    const shell = revisionOf('chromium-headless-shell');
    if (!headed || !shell) return null;
    return { version, revision: headed, dirs: [`chromium-${headed}`, `chromium_headless_shell-${shell}`] };
  } catch {
    return null;
  }
}

function pidAlive(name: string): boolean {
  try {
    process.kill(Number(fs.readFileSync(path.join(runDir, `${name}.pid`), 'utf8')), 0);
    return true;
  } catch {
    return false;
  }
}

/** Prérequis du banc, dans l'ordre d'affichage. */
export async function doctor(): Promise<Check[]> {
  const checks: Check[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({ name: 'Node.js 24 ou plus', ok: major >= 24, required: true, detail: process.versions.node });
  checks.push({
    name: 'configuration du banc',
    ok: !configFault,
    required: true,
    detail: configFault ? configFault.message : benchConfig.file ? `fichier ${benchConfig.file}` : 'valeurs par défaut et variables',
  });
  try {
    const dir = pgBin();
    for (const b of ['initdb', 'pg_ctl', 'postgres', 'psql', 'createdb']) {
      const file = path.join(dir, b);
      checks.push({ name: `PostgreSQL ${b}`, ok: fs.existsSync(file), required: true, detail: fs.existsSync(file) ? file : `absent de ${dir}` });
    }
  } catch (error) {
    checks.push({ name: 'PostgreSQL', ok: false, required: true, detail: (error as Error).message });
  }
  const cache = playwrightCache();
  const present = fs.existsSync(cache) ? fs.readdirSync(cache).filter((n) => n.startsWith('chromium')) : [];
  const expected = expectedChromium();
  const missing = expected ? expected.dirs.filter((d) => !present.includes(d)) : [];
  checks.push({
    name: 'navigateur Chromium de Playwright',
    ok: expected !== null && missing.length === 0,
    required: true,
    detail: !expected
      ? 'révision attendue illisible : playwright-core absent'
      : missing.length
        ? `révision ${expected.revision} attendue par playwright ${expected.version} : ${missing.join(', ')} absent${missing.length > 1 ? 's' : ''} de ${cache}${present.length ? ` (présents : ${present.join(', ')})` : ''} : npx playwright install chromium`
        : `${cache} : ${expected.dirs.join(', ')}`,
  });
  const hurl = onPath('hurl');
  checks.push({ name: 'hurl (ctb hurl --run, CI des parcours HTTP)', ok: Boolean(hurl), required: false, detail: hurl ?? 'absent du PATH' });
  let writable = false;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.accessSync(stateDir, fs.constants.W_OK);
    writable = true;
  } catch {}
  checks.push({ name: "dossier d'état inscriptible", ok: writable, required: true, detail: stateDir });
  const owners: Record<string, string> = { mcp: 'bench', otlp: 'bench', screen: 'screen', api: 'api' };
  for (const [key, owner] of Object.entries(owners)) {
    const port = benchConfig.config.ports[key as 'mcp' | 'otlp' | 'screen' | 'api'];
    const free = await portFree(port);
    const ours = !free && pidAlive(owner);
    checks.push({
      name: `port ${key} ${port}`,
      ok: free || ours,
      required: true,
      detail: free ? 'libre' : ours ? 'tenu par ce banc' : `occupé par un autre processus sur ${servedHost}`,
    });
  }
  return checks;
}
