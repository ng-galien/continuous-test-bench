// Icônes des fichiers et dossiers de l'écran, tirées du thème Material Icon Theme (licence MIT, voir NOTICE) :
// seules les icônes des types présents dans nos projets sont écrites, en ligne, dans bench/screen/file-icons.ts.
// npm run icons    réécrit le module ; npm run icons -- --check    échoue s'il diffère du thème installé.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'bench', 'screen', 'file-icons.ts');
const require = createRequire(import.meta.url);

/** Types de fichiers, noms de fichiers et noms de dossiers rencontrés dans les projets du banc. */
const EXTENSIONS = [
  'ts', 'mts', 'cts', 'd.ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'test.ts', 'spec.ts', 'test.js', 'spec.js', 'test.tsx', 'spec.tsx',
  'sql', 'pgsql', 'html', 'htm', 'css', 'scss', 'json', 'jsonc', 'json5', 'md', 'markdown', 'yaml', 'yml', 'toml', 'xml', 'svg',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'txt', 'log', 'csv', 'sh', 'bash', 'java', 'py', 'hurl', 'lock', 'env', 'pdf',
];
const FILE_NAMES = [
  'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json', 'jsconfig.json', 'dockerfile', 'compose.yaml',
  'compose.yml', 'docker-compose.yml', 'docker-compose.yaml', 'vite.config.ts', 'vitest.config.ts', 'playwright.config.ts',
  'eslint.config.js', '.gitignore', '.gitattributes', '.npmrc', '.nvmrc', '.env', '.editorconfig', '.prettierrc', 'readme.md',
  'license', 'license.md', 'notice', 'makefile', 'changelog.md', 'astro.config.mjs', 'pom.xml',
];
const FOLDER_NAMES = [
  'src', 'test', 'tests', '__tests__', 'spec', 'bench', 'screen', 'bin', 'scripts', 'docs', 'doc', 'db', 'database', 'migrations',
  'sql', 'public', 'assets', 'images', 'components', 'api', 'lib', 'routes', 'store', 'server', 'client', 'config', 'schemas',
  'types', 'utils', 'styles', 'pages', 'fixtures', 'views', 'layouts', 'mcp', 'tools', 'web', 'ui', 'app', 'dist', 'node_modules',
  'products', 'collectors', 'display', 'i18n', 'locales', 'hooks', 'services', 'models', 'core', 'shared', 'plugins', 'packages',
];

type Manifest = {
  iconDefinitions: Record<string, { iconPath: string }>;
  fileExtensions: Record<string, string>;
  fileNames: Record<string, string>;
  languageIds: Record<string, string>;
  folderNames: Record<string, string>;
  folderNamesExpanded: Record<string, string>;
  file: string;
  folder: string;
  folderExpanded: string;
};

const pkgDir = path.dirname(require.resolve('material-icon-theme/package.json'));
const { generateManifest } = require('material-icon-theme') as { generateManifest: () => Manifest };
const version = (JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { version: string }).version;
const m = generateManifest();

const pick = (table: Record<string, string>, keys: string[]) => Object.fromEntries(keys.filter((k) => table[k]).map((k) => [k, table[k]]));
const ext = pick(m.fileExtensions, EXTENSIONS);
const names = pick(m.fileNames, FILE_NAMES);
const folders = pick(m.folderNames, FOLDER_NAMES);
const foldersOpen = pick(m.folderNamesExpanded, FOLDER_NAMES);
// Langages sans entrée d'extension dans le thème : la table des langages de l'éditeur.
const LANGUAGES: Record<string, string> = { sql: 'sql', html: 'html', css: 'css', md: 'markdown', yaml: 'yaml', yml: 'yaml', sh: 'shellscript', java: 'java', py: 'python', txt: 'plaintext' };
for (const [e, lang] of Object.entries(LANGUAGES)) if (!ext[e] && m.languageIds[lang]) ext[e] = m.languageIds[lang];

const used = new Set([...Object.values(ext), ...Object.values(names), ...Object.values(folders), ...Object.values(foldersOpen), m.file, m.folder, m.folderExpanded]);

