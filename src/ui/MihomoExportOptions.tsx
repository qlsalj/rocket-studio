import { useEffect, useRef, useState } from 'react';
import type { CompileMihomoResult } from '@shared/compile/mihomo';
import type { Project, Subscription } from '@shared/model/types';
import { isInfoNodeName } from '@shared/shadowrocket-spec';
import { parseMihomoPayload } from '@shared/subscription/mihomoPayload';
import { fetchText } from '@/lib/tauri';

type Nodes = ReturnType<typeof parseMihomoPayload>;
type Entry = { sub: Subscription; url: string } & (
  { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; nodes: Nodes }
);
const maxBytes = 20 * 1024 * 1024;
const button = 'rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-1 hover:bg-[var(--bg-subtle)] disabled:opacity-50';

// A local file has no trusted relationship to the selected subscription.
// Compare original provider names (including punctuation) and preserve order.
export function prepareBackup(sub: Subscription, text: string, fromFile = false): Nodes {
  const nodes = parseMihomoPayload(text);
  const known = sub.cache?.nodes.filter(n => !isInfoNodeName(n.name)) ?? [];
  if (!known.length) return nodes;
  const index = new Map(nodes.map(n => [n.name, n]));
  const ordered = known.map(n => index.get(n.rawName ?? n.name));
  if (ordered.length !== nodes.length || ordered.some(n => !n) || new Set(ordered).size !== ordered.length) {
    throw new Error('节点名单与项目不一致。请核对订阅，名单有变化时先更新项目里的订阅。');
  }
  if (fromFile && ordered.some((node, i) => {
    const expected = known[i];
    return (expected.server && String(node?.server).toLowerCase() !== expected.server.toLowerCase()) ||
      (expected.port && node?.port !== expected.port);
  })) throw new Error('这份文件里有同名节点的地址或端口与项目不符，请核对订阅来源。');
  return ordered as Nodes;
}

export function backupFetchFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (/HTTP 403\b/.test(message)) {
    return '服务商拒绝了请求（403）。请核对订阅链接和访问权限，限时订阅请在开放时再试。';
  }
  return '未能读取订阅，请检查链接、网络或文件后重试。';
}

// Only the local save action may consume these credentials. Closing the modal,
// switching source or changing export method discards pending and ready data.
export function useMihomoBackups(
  enabled: boolean, project: Project, secrets: Record<string, string>,
) {
  const [entries, setEntries] = useState<Map<string, Entry>>(new Map());
  const requests = useRef(new Map<string, symbol>());
  useEffect(() => {
    setEntries(new Map());
    const pending = requests.current;
    return () => pending.clear();
  }, [enabled, project.id]);
  const remove = (id: string) => {
    requests.current.delete(id);
    setEntries(old => { const next = new Map(old); next.delete(id); return next; });
  };
  const load = async (sub: Subscription, file?: File) => {
    if (!enabled || requests.current.has(sub.id)) return;
    const token = Symbol();
    requests.current.set(sub.id, token);
    const update = (entry: Entry) => {
      if (requests.current.get(sub.id) === token) setEntries(old => new Map(old).set(sub.id, entry));
    };
    const url = secrets[sub.urlSecretRef]?.trim() ?? '';
    const source = { sub, url };
    update({ ...source, status: 'loading' });
    try {
      if (file && file.size > maxBytes) {
        update({ ...source, status: 'error', message: '订阅文件超过 20 MB，请选择单个订阅的节点文件。' });
        return;
      }
      const text = file ? await file.text() : (await fetchText({
        url, userAgent: sub.userAgent?.trim() || 'clash.meta', maxBytes, timeoutMs: 20_000,
      })).text;
      if (requests.current.get(sub.id) !== token) return;
      try {
        update({ ...source, status: 'ready', nodes: prepareBackup(sub, text, !!file) });
      } catch (error) {
        update({ ...source, status: 'error', message: error instanceof Error ? error.message : '无法识别节点。' });
      }
    } catch (error) {
      update({ ...source, status: 'error', message: backupFetchFailure(error) });
    } finally {
      if (requests.current.get(sub.id) === token) requests.current.delete(sub.id);
    }
  };
  const payloads = new Map<string, Nodes>();
  let stale = false;
  if (enabled) for (const [id, entry] of entries) {
    if (!project.subscriptions.includes(entry.sub) || entry.url !== secrets[entry.sub.urlSecretRef]?.trim()) {
      stale = true;
    } else if (entry.status === 'ready') payloads.set(id, entry.nodes);
  }
  return { entries, load, remove, payloads, stale, blocked: enabled && entries.size !== payloads.size };
}

