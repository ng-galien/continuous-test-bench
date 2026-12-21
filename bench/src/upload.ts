import fs from 'node:fs';
import path from 'node:path';

/**
 * Fichiers d'une action `upload` : chemins relatifs au dossier bench/ du projet, lus du disque au moment du pas. Un
 * chemin qui sort de ce dossier (absolu, `..`, lien symbolique vers l'extérieur) est refusé ; taille et type viennent
 * du fichier.
 */

/** Fichier déposé, tel que le pas le relève et que `ctb run` le montre. */
export type UploadedFile = { file: string; size: number; type: string };

/** Fichier prêt à être posé dans un champ de fichier (forme acceptée par Playwright). */
export type UploadPayload = { name: string; mimeType: string; buffer: Buffer };

const types: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  json: 'application/json',
  xml: 'application/xml',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  woff2: 'font/woff2',
};

/** Type d'un fichier d'après son extension ; application/octet-stream sans extension connue. */
export function typeOf(file: string): string {
  return types[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream';
}

/** Dossier des fichiers déposés d'un projet : son dossier bench/. */
export const uploadDirOf = (projectDir: string) => path.join(projectDir, 'bench');

/** Chemin réel d'un fichier à déposer ; lève une erreur qui dit le chemin refusé ou absent. */
function resolveUpload(benchDir: string, rel: string): string {
  if (!benchDir) throw new Error(`fichier ${rel} : dossier bench/ du projet inconnu pour ce pas`);
  if (path.isAbsolute(rel)) throw new Error(`fichier ${rel} : chemin absolu refusé, chemin relatif au dossier bench/ du projet attendu`);
  let root: string;
  try {
    root = fs.realpathSync(benchDir);
  } catch {
    throw new Error(`fichier ${rel} : dossier bench/ du projet absent`);
  }
  const outside = (p: string) => {
    const r = path.relative(root, p);
    return r === '' || r.startsWith('..') || path.isAbsolute(r);
  };
  if (outside(path.resolve(root, rel))) throw new Error(`fichier ${rel} : chemin hors du dossier bench/ du projet refusé`);
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(root, rel));
  } catch {
    throw new Error(`fichier bench/${rel} absent`);
  }
  if (outside(real)) throw new Error(`fichier ${rel} : lien vers l'extérieur du dossier bench/ du projet refusé`);
  if (!fs.statSync(real).isFile()) throw new Error(`fichier bench/${rel} : ce n'est pas un fichier`);
  return real;
}

/** Taille et type de chaque fichier, sans le lire. */
export function describeUploads(benchDir: string, files: string[]): UploadedFile[] {
  return files.map((file) => ({ file, size: fs.statSync(resolveUpload(benchDir, file)).size, type: typeOf(file) }));
}

/** Contenu de chaque fichier, prêt à être posé dans un champ de fichier. */
export function readUploads(benchDir: string, files: string[]): UploadPayload[] {
  return files.map((file) => ({ name: path.basename(file), mimeType: typeOf(file), buffer: fs.readFileSync(resolveUpload(benchDir, file)) }));
}

/** Fautes des fichiers à déposer d'une liste d'actions : absent, hors du dossier bench/, pas un fichier. */
export function uploadFaults(benchDir: string, actions: unknown[]): string[] {
  const faults: string[] = [];
  actions.forEach((action, i) => {
    if (!action || typeof action !== 'object' || !('upload' in action)) return;
    const upload = (action as { upload: unknown }).upload;
    const files = upload && typeof upload === 'object' && 'files' in upload && Array.isArray(upload.files) ? upload.files : [];
    for (const file of files) {
      if (typeof file !== 'string') continue;
      try {
        resolveUpload(benchDir, file);
      } catch (e) {
        faults.push(`pas ${i + 1} : ${(e as Error).message}`);
      }
    }
  });
  return faults;
}

/** Taille lisible d'un fichier déposé. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace('.', ',')} Ko`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`;
}
