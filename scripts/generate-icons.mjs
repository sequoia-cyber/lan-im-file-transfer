import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'));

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
    image = image.resize(target.size, target.size, {
      fit: 'contain',
      background: { r: 22, g: 119, b: 255, alpha: 1 },
    });
  }
  await image.png().toFile(output);
  console.log(`generated ${target.file}`);
}
