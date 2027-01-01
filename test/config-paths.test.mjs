import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceConfig = path.join(sourceRoot, 'src', 'config.js');

function removeWithFallback(target) {
  fs.rmSync(target, { recursive: true, force: true });
  const encodedSibling = target.replaceAll(' ', '%20');
  if (encodedSibling !== target) {
    fs.rmSync(encodedSibling, { recursive: true, force: true });
  }
}

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-chat-space-path-'));
  const spaceRoot = path.join(tempRoot, 'Document Files');
  const copiedSrcDir = path.join(spaceRoot, 'src');
  fs.mkdirSync(copiedSrcDir, { recursive: true });

  try {
    fs.copyFileSync(sourceConfig, path.join(copiedSrcDir, 'config.js'));
    const configUrl = pathToFileURL(path.join(copiedSrcDir, 'config.js')).href;
    const { loadConfig } = await import(configUrl);
    const config = loadConfig({});

    assert.equal(
      config.root,
      spaceRoot,
      'config.root 必须解码 file:// URL 中的空格，不能保留字面量 %20',
    );
    assert.equal(config.dataDir, path.join(spaceRoot, 'data'));
    assert.equal(config.downloadDir, path.join(spaceRoot, 'data', 'downloads'));
    assert.equal(
      fs.statSync(config.dataDir).isDirectory(),
      true,
      '应在含空格的真实目录中创建 data 目录',
    );
    assert.equal(
      fs.statSync(config.downloadDir).isDirectory(),
      true,
      '应在含空格的真实目录中创建 downloads 目录',
    );

    const entries = fs.readdirSync(tempRoot);
    assert.equal(
      entries.includes('Document%20Files'),
      false,
      '不应创建字面量 Document%20Files 目录',
    );

    const customDataDir = path.join(spaceRoot, 'Custom Data');
    const customConfig = loadConfig({ LAN_CHAT_DATA_DIR: customDataDir });
    assert.equal(customConfig.dataDir, customDataDir);
    assert.equal(fs.statSync(customDataDir).isDirectory(), true);

    console.log('space-containing config path regression passed');
  } finally {
    removeWithFallback(tempRoot);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
