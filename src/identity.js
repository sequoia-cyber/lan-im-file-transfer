import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function loadIdentity(dataDir, deviceName) {
  const file = path.join(dataDir, 'device.json');
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed.id && parsed.name) return parsed;
    } catch {
      // 损坏时重新生成。
    }
  }

  const identity = {
    id: crypto.randomUUID(),
    name: deviceName,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(file, JSON.stringify(identity, null, 2), { mode: 0o600 });
  return identity;
}

export function updateIdentityName(dataDir, identity, name) {
  identity.name = String(name || identity.name).slice(0, 80);
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify(identity, null, 2), { mode: 0o600 });
  return identity;
}
