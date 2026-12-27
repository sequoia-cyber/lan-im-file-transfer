import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'));
const background = { r: 22, g: 119, b: 255, alpha: 1 };

const targets = [
  { file: 'build/icon.png', size: 512 },
  { file: 'public/icon-192.png', size: 192 },
  { file: 'public/icon-512.png', size: 512 },
  { file: 'public/icon-maskable-512.png', size: 512, maskable: true },
  { file: 'public/apple-touch-icon.png', size: 180 },
  { file: 'public/favicon.png', size: 64 },
];

for (const target of targets) {
  const output = path.join(root, target.file);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  let image = sharp(svg);
  if (target.maskable) {
    image = image.resize(target.size, target.size, { fit: 'cover' });
  } else {
    image = image.resize(target.size, target.size, { fit: 'contain', background });
  }
  await image.png().toFile(output);
  console.log(`generated ${target.file}`);
}

// Windows ICO can embed a PNG payload for modern Windows and electron-builder.
const icoPng = await sharp(svg)
  .resize(256, 256, { fit: 'contain', background })
  .png()
  .toBuffer();
const icoHeader = Buffer.alloc(6);
icoHeader.writeUInt16LE(0, 0);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(1, 4);
const icoEntry = Buffer.alloc(16);
icoEntry[0] = 0; // 256px is represented as 0
icoEntry[1] = 0;
icoEntry[2] = 0;
icoEntry[3] = 0;
icoEntry.writeUInt16LE(1, 4);
icoEntry.writeUInt16LE(32, 6);
icoEntry.writeUInt32LE(icoPng.length, 8);
icoEntry.writeUInt32LE(22, 12);
fs.writeFileSync(path.join(root, 'build', 'icon.ico'), Buffer.concat([icoHeader, icoEntry, icoPng]));
console.log('generated build/icon.ico');
