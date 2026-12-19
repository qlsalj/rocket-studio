import type { CSSProperties } from 'react';

export const shapes = { auto: '绕开卡片', curve: '曲线', step: '折线', straight: '直线' };
export const patterns = { auto: '默认', solid: '实线', dashed: '虚线', dotted: '点线' };

export interface LineStyle {
  shape?: keyof typeof shapes;
  pattern?: keyof typeof patterns;
  width?: number;
  color?: string;
}

export interface LineSettings {
  defaults: LineStyle;
  overrides: Record<string, LineStyle>;
}

function parseStyle(obj: unknown) {
  const style: LineStyle = {};
  if (!obj || typeof obj !== 'object') return style;
  const { shape, pattern, width, color } = obj as LineStyle;
  if (shape && Object.hasOwn(shapes, shape)) style.shape = shape;
  if (pattern && Object.hasOwn(patterns, pattern)) style.pattern = pattern;
  if (typeof width === 'number' && width >= 1 && width <= 5) style.width = width;
  if (typeof color === 'string' && /^#[a-f0-9]{6}$/i.test(color)) style.color = color;
  return style;
}

export function readLineSettings(raw: string | null): LineSettings {
  try {
    const data = JSON.parse(raw || '{}');
    return {
      defaults: parseStyle(data.defaults),
      overrides: Object.fromEntries(
        Object.entries(data.overrides ?? {}).map(([id, value]) => [id, parseStyle(value)]),
      ),
    };
  } catch {
    return { defaults: {}, overrides: {} };
  }
}

// Only explicitly customized properties diverge from subsequent project-wide changes.
export function updateLineSettings(
  current: LineSettings,
  id: string | null,
  patch: LineStyle | null,
): LineSettings {
  if (!id) return { ...current, defaults: patch ? parseStyle({ ...current.defaults, ...patch }) : {} };
  const overrides = { ...current.overrides };
  const style = patch ? parseStyle({ ...overrides[id], ...patch }) : {};
  if (Object.keys(style).length) overrides[id] = style;
  else delete overrides[id];
  return { ...current, overrides };
}

export function lineStroke(style: LineStyle): CSSProperties {
  const result: CSSProperties = {};
  if (style.width) result.strokeWidth = style.width;
  if (style.color) result.stroke = style.color;
  if (style.pattern === 'solid') result.strokeDasharray = 'none';
  if (style.pattern === 'dashed') result.strokeDasharray = '8 5';
  if (style.pattern === 'dotted') {
    result.strokeDasharray = `0.1 ${(style.width ?? 2) * 2.6}`;
    result.strokeLinecap = 'round';
  }
  return result;
}

// Keep the route's semantic defaults unless a user explicitly changed the
// corresponding attribute. Per-link settings win over project-wide ones.
export function resolveLineStyle(base: CSSProperties | undefined, settings: LineSettings, id: string) {
  const appearance = { ...settings.defaults, ...settings.overrides[id] };
  return { shape: appearance.shape, style: { ...base, ...lineStroke(appearance) } };
}

// A landing subscription may reorder its rows on refresh. Tie overrides to the
// underlying chain relations, never to the current row number.
export function lineKey(edge: { id: string; data?: Record<string, unknown> }) {
  const relations = edge.data?.sems as { from: string; to: string }[] | undefined;
  if (!relations?.length) return edge.id;
  const links = relations.map(({ from, to }) => JSON.stringify([from, to])).sort();
  return 'ov-link:' + JSON.stringify(links);
}
