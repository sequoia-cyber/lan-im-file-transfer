import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function loadConfig(env = process.env) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dataDir = path.resolve(env.LAN_CHAT_DATA_DIR || path.join(root, 'data'));
  const downloadDir = path.resolve(env.LAN_CHAT_DOWNLOAD_DIR || path.join(dataDir, 'downloads'));

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  return {
    root,
    host: env.LAN_CHAT_HOST || '0.0.0.0',
    // 本地浏览器使用的 HTTP 端口；UDP 发现也复用该端口（UDP/TCP 互不冲突）。
    port: Number(env.LAN_CHAT_PORT || 53317),
    // 设备间 HTTPS 端口。
    tlsPort: Number(env.LAN_CHAT_TLS_PORT || 53318),
    udpPort: Number(env.LAN_CHAT_UDP_PORT || env.LAN_CHAT_PORT || 53317),
    multicast: env.LAN_CHAT_MULTICAST || '224.0.0.167',
    deviceName: env.LAN_CHAT_DEVICE_NAME || os.hostname(),
    dataDir,
    downloadDir,
    partialDir: path.join(dataDir, 'partial'),
    outgoingDir: path.join(dataDir, 'outgoing'),
    certFile: env.LAN_CHAT_CERT_FILE || path.join(dataDir, 'cert.pem'),
    keyFile: env.LAN_CHAT_KEY_FILE || path.join(dataDir, 'key.pem'),
    autoSave: env.LAN_CHAT_AUTO_SAVE === 'true',
    chunkSize: Number(env.LAN_CHAT_CHUNK_SIZE || 4 * 1024 * 1024),
    discoveryEnabled: env.LAN_CHAT_DISABLE_DISCOVERY !== 'true',
    requestTimeoutMs: Number(env.LAN_CHAT_TIMEOUT_MS || 15000),
  };
}
