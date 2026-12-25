import zlib from 'node:zlib';
import type { Outline, Picture } from './pixels.ts';

/** Images de la planche : recadrage, repères et écriture en PNG. */

const outlineColor = [0, 200, 255] as const;
const markColor = [255, 0, 200] as const;

function paint(data: Uint8Array, at: number, color: readonly [number, number, number]): void {
  data.set([...color, 255], at * 4);
}

const clamp = (value: number, high: number): number => Math.max(0, Math.min(high, value));

/** Partie de l'image autour du contour, élargie de `margin` fois sa taille. */
export function crop(picture: Picture, outline: Outline, margin: number): Picture {
  const [xs, ys] = [outline.map(([x]) => x), outline.map(([, y]) => y)];
  const pad = margin * Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const left = Math.floor(clamp(Math.min(...xs) - pad, picture.width - 1));
  const top = Math.floor(clamp(Math.min(...ys) - pad, picture.height - 1));
  const width = Math.max(1, Math.ceil(clamp(Math.max(...xs) + pad, picture.width)) - left);
  const height = Math.max(1, Math.ceil(clamp(Math.max(...ys) + pad, picture.height)) - top);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const from = ((top + y) * picture.width + left) * 4;
    data.set(picture.data.subarray(from, from + width * 4), y * width * 4);
  }
  return { width, height, data };
}

/** Copie avec le contour tracé. */
export function outlined(picture: Picture, outline: Outline): Picture {
  const data = Uint8Array.from(picture.data);
  outline.forEach(([x1, y1], i) => {
    const [x2, y2] = outline[(i + 1) % outline.length] ?? [x1, y1];
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1))));
    for (let step = 0; step <= Math.min(steps, 8192); step++) {
      const [x, y] = [Math.floor(x1 + ((x2 - x1) * step) / steps), Math.floor(y1 + ((y2 - y1) * step) / steps)];
      if (x >= 0 && y >= 0 && x < picture.width && y < picture.height) paint(data, y * picture.width + x, outlineColor);
    }
  });
  return { ...picture, data };
}

/** Copie avec ces pixels marqués. */
export function markPixels(picture: Picture, pixels: readonly number[]): Picture {
  const data = Uint8Array.from(picture.data);
  for (const at of pixels) paint(data, at, markColor);
  return { ...picture, data };
}

/** Images de même taille mises côte à côte, quatre par rangée. */
export function joinPictures(pictures: readonly Picture[]): Picture {
  const width = Math.max(...pictures.map((picture) => picture.width));
  const height = Math.max(...pictures.map((picture) => picture.height));
  const columns = Math.min(4, pictures.length);
  const joined = { width: width * columns, height: height * Math.ceil(pictures.length / columns) };
  const data = new Uint8Array(joined.width * joined.height * 4).fill(255);
  pictures.forEach((picture, i) => {
    const [left, top] = [(i % columns) * width, Math.floor(i / columns) * height];
    for (let y = 0; y < picture.height; y++) data.set(picture.data.subarray(y * picture.width * 4, (y + 1) * picture.width * 4), ((top + y) * joined.width + left) * 4);
  });
  return { ...joined, data };
}

/** Copie réduite à cette largeur au plus, par moyenne de carrés entiers. */
export function shrink(picture: Picture, widest: number): Picture {
  const n = Math.ceil(picture.width / widest);
  if (n < 2) return picture;
  const [width, height] = [Math.floor(picture.width / n), Math.floor(picture.height / n)];
  const data = new Uint8Array(width * height * 4).fill(255);
  for (let at = 0; at < width * height; at++) {
    for (let offset = 0; offset < 3; offset++) {
      let sum = 0;
      for (let i = 0; i < n * n; i++) {
        const [x, y] = [(at % width) * n + (i % n), Math.floor(at / width) * n + Math.floor(i / n)];
        sum += picture.data[(y * picture.width + x) * 4 + offset] ?? 0;
      }
      data[at * 4 + offset] = sum / (n * n);
    }
  }
  return { width, height, data };
}

function chunk(name: string, body: Uint8Array): Buffer {
  const named = Buffer.concat([Buffer.from(name, 'latin1'), body]);
  const out = Buffer.alloc(named.length + 8);
  out.writeUInt32BE(body.length, 0);
  named.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(named), named.length + 4);
  return out;
}

/** Fichier PNG d'une image opaque. */
export function pngOf(picture: Picture): Buffer {
  const { width, height, data } = picture;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [from, to] = [(y * width + x) * 4, y * (width * 3 + 1) + 1 + x * 3];
      rows.set(data.subarray(from, from + 3), to);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
