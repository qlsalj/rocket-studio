export type PresetKind = 'cn' | 'lan';

export const CN_ACL4SSR_URL =
  'https://raw.githubusercontent.com/ACL4SSR/ACL4SSR/master/Clash/ChinaDomain.list';

export interface LanCidrEntry {
  type: 'IP-CIDR' | 'IP-CIDR6';
  cidr: string;
}

/** Exact 6 LAN lines per docs/DESIGN.md Sections 5.6 & 7.4 */
export const LAN_CIDRS: readonly LanCidrEntry[] = [
  { type: 'IP-CIDR', cidr: '10.0.0.0/8' },
  { type: 'IP-CIDR', cidr: '172.16.0.0/12' },
  { type: 'IP-CIDR', cidr: '192.168.0.0/16' },
  { type: 'IP-CIDR', cidr: '127.0.0.0/8' },
  { type: 'IP-CIDR', cidr: '169.254.0.0/16' },
  { type: 'IP-CIDR6', cidr: 'fe80::/10' },
] as const;

function expandLanLines(exitName: string): string[] {
  return LAN_CIDRS.map(({ type, cidr }) => `${type},${cidr},${exitName},no-resolve`);
}

export function expandPresetMihomo(preset: PresetKind, exitName: string): string[] {
  if (preset === 'lan') {
    return expandLanLines(exitName);
  }
  // GEOIP carries no-resolve: a domain that misses the CN domain list must not trigger a local DNS lookup (DNS leak).
  return [`GEOSITE,CN,${exitName}`, `GEOIP,CN,${exitName},no-resolve`];
}

export function expandPresetShadowrocket(preset: PresetKind, exitName: string): string[] {
  if (preset === 'lan') {
    return expandLanLines(exitName);
  }
  return [`RULE-SET,${CN_ACL4SSR_URL},${exitName}`, `GEOIP,CN,${exitName},no-resolve`];
}
