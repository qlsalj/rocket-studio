import { describe, expect, it } from 'vitest';
import { inferRegionFromNodeName } from '../shadowrocket-spec';

describe('inferRegionFromNodeName', () => {
  it('goes by the flag before the words', () => {
    expect(inferRegionFromNodeName('🇹🇼 HiNet 香港中转')).toBe('TW');
    expect(inferRegionFromNodeName('🇹🇼 HiNet 香港三网入口')).toBe('TW');
    expect(inferRegionFromNodeName('🇺🇸 AT&T 美西')).toBe('US');
    expect(inferRegionFromNodeName('🇬🇧 London 01')).toBe('UK');
  });

  it('falls back to the words for a flag it does not know', () => {
    expect(inferRegionFromNodeName('🇨🇳 Taiwan 01')).toBe('TW');
    expect(inferRegionFromNodeName('🇲🇴 Macao')).toBe('OTHER');
  });

  it('still reads names without a flag', () => {
    expect(inferRegionFromNodeName('香港 01')).toBe('HK');
    expect(inferRegionFromNodeName('JP Tokyo')).toBe('JP');
    expect(inferRegionFromNodeName('剩余流量 1988G')).toBe('OTHER');
  });
});
