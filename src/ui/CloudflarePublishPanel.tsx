import { formatAppDate } from '@/lib/display';
// Export dialog: publish the config to the user's own Cloudflare account as a subscription link
// (Workers + KV, set up on the first publish). Publishing is manual: edits reach the link only
// when the user presses 「发布更新」.

import React, { useEffect, useState } from 'react';
import { Cloud, Copy, Loader2, QrCode, RefreshCw, Square, Upload } from 'lucide-react';
import QRCode from 'qrcode';
import { sha256Hex } from '@shared/meta';
import type { CompileTarget } from '@shared/model/types';
import { showToast } from '@/lib/projectStore';
import {
  cfClearCredentials,
  cfForgetPublication,
  cfPublish,
  cfSetCredentials,
  cfStatus,
  cfUnpublish,
  toTauriCommandError,
  type CfStatus,
} from '@/lib/tauri';

export interface CloudflarePublishPanelProps {
  projectId: string;
  onStatusChange?: (status: CfStatus | null) => void;
  activeTarget: CompileTarget;
  shadowrocketText: string | null;
  mihomoText: string | null;
  shadowrocketContainsSubUrls?: boolean;
  mihomoContainsSubUrls?: boolean;
}

// Only a hash of what was published (never the text) to say "changed since the last publish"
const publishedHashKey = (projectId: string) => `rocket-studio:cf-published-hash:${projectId}`;
const hashOf = (sr: string | null, mh: string | null) => sha256Hex(`${sr ?? ''}\u0000${mh ?? ''}`);

const BTN =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50';
const BTN_PRIMARY = `${BTN} border-[var(--accent)] bg-[var(--accent)] text-white hover:opacity-90`;
const BTN_QUIET = `${BTN} border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]`;
const BTN_DANGER = `${BTN} border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--danger)] hover:bg-[var(--danger)]/10`;
const INPUT =
  'w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]';

type Busy = null | 'status' | 'save' | 'publish' | 'rotate' | 'unpublish' | 'forgetLink';

