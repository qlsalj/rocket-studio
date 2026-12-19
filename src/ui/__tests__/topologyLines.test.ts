import { describe, expect, it } from 'vitest';
import { resolveLineStyle, type LineSettings } from '../edgeAppearance';
import { foldChainsIntoRows, isExternalRowLink, type RowLink } from '../landingRows';
import { overviewLineKind, topologyLineStyle, topologyLineStyles as styles } from '../topologyLines';

describe('topology line semantics', () => {
  it('separates subscription feeds, chain fronts and default paths after folding', () => {
    const links: RowLink[] = [
      { from: 'policy:HK', to: 'sub:airport' },
      { from: 'chain:vps', to: 'policy:HK' },
      { from: 'policy:hub', to: 'chain:vps' },
      { from: 'stack:Google', to: 'policy:hub' },
      { from: 'route:FINAL', to: 'policy:hub' },
      { from: 'node:sub:airport:US', to: 'sub:airport', kind: 'node' },
    ];
    const expected = ['filter', 'front', 'main', 'main', 'main', 'filter'];
    expect(links.map(overviewLineKind)).toEqual(expected);
    const folded = foldChainsIntoRows(links, new Map([['chain:vps', { cardKey: 'sub:vps', index: 0 }]]));
    expect(folded.map(overviewLineKind)).toEqual(expected);
    expect(styles.filter.strokeWidth).toBeLessThan(styles.front.strokeWidth);
    expect(styles.front.strokeWidth).toBeLessThan(styles.main.strokeWidth);
    expect([styles.filter, styles.front, styles.main].every(s => !s.strokeDasharray)).toBe(true);
  });

  it('retains the semantic chain relation for folded rows and prevents self-loops', () => {
    const link: RowLink = { from: 'sub:vps', to: 'chain:gcp', row: { side: 'in', index: 2 } };
    const via = (cardKey: string) => foldChainsIntoRows([link], new Map([['chain:gcp', { cardKey, index: 0 }]]))[0];
    expect(overviewLineKind(link)).toBe('chain');
    expect(overviewLineKind(via('sub:other'))).toBe('chain');
    expect(isExternalRowLink(via('sub:other'))).toBe(true);
    expect(isExternalRowLink(via('sub:vps'))).toBe(false);
    expect(styles.chain.stroke).toBe(styles.front.stroke);
    expect(styles.chain.strokeLinecap).toBe('round');
    expect(styles.chain.strokeDasharray).toBeTruthy();
  });

  it('keeps alternatives dotted even if their providers would be direct or blocked', () => {
    expect(overviewLineKind({ from: 'policy:a', to: 'local:network', kind: 'direct' })).toBe('direct');
    expect(overviewLineKind({ from: 'builtin:REJECT', to: 'route:Ads', kind: 'reject' })).toBe('reject');
    expect(overviewLineKind({ from: 'policy:a', to: 'builtin:REJECT' })).toBe('reject');
    for (const to of ['local:network', 'builtin:REJECT', 'policy:auto', 'sub:airport']) {
      expect(overviewLineKind({ from: 'policy:a', to, kind: 'optional' })).toBe('optional');
    }
    expect(styles.direct.stroke).toBe(styles.front.stroke);
    expect(styles.reject.stroke).toBe('var(--danger)');
    expect(styles.direct.strokeDasharray).toBe(styles.reject.strokeDasharray);
    expect(styles.optional.strokeDasharray).not.toBe(styles.direct.strokeDasharray);
    expect(styles.optional.opacity).toBeLessThan(1);
  });

  it('lets manual preferences override semantics per attribute, including fallback colors', () => {
    const backup = topologyLineStyle('main', true);
    expect(backup.stroke).not.toBe(styles.main.stroke);
    expect(backup.stroke).toContain(styles.main.stroke);
    const settings: LineSettings = {
      defaults: { color: '#334455', width: 3, shape: 'step' },
      overrides: { edit: { color: '#cc22bb', pattern: 'solid' } },
    };
    for (const semantic of [...Object.values(styles), backup]) {
      expect(resolveLineStyle(semantic, settings, 'base').style).toEqual({
        ...semantic, stroke: '#334455', strokeWidth: 3,
      });
      expect(resolveLineStyle(semantic, settings, 'edit')).toEqual({
        shape: 'step',
        style: { ...semantic, stroke: '#cc22bb', strokeWidth: 3, strokeDasharray: 'none' },
      });
    }
  });
});
