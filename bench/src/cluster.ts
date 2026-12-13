import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { benchConfig, dataDir, isExternalDatabase, pgDir, ports, runDir } from './config.ts';

function candidateDirs(): string[] {
  const dirs: string[] = [];
  if (benchConfig.config.database.bin) dirs.push(benchConfig.config.database.bin);
  dirs.push(...(process.env.PATH || '').split(path.delimiter));
  for (const base of ['/opt/homebrew/opt', '/usr/local/opt']) {
    if (fs.existsSync(base)) {
      for (const name of fs.readdirSync(base).filter((n) => n.startsWith('postgresql')).sort().reverse()) {
        dirs.push(path.join(base, name, 'bin'));
      }
    }
  }
  if (fs.existsSync('/usr/lib/postgresql')) {
    for (const v of fs.readdirSync('/usr/lib/postgresql').sort().reverse()) dirs.push(`/usr/lib/postgresql/${v}/bin`);
  }
  return dirs;
}

export function pgBin(): string {
  for (const dir of candidateDirs()) {
    if (['initdb', 'pg_ctl', 'postgres'].every((b) => fs.existsSync(path.join(dir, b)))) return dir;
  }
  throw new Error('Aucun serveur PostgreSQL trouvé (initdb, pg_ctl et postgres). Indiquez son répertoire par CTB_PG_BIN ou la clé database.bin de la configuration du banc.');
}

const logFile = () => path.join(runDir, 'postgres.log');

export function clusterRunning(): boolean {
  if (isExternalDatabase()) return true;
  if (!fs.existsSync(path.join(pgDir, 'PG_VERSION'))) return false;
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['status', '-D', pgDir], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function startCluster(): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  if (isExternalDatabase()) return;
  const bin = pgBin();
  if (!fs.existsSync(path.join(pgDir, 'PG_VERSION'))) {
    execFileSync(path.join(bin, 'initdb'), ['-D', pgDir, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], {
      stdio: 'ignore',
    });
    fs.appendFileSync(
      path.join(pgDir, 'postgresql.conf'),
      `\nlisten_addresses = ''\nunix_socket_directories = '${pgDir}'\nport = ${ports.pg}\nmax_connections = ${benchConfig.config.database.maxConnections}\nshared_buffers = 32MB\n`,
    );
  }
  if (!clusterRunning()) {
    execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', pgDir, '-l', logFile(), '-w', '-s'], {
      stdio: 'ignore',
      env: { ...process.env, LC_ALL: process.env.LC_ALL || 'en_US.UTF-8' },
    });
  }
  ensureDatabase('bench');
}

/** Crée une base de la grappe du banc si elle n'existe pas : celle du banc, ou celle d'un projet. */
export function ensureDatabase(db: string): void {
  if (isExternalDatabase()) return;
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error(`Nom de base invalide : ${db}.`);
  const bin = pgBin();
  const exists = execFileSync(
    path.join(bin, 'psql'),
    ['-h', pgDir, '-p', String(ports.pg), '-U', 'bench', '-d', 'postgres', '-tAc', `select 1 from pg_database where datname = '${db}'`],
    { encoding: 'utf8' },
  ).trim();
  if (!exists) execFileSync(path.join(bin, 'createdb'), ['-h', pgDir, '-p', String(ports.pg), '-U', 'bench', db], { stdio: 'ignore' });
}

export function stopCluster(): void {
  if (isExternalDatabase()) return;
  if (clusterRunning()) {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', pgDir, '-m', 'fast', '-w', '-s'], { stdio: 'ignore' });
  }
}
