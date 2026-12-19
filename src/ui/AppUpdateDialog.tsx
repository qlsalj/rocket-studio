import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { autoChecksEnabled, githubCliEnabled, openReleases, reserveDailyCheck, setAutoChecks, setGithubCli } from '@/lib/appUpdates';
import { showToast } from '@/lib/projectStore';
import { appUpdatesAvailable, checkAppUpdate, isTauriRuntime, stripUrlsFromError, type AppUpdate } from '@/lib/tauri';

export function useAppUpdates() {
  const [open, setOpen] = useState(false);
  const requested = useRef(false);
  const pending = useRef<Promise<AppUpdate> | null>(null);
  function request() {
    return pending.current ??= checkAppUpdate(githubCliEnabled()).finally(() => { pending.current = null; });
  }
  useEffect(() => {
    if (!import.meta.env.PROD || !isTauriRuntime()) return;
    const timer = window.setTimeout(() => {
      if (requested.current || !reserveDailyCheck()) return;
      void request().then(info => {
        if (!info.version || requested.current || !autoChecksEnabled()) return;
        showToast({
          message: 'Rocket Studio ' + info.version + ' 已发布。打开「检查更新」查看详情。',
          variant: 'info', durationMs: 10000,
        });
      }).catch(() => {}); // A failed background check need not interrupt editing.
    }, 3000);
    return () => window.clearTimeout(timer);
  }, []);
  return {
    open,
    show: appUpdatesAvailable() ? () => { requested.current = true; setOpen(true); } : undefined,
    close: () => setOpen(false),
    request,
  };
}

const secondary = 'rounded-md border border-[var(--border-subtle)] px-3 py-1.5 hover:bg-[var(--bg-subtle)]';
const primary = 'flex items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 font-medium text-[var(--accent-ink)] disabled:opacity-60';

function errorText(error: unknown, fallback: string) {
  const text = error instanceof Error ? error.message : '';
  return /[\u4e00-\u9fff]/.test(text) ? stripUrlsFromError(text) : fallback;
}

export function AppUpdateDialog({ request, install, onClose }: {
  request: () => Promise<AppUpdate>;
  install: (update: AppUpdate) => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [info, setInfo] = useState<AppUpdate>();
  const [error, setError] = useState('');
  const [automatic, setAutomatic] = useState(autoChecksEnabled);
  const [viaCli, setViaCli] = useState(githubCliEnabled);
  const [settingError, setSettingError] = useState('');
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState(false);
  const checking = !info && !error;
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  function check() {
    setInfo(undefined);
    setError('');
    void request().then(setInfo, err => setError(errorText(err, '暂时无法连接 GitHub，请稍后重试。')));
  }
  useEffect(check, []);

  async function confirm() {
    if (!info?.version || installing || installed) return;
    setError('');
    try {
      if (!info.canInstall) {
        await openReleases();
        return;
      }
      setInstalling(true);
      await install(info);
      setInstalled(true);
    } catch (err) {
      setError(errorText(err, info.canInstall ? '更新失败，请稍后重试。' : '无法打开 GitHub 发布页。'));
    } finally {
      setInstalling(false);
    }
  }

  const title = installing ? '正在安装更新' : installed ? '更新已安装' : checking ? '正在检查更新' :
    !info ? '未能检查更新' : info.version ? '发现新版本 ' + info.version : info.reason || '已是最新版本';
  return <dialog ref={dialog} aria-labelledby="app-update-title"
    onCancel={e => { e.preventDefault(); if (!installing) onClose(); }}
    className="m-auto w-[420px] max-w-[92vw] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-xs text-[var(--text-primary)] shadow-xl backdrop:bg-black/30">
    <div className="flex items-center gap-3" role="status">
      <div className="rounded-xl bg-[var(--accent-soft)] p-2.5 text-[var(--accent)]">
        {checking || installing ? <Loader2 size={21} className="animate-spin" /> :
          installed || (info && !info.version) ? <CheckCircle2 size={21} /> : <RefreshCw size={21} />}
      </div>
      <div>
        <h2 id="app-update-title" className="text-sm font-semibold">{title}</h2>
        <p className="mt-1 text-[var(--text-muted)]">Rocket Studio{info && !installed && ' · 当前版本 ' + info.currentVersion} · GitHub</p>
      </div>
    </div>
    {info?.version && <div className="mt-4 leading-5">
      {info.notes?.trim() && !installed && !installing && <div
        className="mb-3 max-h-[30vh] overflow-auto whitespace-pre-wrap rounded-lg bg-[var(--bg-subtle)] p-3 [overflow-wrap:anywhere]">{info.notes.trim()}</div>}
      <p>{installed ? '请重新打开 Rocket Studio。' : installing ? '完成后将自动重启，请保持应用打开。' :
        info.canInstall ? '安装前会保存当前项目，完成后自动重启 Rocket Studio。' :
          info.reason || '此版本需在 GitHub 发布页下载安装。'}</p>
    </div>}
    {error && <p role="alert" className="mt-3 leading-5 text-[var(--danger)]">{error}</p>}
    <label className="mt-4 flex items-center gap-2 text-[var(--text-muted)]">
      <input type="checkbox" className="accent-[var(--accent)]" checked={automatic} disabled={installing}
        onChange={e => {
          try { setAutoChecks(e.target.checked); setAutomatic(e.target.checked); setSettingError(''); }
          catch { setSettingError('未能保存自动检查设置。'); }
        }} />
      启动时自动检查更新（每天最多一次）
    </label>
    <label className="mt-2 flex items-center gap-2 text-[var(--text-muted)]">
      <input type="checkbox" className="accent-[var(--accent)]" checked={viaCli} disabled={checking || installing || installed}
        onChange={e => {
          try {
            setGithubCli(e.target.checked);
            setViaCli(e.target.checked);
            setSettingError('');
            check();
          } catch { setSettingError('未能保存 GitHub CLI 设置。'); }
        }} />
      使用已登录的 GitHub CLI 访问此私有仓库
    </label>
    {settingError && <p role="alert" className="mt-2 text-[var(--danger)]">{settingError}</p>}
    <div className="mt-5 flex justify-end gap-2">
      {!installing && <button type="button" className={secondary} onClick={onClose}>
        {checking ? '取消' : info?.version && !installed ? '稍后' : '关闭'}
      </button>}
      {error && <button type="button" className={info ? secondary : primary} onClick={check}>重新检查</button>}
      {info?.version && !installed && <button type="button" className={primary} onClick={confirm} disabled={installing}>
        {installing ? '安装中…' : info.canInstall ? <><Download size={14} />安装并重启</> : <><ExternalLink size={14} />打开 GitHub 发布页</>}
      </button>}
    </div>
  </dialog>;
}