export function MihomoBackupOptions({ subscriptions, backups, saving }: {
  subscriptions: Subscription[]; backups: ReturnType<typeof useMihomoBackups>; saving: boolean;
}) {
  if (!subscriptions.length) return null;
  return (
    <details className="rounded-xl border border-[var(--border-subtle)] p-3 text-xs leading-relaxed">
      <summary className="cursor-pointer text-sm font-medium">
        备用节点 · {backups.entries.size ? `已选 ${backups.entries.size} 个订阅` : '限时订阅或遇到 403 时使用'}
      </summary>
      <p className="mt-2 text-[var(--text-muted)]">
        首次下载失败时，Mihomo 可先用文件里的节点。订阅恢复后仍会更新。请在订阅开放时点「获取一次」，或选择已下载的节点文件。
      </p>
      <p className="my-2 text-[var(--warning)]">
        备用节点和连接密码会写入本地文件，请勿分享。切换格式、方式或关闭窗口会清空选择。
      </p>
      {backups.stale && <p role="alert">订阅已变更，请关闭导出窗口后重试。</p>}
      {subscriptions.map(sub => {
        const item = backups.entries.get(sub.id);
        const busy = saving || item?.status === 'loading';
        return <div key={sub.id} className="border-t border-[var(--border-subtle)] py-2 last:pb-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 break-all">{sub.name}</span>
            {item?.status === 'ready' ? <span className="text-[var(--success)]">{item.nodes.length} 个备用节点</span> : <>
              <button className={button} type="button" disabled={busy} onClick={() => void backups.load(sub)}>
                {item?.status === 'loading' ? '读取中…' : '获取一次'}
              </button>
              <label className={button + ' cursor-pointer focus-within:ring-2'}>
                选本地文件
                <input type="file" className="sr-only" disabled={busy} onChange={event => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file) void backups.load(sub, file);
                }} />
              </label>
            </>}
            {item && <button type="button" className={button} disabled={saving} onClick={() => backups.remove(sub.id)}>
              {item.status === 'ready' ? '移除' : '取消'}
            </button>}
          </div>
          {item?.status === 'error' && <p role="alert" className="mt-1 text-[var(--danger)]">{item.message}</p>}
        </div>;
      })}
    </details>
  );
}

export function MihomoRuleOptions({ snapshots, keepRemote, onChange }: {
  snapshots: CompileMihomoResult['ruleSnapshots']; keepRemote: boolean; onChange: (value: boolean) => void;
}) {
  if (!snapshots.length) return null;
  const count = snapshots.reduce((n, item) => n + item.omitted, 0);
  return (
    <div className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] p-3 text-xs leading-relaxed">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={!keepRemote} onChange={e => onChange(!e.target.checked)}
          className="accent-[var(--accent)]" />
        将 {snapshots.length} 个规则集的兼容规则写入配置
      </label>
      <p className="text-[var(--text-muted)]">
        {keepRemote ? `保留远程更新，Mihomo 会忽略 ${count} 条不支持的规则。` :
          `已跳过 ${count} 条不支持的规则。只有下列名单需要重新导出才能更新。`}
      </p>
      <div className="break-words text-[var(--text-muted)]">
        {snapshots.map(item => `${item.name}（${item.omitted} 条）`).join('、')}
      </div>
    </div>
  );
}
