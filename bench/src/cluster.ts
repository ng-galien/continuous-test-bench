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
  const changed = writeTuning(bin);
  if (!clusterRunning()) {
    execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', pgDir, '-l', logFile(), '-w', '-s'], {
      stdio: 'ignore',
      env: { ...process.env, LC_ALL: process.env.LC_ALL || 'en_US.UTF-8' },
    });
  } else if (changed) {
    execFileSync(path.join(bin, 'pg_ctl'), ['reload', '-D', pgDir, '-s'], { stdio: 'ignore' });
  }
  ensureDatabase('bench');
}

/** Fichier des réglages du serveur du banc, inclus à la fin de postgresql.conf ; le banc le réécrit à chaque démarrage. */
export const tuningFile = 'ctb-tuning.conf';

/**
 * Réglages du serveur du banc. Mémoire : 256 Mo de cache partagé tiennent les index et les relevés relus (références
 * actives, derniers rejeux) d'une base d'environ 1 Go après rétention, sans prendre la machine ; 16 Mo par tri ou hachage.
 * Connexions : pools du banc (démon 16 + 3, écran 6, API 8, terminal 6), commandes, et bases des applications d'essai.
 */
export function tuning(maxConnections: number, statements: boolean): Record<string, string> {
  return {
    shared_buffers: '256MB',
    work_mem: '16MB',
    maintenance_work_mem: '128MB',
    effective_cache_size: '2GB',
    max_connections: String(maxConnections),
    track_io_timing: 'on',
    log_temp_files: '10MB',
    log_min_duration_statement: '2000',
    ...(statements ? { shared_preload_libraries: "'pg_stat_statements'", 'pg_stat_statements.max': '2000', 'pg_stat_statements.track': 'top' } : {}),
  };
}

/** Texte du fichier de réglages. */
export function tuningText(settings: Record<string, string>): string {
  return ['# Réglages du serveur du banc, réécrits à chaque démarrage par le banc.', ...Object.entries(settings).map(([k, v]) => `${k} = ${v}`), ''].join('\n');
}

/** Bibliothèque pg_stat_statements présente à côté du serveur `bin`. */
function hasStatements(bin: string): boolean {
  try {
    const lib = execFileSync(path.join(bin, 'pg_config'), ['--pkglibdir'], { encoding: 'utf8' }).trim();
    return ['.so', '.dylib'].some((ext) => fs.existsSync(path.join(lib, `pg_stat_statements${ext}`)));
  } catch {
    return false;
  }
}

/** Écrit les réglages et leur inclusion dans postgresql.conf ; rend vrai quand le fichier a changé. */
function writeTuning(bin: string): boolean {
  const conf = path.join(pgDir, 'postgresql.conf');
  const include = `include_if_exists = '${tuningFile}'`;
  const text = fs.readFileSync(conf, 'utf8');
  if (!text.split('\n').some((l) => l.trim() === include)) fs.appendFileSync(conf, `\n${include}\n`);
  const file = path.join(pgDir, tuningFile);
  const next = tuningText(tuning(benchConfig.config.database.maxConnections, hasStatements(bin)));
  const was = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (was === next) return false;
  fs.writeFileSync(file, next);
  return true;
}

/** Arrête et redémarre le serveur du banc, pour les réglages qui le demandent (mémoire partagée, connexions, bibliothèques). */
export function restartCluster(): void {
  if (isExternalDatabase()) return;
  const bin = pgBin();
  writeTuning(bin);
  execFileSync(path.join(bin, 'pg_ctl'), ['restart', '-D', pgDir, '-l', logFile(), '-m', 'fast', '-w', '-s'], {
    stdio: 'ignore',
    env: { ...process.env, LC_ALL: process.env.LC_ALL || 'en_US.UTF-8' },
  });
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
