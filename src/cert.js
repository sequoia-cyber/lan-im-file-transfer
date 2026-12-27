import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { localAddresses } from './network.js';

export function ensureCertificate(config) {
  if (fs.existsSync(config.certFile) && fs.existsSync(config.keyFile)) {
    return { cert: fs.readFileSync(config.certFile), key: fs.readFileSync(config.keyFile) };
  }

  fs.mkdirSync(config.dataDir, { recursive: true });
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...localAddresses().map((ip) => `IP:${ip}`)].join(',');
  const cnfFile = path.join(config.dataDir, 'openssl.cnf');
  fs.writeFileSync(cnfFile, `
[req]
default_bits = 2048
prompt = no
distinguished_name = dn
x509_extensions = v3

[dn]
CN = lan-chat-local

[v3]
subjectAltName = ${san}
basicConstraints = critical,CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth, clientAuth
`);

  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', config.keyFile,
      '-out', config.certFile,
      '-days', '3650',
      '-config', cnfFile,
    ], { stdio: 'pipe' });
  } catch (error) {
    throw new Error(`无法生成自签名证书，请确认已安装 OpenSSL：${error.message}`);
  }

  return { cert: fs.readFileSync(config.certFile), key: fs.readFileSync(config.keyFile) };
}
