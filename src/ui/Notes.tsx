import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { StickyNote } from 'lucide-react';
import { safeNote } from '@shared/model/note';

export type NoteTarget = { kind: 'policy' | 'chain' | 'route'; id: string };
export const NoteEditor = createContext<(object: NoteTarget) => void>(() => {});

interface NoteProps {
  text?: string;
  object?: NoteTarget;
  onOpen?: () => void;
  /** Let the whole enclosing route chip share this tooltip and its delay. */
  chipDetails?: string;
}

export function NoteIcon(props: NoteProps) {
  return props.text?.trim() ? <NoteButton {...props} text={props.text} /> : null;
}

function NoteButton({ text, object, onOpen, chipDetails }: NoteProps & { text: string }) {
  const edit = useContext(NoteEditor);
  const id = useId();
  const anchor = useRef<HTMLSpanElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [popup, setPopup] = useState<{ box: DOMRect; onChip: boolean }>();
  const box = popup?.box;
  const show = useCallback((target: HTMLElement) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setPopup({ box: target.getBoundingClientRect(), onChip: target !== anchor.current });
    }, 300);
  }, []);
  const hide = useCallback(() => {
    window.clearTimeout(timer.current);
    setPopup(undefined);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    // The label and its edit icon share one timer and one portal, even on a scaled canvas.
    const chip = chipDetails && anchor.current?.closest('button');
    if (!chip) return;
    const hover = (e: Event) => {
      if (!anchor.current?.contains(e.target as Node)) show(chip);
    };
    const controller = new AbortController();
    const options = { signal: controller.signal };
    chip.addEventListener('mouseover', hover, options);
    chip.addEventListener('focus', hover, options);
    chip.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); }, options);
    for (const event of ['mouseleave', 'blur', 'dragstart', 'click', 'contextmenu']) {
      chip.addEventListener(event, hide, options);
    }
    return () => controller.abort();
  }, [chipDetails, show, hide]);
  useEffect(() => {
    if (!box) return;
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [box, hide]);
  function open() {
    hide();
    if (onOpen) onOpen();
    else if (object) edit(object);
  }
  const editable = !!(object || onOpen);
  const above = box && box.top > window.innerHeight / 2;
  // A title on an enclosing card would otherwise take precedence in WebKit.
  return <span ref={anchor} role={editable ? 'button' : 'img'} tabIndex={0} title=""
    aria-label={(editable ? '编辑说明：' : '说明：') + text} aria-describedby={box ? id : undefined}
    className="nodrag nopan inline-flex shrink-0 cursor-pointer items-center justify-center rounded p-0.5 align-middle text-[var(--text-muted)] hover:text-[var(--accent)]"
    onMouseEnter={e => show(e.currentTarget)} onMouseLeave={hide}
    onFocus={e => show(e.currentTarget)} onBlur={hide}
    onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}
    onClick={e => { e.stopPropagation(); open(); }}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === 'Escape') hide();
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    }}>
    <StickyNote size={13} aria-hidden="true" />
    {box && createPortal(<div id={id} role="tooltip" className="pointer-events-none fixed z-[10000] whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 py-2 text-[13px] leading-5 text-[var(--text-primary)] [overflow-wrap:anywhere]"
      style={{ left: Math.max(8, Math.min(box.left - 10, window.innerWidth - 328)),
        maxWidth: 'min(320px, 100vw - 16px)',
        ...(above ? { bottom: window.innerHeight - box.top + 6 } : { top: box.bottom + 6 }) }}>
      <NoteTooltipContent text={text} chipDetails={popup.onChip ? chipDetails : undefined} />
    </div>, document.body)}
  </span>;
}

export function NoteTooltipContent({ text, chipDetails }: { text: string; chipDetails?: string }) {
  return <>
    {text}
    {chipDetails && <span className="mt-1 block text-xs text-[var(--text-muted)]">{chipDetails}</span>}
  </>;
}

export function NoteField({ text, objectId, onChange }: { objectId?: string; text?: string; onChange: (value: string) => void }) {
  return <label className="block space-y-1.5">
    <span className="block font-medium text-[var(--text-muted)]">说明</span>
    <textarea data-note-id={objectId} rows={2} value={text ?? ''} placeholder="可选" aria-label="说明"
      onChange={e => onChange(e.currentTarget.value)}
      className="block w-full resize-y rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card,var(--bg-surface))] px-2.5 py-2 text-[var(--text-primary)] placeholder:text-[var(--text-weak)] focus:border-[var(--accent)] focus:outline-none" />
    {text?.trim() && !safeNote(text) && <small className="block text-xs text-[var(--warning)]">
      可能含链接或敏感信息，这段说明不会随配置导出。
    </small>}
  </label>;
}
