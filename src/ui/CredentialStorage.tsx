import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { KeyRound, RefreshCw, X } from 'lucide-react';
import { showToast, useCredentialStorage } from '@/lib/projectStore';
import { stripUrlsFromError, type CredentialStorageStatus } from '@/lib/tauri';

const notice = '系统钥匙串不可用，订阅链接将加密保存在本机';
const seenKey = 'rocket.credentials.fallbackNotice';
let notified = false;

export function StorageDetails({ status }: { status?: CredentialStorageStatus }) {
  if (!status?.detail) return null;
  return <details className="text-xs text-[var(--text-muted)]">
    <summary className="cursor-pointer">详情</summary>
    <div className="mt-1 break-all font-mono">{stripUrlsFromError(status.detail)}</div>
  </details>;
}

export function RetryCredentials() {
  const { retry } = useCredentialStorage();
  const [busy, setBusy] = useState(false);
  if (!retry) return null;
  return <button type="button" disabled={busy}
    className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--accent)] disabled:opacity-60"
    onClick={async () => {
      setBusy(true);
      try { await retry(); } finally { setBusy(false); }
    }}>
    <RefreshCw size={13} className={busy ? 'animate-spin' : undefined} />
    {busy ? '读取中…' : '重试读取'}
  </button>;
}

export function StorageSummary({ status }: { status?: CredentialStorageStatus }) {
  return <div className="space-y-3 text-[13px] leading-relaxed">
    <p className="font-medium">当前位置 · {status?.mode === 'local' ? '本机加密存储' :
      status?.mode === 'unavailable' ? '凭据未读取' : '系统钥匙串'}</p>
    {status?.mode === 'local' && <>
      <p className="break-all rounded-md bg-[var(--bg-subtle)] p-2 text-xs">{status.path}</p>
      <p>系统钥匙串不可用，恢复后会自动迁回。</p>
      <p className="text-xs text-[var(--text-muted)]">使用设备和应用标识加密，免输主密码。同一账户下的其他程序也可能解密。更换系统后可能需要重新输入链接。</p>
    </>}
    {status?.mode === 'unavailable' && <p>请解锁系统钥匙串，或检查本机凭据文件后重试。</p>}
    <StorageDetails status={status} />
  </div>;
}

export function CredentialStorageSettings({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { status } = useCredentialStorage();
  useEffect(() => {
    if (status?.mode !== 'local' || notified) return;
    notified = true;
    try {
      if (localStorage.getItem(seenKey)) return;
      localStorage.setItem(seenKey, '1');
    } catch { /* Private browsing still gets one notice this session. */ }
    showToast({ message: notice, variant: 'warning', durationMs: 9000 });
  }, [status?.mode]);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  if (!open) return null;
  return createPortal(
    <dialog ref={dialog} onClose={onClose} aria-label="凭据存储设置" role="dialog" aria-modal="true"
      className="m-auto w-[420px] max-w-[90vw] space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-[var(--text-primary)] backdrop:bg-black/40">
      <header className="flex items-center gap-2 text-sm font-semibold">
        <KeyRound size={16} />凭据存储设置
        <button type="button" className="ml-auto" aria-label="关闭" onClick={onClose}><X size={16} /></button>
      </header>
      <StorageSummary status={status} />
      <RetryCredentials />
    </dialog>, document.body);
}
