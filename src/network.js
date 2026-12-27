import os from 'node:os';

function ipToInt(ip) {
  return ip.split('.').reduce((acc, octet) => (acc << 8) >>> 0 | Number(octet), 0) >>> 0;
}

function intToIp(value) {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

export function localInterfaces() {
  const result = [];
  const interfaces = os.networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const address = entry.address;
      const netmask = entry.netmask || '255.255.255.0';
      const broadcast = intToIp((ipToInt(address) & ipToInt(netmask)) | (~ipToInt(netmask) >>> 0));
      result.push({ name, address, netmask, broadcast });
    }
  }
  return result;
}

export function localAddresses() {
  return localInterfaces().map((item) => item.address);
}
