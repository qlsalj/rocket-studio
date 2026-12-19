import React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, RotateCcw, X } from 'lucide-react';
import { useToasts, type ToastVariant } from '@/lib/projectStore';

function VariantIcon({ variant }: { variant: ToastVariant }) {
  switch (variant) {
    case 'success':
      return <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success)]" />;
    case 'warning':
      return <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warning)]" />;
    case 'error':
      return <AlertCircle className="h-4 w-4 shrink-0 text-[var(--danger)]" />;
    default:
      return <Info className="h-4 w-4 shrink-0 text-[var(--accent)]" />;
  }
}

function variantBorderColor(variant: ToastVariant): string {
  switch (variant) {
    case 'success':
      return 'var(--success)';
    case 'warning':
      return 'var(--warning)';
    case 'error':
      return 'var(--danger)';
    default:
      return 'var(--accent)';
  }
}

export const ToastHost: React.FC = () => {
  const { toasts, dismissToast, executeToastUndo } = useToasts();

  if (toasts.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed bottom-4 right-4 z-[70] flex max-w-sm flex-col gap-2"
      aria-live="polite"
      aria-atomic="false"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            borderLeftColor: variantBorderColor(toast.variant),
            color: 'var(--text-primary)',
          }}
          className="pointer-events-auto flex items-center gap-2.5 rounded-lg border border-l-[3px] px-3.5 py-2.5 shadow-lg"
        >
          <VariantIcon variant={toast.variant} />
          <span className="min-w-0 flex-1 text-xs leading-5">{toast.message}</span>
          {toast.onUndo && (
            <button
              type="button"
              onClick={() => executeToastUndo(toast.id)}
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-opacity hover:opacity-85"
            >
              <RotateCcw className="h-3 w-3" />
              {toast.undoLabel ?? '撤销'}
            </button>
          )}
          <button
            type="button"
            onClick={() => dismissToast(toast.id)}
            aria-label="关闭通知"
            style={{ color: 'var(--text-muted)' }}
            className="shrink-0 rounded p-0.5 transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
};
