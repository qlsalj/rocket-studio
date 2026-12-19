import { describe, expect, it } from 'vitest';
import { lineKey, lineStroke, readLineSettings, updateLineSettings } from '../edgeAppearance';

describe('拓扑连线样式', () => {
  it('默认延用原连线样式，包括链路和例外的虚线', () => {
    expect(lineStroke({ pattern: 'auto' })).toEqual({});
    expect(lineStroke({ pattern: 'solid' }).strokeDasharray).toBe('none');
    expect(lineStroke({ pattern: 'dotted' }).strokeLinecap).toBe('round');
    expect(lineStroke({ pattern: 'dashed' }).strokeDasharray).toBe('8 5');
  });

  it('单条仅覆盖选中的属性，默认样式和单条样式可独立重置', () => {
    const base = updateLineSettings(readLineSettings(null), null, { shape: 'step', width: 2 });
    const single = updateLineSettings(base, 'ov-a', { color: '#3182ec' });
    const changed = updateLineSettings(single, null, { width: 4 });
    expect({ ...changed.defaults, ...changed.overrides['ov-a'] }).toEqual({
      shape: 'step',
      width: 4,
      color: '#3182ec',
    });
    expect(readLineSettings(JSON.stringify(changed))).toEqual(changed);
    expect(updateLineSettings(single, 'ov-a', null)).toEqual(base);
    expect(updateLineSettings(single, null, null)).toEqual({ defaults: {}, overrides: single.overrides });
    expect(base.overrides).toEqual({});
  });

  it('订阅重新排序后仍跟随原链路', () => {
    const data = { sems: [{ from: 'chain:a', to: 'policy:b' }] };
    expect(lineKey({ id: 'ov-1#in0', data })).toBe(lineKey({ id: 'ov-1#in5', data }));
    expect(lineKey({ id: 'ov-1#in0', data })).not.toBe(
      lineKey({ id: 'ov-1#in0', data: { sems: [{ from: 'chain:c', to: 'policy:b' }] } }),
    );
    expect(lineKey({ id: 'e-route-1' })).toBe('e-route-1');
  });

  it('损坏的偏好设置可安全回退', () => {
    expect(readLineSettings('{')).toEqual({ defaults: {}, overrides: {} });
    expect(
      readLineSettings('{"defaults":{"shape":"invalid","width":54,"color":"url(x)","pattern":"solid"}}')
        .defaults,
    ).toEqual({ pattern: 'solid' });
  });
});