/** SVG du thème, en une ligne. */
function svgOf(icon: string): string {
  const def = m.iconDefinitions[icon];
  if (!def) throw new Error(`icône absente du thème : ${icon}`);
  const file = path.join(pkgDir, 'dist', def.iconPath.replace(/^\.\.?\//, ''));
  const alt = path.join(pkgDir, 'icons', `${path.basename(def.iconPath)}`);
  const text = fs.readFileSync(fs.existsSync(file) ? file : alt, 'utf8');
  // Les références internes (dégradés, masques) gardent leurs identifiants, préfixés par le nom de l'icône ; les autres sont retirés.
  const refs = new Set([...text.matchAll(/(?:url\(#|href="#)([^)"]+)/g)].map((x) => x[1]));
  return text
    .replace(/<\?xml[^>]*>/g, '')
    .replace(/\sid="([^"]*)"/g, (all, id: string) => (refs.has(id) ? ` id="fi-${icon}-${id}"` : ''))
    .replace(/(url\(#|href="#)([^)"]+)/g, (_all, lead: string, id: string) => `${lead}fi-${icon}-${id}`)
    .replace(/\s(?:xml:space|data-name)="[^"]*"/g, '')
    .replace(/<svg /, '<svg aria-hidden="true" ')
    .replace(/\s+/g, ' ')
    .replace(/> </g, '><')
    .trim();
}

const sorted = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const svgs = Object.fromEntries([...used].sort().map((icon) => [icon, svgOf(icon)]));
const body = `// Généré par scripts/file-icons.ts depuis material-icon-theme ${version} (licence MIT, voir NOTICE). Ne pas modifier à la main.
/* Icônes des fichiers et dossiers : table du thème réduite aux types de nos projets, SVG en ligne. */

const SVG: Record<string, string> = ${JSON.stringify(svgs, null, 1)};
const EXTENSIONS: Record<string, string> = ${JSON.stringify(sorted(ext), null, 1)};
const FILE_NAMES: Record<string, string> = ${JSON.stringify(sorted(names), null, 1)};
const FOLDERS: Record<string, string> = ${JSON.stringify(sorted(folders), null, 1)};
const FOLDERS_OPEN: Record<string, string> = ${JSON.stringify(sorted(foldersOpen), null, 1)};
const FILE = ${JSON.stringify(m.file)};
const FOLDER = ${JSON.stringify(m.folder)};
const FOLDER_OPEN = ${JSON.stringify(m.folderExpanded)};

/** Nom d'icône d'un fichier : son nom d'abord, puis l'extension la plus longue (test.ts avant ts), sinon l'icône commune. */
export function fileIconName(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  if (FILE_NAMES[name]) return FILE_NAMES[name];
  const parts = name.split('.');
  for (let i = 1; i < parts.length; i++) {
    const icon = EXTENSIONS[parts.slice(i).join('.')];
    if (icon) return icon;
  }
  return FILE;
}

/** Nom d'icône d'un dossier, fermé ou ouvert. */
export function folderIconName(path: string, open: boolean): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return open ? (FOLDERS_OPEN[name] ?? FOLDER_OPEN) : (FOLDERS[name] ?? FOLDER);
}

const wrap = (icon: string, cls: string) => \`<span class="fi \${cls}" data-icon="\${icon}">\${SVG[icon] ?? SVG[FILE]}</span>\`;
/** Icône d'un fichier par son chemin. */
export const themedFileIcon = (path: string, cls = '') => wrap(fileIconName(path), cls);
/** Icône d'un dossier par son chemin, fermé ou ouvert. */
export const themedFolderIcon = (path: string, open: boolean, cls = '') => wrap(folderIconName(path, open), cls);
`;

if (process.argv.includes('--check')) {
  const now = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
  if (now !== body) {
    console.error('bench/screen/file-icons.ts diffère du thème installé : lancer npm run icons.');
    process.exit(1);
  }
  console.log(`file-icons.ts à jour (${used.size} icônes).`);
} else {
  fs.writeFileSync(target, body);
  console.log(`bench/screen/file-icons.ts écrit : ${used.size} icônes, material-icon-theme ${version}.`);
}
