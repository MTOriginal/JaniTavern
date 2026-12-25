import os from 'node:os';

function rank(address) {
  if (address.startsWith('192.168.')) return 0;
  if (address.startsWith('10.')) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
  return 3;
}

export function lanAddresses(interfaces = os.networkInterfaces()) {
  const found = new Set();
  for (const entries of Object.values(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (!entry || (entry.family !== 'IPv4' && entry.family !== 4)) continue;
      if (entry.internal || !entry.address) continue;
      if (entry.address.startsWith('169.254.')) continue;
      found.add(entry.address);
    }
  }
  return [...found].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function lanUrls(port, interfaces) {
  return lanAddresses(interfaces).map((address) => `http://${address}:${port}/v1`);
}