export const CloudflarePublishPanel: React.FC<CloudflarePublishPanelProps> = ({
  projectId,
  onStatusChange,
  activeTarget,
  shadowrocketText,
  mihomoText,
  shadowrocketContainsSubUrls = false,
  mihomoContainsSubUrls = false,
}) => {
  const [status, setStatus] = useState<CfStatus | null>(null);
  const [busy, setBusy] = useState<Busy>('status');
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [accountId, setAccountId] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [confirm, setConfirm] = useState<null | 'rotate' | 'unpublish' | 'forget' | 'forgetLink'>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [publishedHash, setPublishedHash] = useState<string | null>(null);
  const [includeSr, setIncludeSr] = useState(activeTarget === 'shadowrocket');
  const [includeMh, setIncludeMh] = useState(activeTarget === 'mihomo');
  const [formatTouched, setFormatTouched] = useState(false);

  useEffect(() => { onStatusChange?.(status); }, [status, onStatusChange]);

  const hasSr = Boolean(shadowrocketText?.trim());
  const hasMh = Boolean(mihomoText?.trim());

  useEffect(() => {
    let alive = true;
    setBusy('status');
    setError(null);
    setQr(null);
    setConfirm(null);
    setFormOpen(false);
    setFormatTouched(false);
    cfStatus(projectId)
      .then((s) => {
        if (!alive) return;
        setStatus(s);
        if (s.published) {
          setIncludeSr(Boolean(s.published.shadowrocketUrl));
          setIncludeMh(Boolean(s.published.mihomoUrl));
        }
      })
      .catch((err) => alive && setError(toTauriCommandError(err, 'CF_STATUS').message))
      .finally(() => alive && setBusy(null));
    try {
      setPublishedHash(window.localStorage.getItem(publishedHashKey(projectId)));
    } catch {
      setPublishedHash(null);
    }
    return () => {
      alive = false;
    };
  }, [projectId]);

  // Keep already published formats active when adding the selected format.
  useEffect(() => {
    if (formatTouched) return;
    setIncludeSr((activeTarget === 'shadowrocket' || !!status?.published?.shadowrocketUrl) && hasSr);
    setIncludeMh((activeTarget === 'mihomo' || !!status?.published?.mihomoUrl) && hasMh);
  }, [activeTarget, status?.published, formatTouched, hasSr, hasMh]);

  // A two-step confirm goes back to normal after a few seconds
  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(null), 4000);
    return () => window.clearTimeout(t);
  }, [confirm]);

  const published = status?.published ?? null;
  const srPayload = includeSr && hasSr ? shadowrocketText : null;
  const mhPayload = includeMh && hasMh ? mihomoText : null;
  const nothingSelected = !srPayload && !mhPayload;
  const currentHash = hashOf(srPayload, mhPayload);
  const stale = Boolean(published && publishedHash && publishedHash !== currentHash);
  const selectedContainsSubUrls =
    Boolean(srPayload && shadowrocketContainsSubUrls) || Boolean(mhPayload && mihomoContainsSubUrls);
  // The link lives in another account: only switching back or forgetting it locally is offered
  const mismatch = Boolean(published && status?.accountMismatch);

  const run = async (kind: Exclude<Busy, null | 'status'>, fn: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(toTauriCommandError(err, 'CF_FAILED').message);
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  };

  const handleSave = () =>
    run('save', async () => {
      const host = await cfSetCredentials(accountId, apiToken);
      setApiToken('');
      setFormOpen(false);
      const next = await cfStatus(projectId);
      setStatus(next);
      if (next.published) {
        setIncludeSr(Boolean(next.published.shadowrocketUrl));
        setIncludeMh(Boolean(next.published.mihomoUrl));
        setFormatTouched(false);
      }
      showToast({ message: `已连接 Cloudflare（${host}），令牌已保存到系统钥匙串`, variant: 'success' });
    });

  const handlePublish = (rotate: boolean) =>
    run(rotate ? 'rotate' : 'publish', async () => {
      const res = await cfPublish({ projectId, shadowrocket: srPayload, mihomo: mhPayload, rotate });
      setStatus((s) =>
        s
          ? {
              ...s,
              published: res,
              publishedAccountHint: s.accountHint,
              accountMismatch: false,
            }
          : s,
      );
      setIncludeSr(Boolean(res.shadowrocketUrl));
      setIncludeMh(Boolean(res.mihomoUrl));
      setFormatTouched(false);
      setQr(null);
      try {
        window.localStorage.setItem(publishedHashKey(projectId), currentHash);
      } catch {
        // ignore storage errors
      }
      setPublishedHash(currentHash);
      showToast({
        message: rotate ? '已更换链接。请在各客户端更新订阅地址。' : '已发布。客户端下次更新订阅时会获取新配置。',
        variant: 'success',
      });
    });

  const handleUnpublish = () =>
    run('unpublish', async () => {
      await cfUnpublish(projectId);
      setStatus((s) =>
        s
          ? {
              ...s,
              published: null,
              publishedAccountHint: null,
              accountMismatch: false,
            }
          : s,
      );
      setPublishedHash(null);
      setFormatTouched(false);
      setQr(null);
      try {
        window.localStorage.removeItem(publishedHashKey(projectId));
      } catch {
        // ignore
      }
      showToast({ message: '已停止发布，原链接已无法下载配置', variant: 'info' });
    });

  const handleForgetLink = () =>
    run('forgetLink', async () => {
      await cfForgetPublication(projectId);
      setStatus(await cfStatus(projectId));
      setPublishedHash(null);
      setFormatTouched(false);
      setQr(null);
      try {
        window.localStorage.removeItem(publishedHashKey(projectId));
      } catch {
        // ignore
      }
      showToast({ message: '已移除本机记录。原链接仍可访问，请在原账号中停止发布。', variant: 'info' });
    });

  const handleForget = () =>
    run('save', async () => {
      await cfClearCredentials();
      setStatus(await cfStatus(projectId));
      showToast({ message: '已从钥匙串删除 Cloudflare 令牌。已发布的链接仍可使用。', variant: 'info' });
    });

  const copy = (url: string, label: string) =>
    void navigator.clipboard
      .writeText(url)
      .then(() => showToast({ message: `已复制${label}订阅链接`, variant: 'info' }))
      .catch(() => showToast({ message: '复制失败', variant: 'error' }));

  const toggleQr = async (url: string) => {
    if (qr) {
      setQr(null);
      return;
    }
    setQr(await QRCode.toDataURL(url, { width: 176, margin: 1 }));
  };

  const urlRow = (label: string, url: string, withQr: boolean) => (
    <div className="space-y-1">
      <div className="text-xs text-[var(--text-muted)]">{label}</div>
      <div className="flex items-center gap-1.5">
        <code className="min-w-0 flex-1 truncate rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs">
          {url}
        </code>
        {withQr && (
          <button type="button" onClick={() => void toggleQr(url)} className={BTN_QUIET} title="二维码">
            <QrCode className="h-3 w-3" />
          </button>
        )}
        <button type="button" onClick={() => copy(url, label)} className={BTN_QUIET} title="复制链接">
          <Copy className="h-3 w-3" />
        </button>
      </div>
    </div>
  );

  return (
    <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold">
          <Cloud className="h-3.5 w-3.5 text-[var(--accent)]" />
          Cloudflare 发布设置
        </span>
        {status?.configured && status.accountHint && (
          <span className="text-xs text-[var(--text-muted)]">账号 …{status.accountHint}</span>
        )}
      </div>

      {busy === 'status' ? (
        <div className="flex items-center gap-1.5 text-xs text-[var(--text-muted)]">
          <Loader2 className="h-3 w-3 animate-spin" />
          读取中…
        </div>
      ) : !status?.configured || formOpen ? (
        formOpen ? (
          <div className="space-y-2">
            <input
              value={accountId}
              onChange={(e) => setAccountId(e.target.value)}
              placeholder="账号 ID（Account ID，32 位）"
              className={INPUT}
              spellCheck={false}
              autoComplete="off"
            />
            <input
              value={apiToken}
              onChange={(e) => setApiToken(e.target.value)}
              placeholder="API 令牌"
              type="password"
              className={INPUT}
              spellCheck={false}
              autoComplete="off"
            />
            <p className="text-xs leading-relaxed text-[var(--text-muted)]">
              在 Cloudflare「我的个人资料 → API 令牌」创建自定义令牌，只给两项权限：帐户 · Workers 脚本 · 编辑，帐户 ·
              Workers KV 存储 · 编辑。令牌只存在本机的系统钥匙串里，不写进项目文件。
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy !== null || !accountId.trim() || !apiToken.trim()}
                onClick={() => void handleSave()}
                className={BTN_PRIMARY}
              >
                {busy === 'save' && <Loader2 className="h-3 w-3 animate-spin" />}
                检查并保存
              </button>
              <button
                type="button"
                onClick={() => {
                  setFormOpen(false);
                  setApiToken('');
                }}
                className={BTN_QUIET}
              >
                取消
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-xs leading-relaxed text-[var(--text-muted)]">
              使用自己的 Cloudflare 账号发布。配置变更后请手动发布更新。
            </p>
            <button type="button" onClick={() => setFormOpen(true)} className={BTN_QUIET}>
              设置 Cloudflare
            </button>
          </div>
        )
      ) : (
        <div className="space-y-2.5">
          {published ? (
            <>
              {published.shadowrocketUrl && urlRow('Shadowrocket', published.shadowrocketUrl, true)}
              {qr && (
                <div className="flex justify-center rounded-lg bg-white p-2.5">
                  <img src={qr} alt="Shadowrocket 订阅链接二维码" className="h-40 w-40" />
                </div>
              )}
              {published.mihomoUrl && urlRow('Mihomo', published.mihomoUrl, false)}
              <div className="text-xs text-[var(--text-muted)]">
                上次发布：{published.publishedAt ? formatAppDate(published.publishedAt, { time: true }) : '—'}
                {stale && <span className="ml-1.5 text-[var(--warning)]">有修改尚未发布</span>}
              </div>
            </>
          ) : (
            <p className="text-xs leading-relaxed text-[var(--text-muted)]">
              发布会在你的账号里创建或更新 Worker「rocket-studio-subs」与同名 KV 存储。
            </p>
          )}

          {!mismatch && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="text-[var(--text-muted)]">发布格式：</span>
              <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                <input
                  type="checkbox"
                  checked={includeSr}
                  disabled={!hasSr || busy !== null}
                  onChange={(e) => {
                    setIncludeSr(e.target.checked);
                    setFormatTouched(true);
                  }}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                <span>Shadowrocket (.conf)</span>
                {shadowrocketContainsSubUrls && (
                  <span className="rounded bg-[var(--warning)]/15 px-1 text-xs text-[var(--warning)]">
                    可能含敏感信息
                  </span>
                )}
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                <input
                  type="checkbox"
                  checked={includeMh}
                  disabled={!hasMh || busy !== null}
                  onChange={(e) => {
                    setIncludeMh(e.target.checked);
                    setFormatTouched(true);
                  }}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                <span>Mihomo (.yaml)</span>
                {mihomoContainsSubUrls && (
                  <span className="rounded bg-[var(--warning)]/15 px-1 text-xs text-[var(--warning)]">
                    可能含敏感信息
                  </span>
                )}
              </label>
            </div>
          )}

          {mismatch && (
            <div className="space-y-1.5 rounded-lg border border-[var(--warning)]/40 bg-[var(--warning)]/10 p-2 text-xs leading-relaxed">
              <p>
                当前账号（…{status?.accountHint}）与发布链接的账号（…{status?.publishedAccountHint}）不同
                。要更新或停止发布，请点「更换账号或令牌」切回原账号。
              </p>
              <p className="text-[var(--text-muted)]">
                移除本机记录不会停止发布。删除原账号中的 Worker「rocket-studio-subs」会影响该账号下所有项目的订阅链接。
              </p>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => (confirm === 'forgetLink' ? void handleForgetLink() : setConfirm('forgetLink'))}
                className={BTN_QUIET}
              >
                {busy === 'forgetLink' && <Loader2 className="h-3 w-3 animate-spin" />}
                {confirm === 'forgetLink' ? '确认移除，原链接仍可用' : '仅移除本机记录'}
              </button>
            </div>
          )}

          <p className="text-xs leading-relaxed text-[var(--text-muted)]">
            {selectedContainsSubUrls
              ? '配置可能包含订阅链接或节点凭据，请勿公开分享。'
              : '请妥善保管发布链接。'}请用客户端添加链接。若链接泄露，请换新链接。
          </p>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy !== null || mismatch || nothingSelected}
              onClick={() => void handlePublish(false)}
              className={BTN_PRIMARY}
            >
              {busy === 'publish' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
              {published ? '发布更新' : '发布'}
            </button>
            {published && (
              <>
                <button
                  type="button"
                  disabled={busy !== null || mismatch || nothingSelected}
                  onClick={() => (confirm === 'rotate' ? void handlePublish(true) : setConfirm('rotate'))}
                  className={BTN_QUIET}
                >
                  {busy === 'rotate' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                  {confirm === 'rotate' ? '确认更换，旧链接将失效' : '换新链接'}
                </button>
                <button
                  type="button"
                  disabled={busy !== null || mismatch}
                  onClick={() => (confirm === 'unpublish' ? void handleUnpublish() : setConfirm('unpublish'))}
                  className={BTN_DANGER}
                >
                  {busy === 'unpublish' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
                  {confirm === 'unpublish' ? '确认停止发布' : '停止发布'}
                </button>
              </>
            )}
          </div>

          <div className="flex gap-3 text-xs text-[var(--text-muted)]">
            <button type="button" onClick={() => setFormOpen(true)} className="hover:text-[var(--text-primary)]">
              更换账号或令牌
            </button>
            <button
              type="button"
              onClick={() => (confirm === 'forget' ? void handleForget() : setConfirm('forget'))}
              className="hover:text-[var(--danger)]"
            >
              {confirm === 'forget' ? '确认删除令牌' : '从钥匙串删除令牌'}
            </button>
          </div>
        </div>
      )}

      {error && <div className="text-xs leading-relaxed text-[var(--danger)]">{error}</div>}
    </div>
  );
};
