import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, RotateCcw, Spline, X } from 'lucide-react';
import {
  lineStroke,
  patterns,
  readLineSettings,
  shapes,
  updateLineSettings,
  type LineSettings,
  type LineStyle,
} from './edgeAppearance';

interface Anchor {
  id: string | null;
  x: number;
  y: number;
}
const LineContext = createContext<{
  settings: LineSettings;
  open: (anchor: Anchor | null) => void;
  showingDefaults: boolean;
  editing: string | null;
}>({ settings: { defaults: {}, overrides: {} }, open: () => {}, showingDefaults: false, editing: null });

export const useLineStyles = () => useContext(LineContext);

export function LineStyleProvider({ projectId, children }: { projectId: string; children: ReactNode }) {
  const key = 'rocket.lines.' + projectId;
  const [settings, setSettings] = useState(() => {
    try {
      return readLineSettings(localStorage.getItem(key));
    } catch {
      return readLineSettings(null);
    }
  });
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const id = anchor?.id ?? null;
  const showingDefaults = anchor?.id === null;
  const context = useMemo(
    () => ({ settings, open: setAnchor, editing: id, showingDefaults }),
    [settings, id, showingDefaults],
  );

  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(settings));
    } catch {
      /* Webview storage can be unavailable. Keep the session preference. */
    }
  }, [key, settings]);

  useEffect(() => {
    if (!anchor) return;
    const dismiss = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-line-trigger]')) return;
      if (!ref.current?.contains(e.target as Node)) setAnchor(null);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setAnchor(null);
      }
    };
    const close = () => setAnchor(null);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('resize', close);
    };
  }, [anchor]);

  const style = { ...settings.defaults, ...(id ? settings.overrides[id] : {}) };
  const change = (patch: LineStyle | null) => setSettings((old) => updateLineSettings(old, id, patch));
  const colors = ['#3182ec', '#0d9c8a', '#8c67d5', '#e48a24', '#dc5263'];
  return (
    <LineContext.Provider value={context}>
      {children}
      {anchor &&
        createPortal(
          <div
            ref={ref}
            role="dialog"
            aria-label="连线样式"
            className="line-panel fixed z-50 w-72 space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs text-[var(--text-primary)] shadow-xl"
            style={{
              left: Math.max(8, Math.min(anchor.x, window.innerWidth - 296)),
              top: Math.max(8, Math.min(anchor.y, window.innerHeight - 335)),
            }}
          >
            <div className="flex items-center gap-2">
              <Spline size={15} className="text-[var(--accent)]" />
              <strong className="mr-auto font-semibold">{id ? '这条连线' : '项目默认连线'}</strong>
              <button
                type="button"
                className="flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--accent)]"
                onClick={() => change(null)}
              >
                <RotateCcw size={12} />
                {id ? '跟随默认' : '恢复默认'}
              </button>
              <button type="button" aria-label="关闭连线样式" onClick={() => setAnchor(null)}>
                <X size={15} />
              </button>
            </div>
            <svg
              aria-hidden="true"
              width="100%"
              height="42"
              viewBox="0 0 260 42"
              className="rounded-lg bg-[var(--bg-subtle)]"
            >
              <path
                d={
                  style.shape === 'straight'
                    ? 'M14 30 L246 12'
                    : style.shape === 'step'
                      ? 'M14 30 H126 Q130 30 130 26 V16 Q130 12 134 12 H246'
                      : 'M14 30 C132 30 128 12 246 12'
                }
                fill="none"
                style={{ stroke: 'var(--text-muted)', strokeWidth: 1.6, ...lineStroke(style) }}
              />
              <circle cx="14" cy="30" r="4" fill={style.color ?? 'var(--text-muted)'} />
              <circle cx="246" cy="12" r="4" fill={style.color ?? 'var(--text-muted)'} />
            </svg>
            {(['shape', 'pattern'] as const).map((field) => (
              <div key={field} className="flex items-center gap-2">
                <span className="text-[var(--text-muted)]">{field === 'shape' ? '路径' : '线型'}</span>
                <div className="grid flex-1 grid-cols-4 gap-0.5 rounded-lg bg-[var(--bg-subtle)] p-0.5">
                  {Object.entries(field === 'shape' ? shapes : patterns).map(([value, label]) => (
                    <button
                      type="button"
                      key={value}
                      aria-pressed={(style[field] ?? 'auto') === value}
                      className="rounded-md py-1.5 hover:text-[var(--accent)] aria-pressed:bg-[var(--bg-surface)] aria-pressed:font-medium aria-pressed:text-[var(--accent)] aria-pressed:shadow-xs"
                      onClick={() => change({ [field]: value })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            <label className="flex items-center gap-2">
              <span className="text-[var(--text-muted)]">粗细</span>
              <input
                aria-label="线宽"
                type="range"
                min="0.5"
                max="5"
                step="0.5"
                value={style.width ?? 0.5}
                className="min-w-0 flex-1 accent-[var(--accent)]"
                onChange={(e) =>
                  change({ width: e.target.valueAsNumber < 1 ? undefined : e.target.valueAsNumber })
                }
              />
              <span className="w-10 text-right tabular-nums">
                {style.width ? style.width + ' px' : '默认'}
              </span>
            </label>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--text-muted)]">颜色</span>
              <button
                type="button"
                title="默认颜色"
                className="rounded-full border border-[var(--border-subtle)] p-1"
                onClick={() => change({ color: undefined })}
              >
                <RotateCcw size={12} />
              </button>
              {colors.map((color, i) => (
                <button
                  type="button"
                  key={color}
                  aria-label={['蓝色', '青色', '紫色', '橙色', '红色'][i]}
                  aria-pressed={style.color === color}
                  onClick={() => change({ color })}
                  style={{ backgroundColor: color }}
                  className="grid h-5 w-5 place-items-center rounded-full text-white"
                >
                  {style.color === color && <Check size={13} />}
                </button>
              ))}
              <input
                aria-label="自定义颜色"
                title="自定义颜色"
                type="color"
                className="h-6 w-7 cursor-pointer"
                value={style.color ?? colors[0]}
                onChange={(e) => change({ color: e.target.value })}
              />
            </div>
            <p className="border-t border-[var(--border-subtle)] pt-2 text-[var(--text-muted)]">
              {id ? '仅在本机保存，不影响分流配置。' : '右键点击连线，可单独设置样式。'}
            </p>
          </div>,
          document.body,
        )}
    </LineContext.Provider>
  );
}

export function LineStyleButton() {
  const { open, showingDefaults } = useLineStyles();
  return (
    <button
      type="button"
      title="连线样式"
      aria-label="连线样式"
      aria-haspopup="dialog"
      data-line-trigger
      aria-expanded={showingDefaults}
      className="topology-style-button"
      onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        open(showingDefaults ? null : { id: null, x: rect.right - 288, y: rect.bottom + 6 });
      }}
    >
      <Spline size={15} />
      <span>连线样式</span>
    </button>
  );
}
