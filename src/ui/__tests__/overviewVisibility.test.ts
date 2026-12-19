import { expect, it } from 'vitest';
import type { RowLink } from '../landingRows';
import { visibleFlowLinks } from '../overviewVisibility';

it('reveals only the selected group’s options and their automatic inputs', () => {
  const links: RowLink[] = [
    { from: 'services', to: 'hub', kind: 'default' },
    { from: 'services', to: 'auto', kind: 'optional' },
    { from: 'auto', to: 'airport', kind: 'optional' },
    { from: 'other', to: 'auto', kind: 'optional' },
    { from: 'other', to: 'services', kind: 'optional' },
  ];
  const options = new Map([['services', 'Auto'], ['other', 'Auto · Services']]);
  expect(visibleFlowLinks(links, [], options)).toEqual([links[0]]);
  expect(visibleFlowLinks(links, ['airport'], options)).toEqual([links[0]]);
  expect(visibleFlowLinks(links, ['services'], options)).toEqual(links.slice(0, 3));
  expect(visibleFlowLinks(links, ['other'], options)).toEqual([links[0], ...links.slice(2)]);
});

it('keeps the optional path on its own VPS row', () => {
  const links: RowLink[] = [
    { from: 'services', to: 'vps', kind: 'optional', row: { side: 'out', index: 1 } },
    { from: 'vps', to: 'front', kind: 'optional', row: { side: 'in', index: 1 } },
    { from: 'vps', to: 'other', kind: 'optional', row: { side: 'in', index: 0 } },
  ];
  expect(visibleFlowLinks(links, ['services'], new Map())).toEqual(links.slice(0, 2));
});
