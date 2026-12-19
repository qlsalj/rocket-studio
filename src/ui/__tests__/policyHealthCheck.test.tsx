import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { createEmptyProject } from '@shared/model/defaults';
import { addPolicy } from '@shared/model/ops';
import type { PolicyType } from '@shared/model/types';
import { PolicyModeSection } from '../policy/PolicyModeSection';

it('explains checks without promising a cutover deadline and only shows the switching tolerance for automatic testing', () => {
  const fields = (type: PolicyType) => {
    const p = addPolicy(createEmptyProject(), {
      name: '演示', type, members: [], healthCheck: { intervalSec: 120, timeoutMs: 2100, toleranceMs: 25 },
    });
    return renderToStaticMarkup(<PolicyModeSection policy={p.policies[0]} update={() => {}}/>);
  };
  const fallback = fields('fallback');
  expect(fallback).toMatch(/检测地址.*间隔（秒）.*超时（毫秒）.*每 120 秒检测一次.*切回.*取整为 3 秒/);
  expect(fallback).not.toMatch(/容差|最多/);
  expect(fields('url-test')).toMatch(/容差（毫秒）.*value="25"/);
  expect(fields('select')).not.toContain('连接检测');
});
