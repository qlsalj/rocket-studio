import { formatAppDate } from '@/lib/display';
import { useEffect, useState } from 'react';
import { previewRules, searchPublicRulesets, type SearchResult } from '@shared/analysis/publicRules';
import type { CompileTarget } from '@shared/model/types';
import { fetchPublicText } from '@/lib/publicRules';

interface SearchProps {
  query: string;
  target: CompileTarget;
  onChoose: (url: string) => void;
  onBack: () => void;
}

/** Mounted only by an explicit search action. Ignore stale responses after closing or changing the query. */
export function PublicRules({ query, target, onChoose, onBack }: SearchProps) {
  const [data, setData] = useState<SearchResult | null>(null);
  useEffect(() => {
    let current = true;
    setData(null);
    searchPublicRulesets(query, target, fetchPublicText).then(result => {
      if (current) setData(result);
    }).catch(() => {
      if (current) setData({ results: [], warnings: ['联网查找失败，请稍后重试。'] });
    });
    return () => { current = false; };
  }, [query, target]);
  return <section aria-label="联网查找结果" className="px-4 py-2 text-xs">
    <div className="mb-3 flex justify-between gap-2 text-[var(--text-muted)]">
      <span>公开规则集 · 选择后需确认创建分流才会写入</span>
      <button type="button" onClick={onBack} className="text-[var(--accent)]">返回本地</button>
    </div>
    {!data && <p role="status">正在查询 GitHub 公开规则集…</p>}
    {data?.warnings.map(w => <p role="status" className="mb-2 text-[var(--warning)]" key={w}>{w}</p>)}
    {data && !data.results.length && !data.warnings.length && <p>未找到匹配项，可缩短关键词或粘贴规则集链接。</p>}
    {data?.results.map(item => (
      <article key={item.url} className="space-y-1.5 border-t border-[var(--border-subtle)] py-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <strong className="text-sm">{item.name}</strong>
            <div className="text-[var(--text-muted)]">{item.repo} · {item.updatedAt ? formatAppDate(item.updatedAt, { year: true }) + ' 更新' : '更新时间未知'}</div>
          </div>
          <button type="button" onClick={() => onChoose(item.url)}
            className="shrink-0 rounded-md bg-[var(--accent-soft)] px-2.5 py-1.5 text-[var(--accent)]">选用此规则集</button>
        </div>
        <div className="select-text break-all font-mono text-[11px] text-[var(--text-muted)]">{item.url}</div>
        {item.matchedRule && (
          <p className="break-all text-[var(--accent)]">
            内容命中 <code>{item.matchedRule}</code> · 选用后会导入整个规则集
          </p>
        )}
        <RuleLines lines={item.preview} />
      </article>
    ))}
  </section>;
}

function RuleLines({ lines }: { lines: string[] }) {
  return <pre className="max-h-40 select-text overflow-auto rounded-md bg-[var(--bg-subtle)] p-2 font-mono text-[11px] leading-5">{lines.join('\n')}</pre>;
}

/** URL comes from the built-in catalog only. No rule set is registered or persisted on preview. */
export function CatalogPreview({ url }: { url: string }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  return <>
    <button type="button" className="mr-3 shrink-0 text-[11px] text-[var(--accent)]" disabled={busy}
      onClick={async () => {
        if (lines) { setLines(null); return; }
        setBusy(true);
        try { setLines(previewRules(await fetchPublicText(url, 4 * 1024 * 1024), 50)); }
        catch { setLines([]); }
        finally { setBusy(false); }
      }}>
      {busy ? '读取中…' : lines ? '收起' : '预览规则'}
    </button>
    {lines && <div className="w-full px-4 pb-2">
      {lines.length ? <>
        <div className="mb-1 text-[11px] text-[var(--text-muted)]">上游规则预览 · 最多显示前 50 条</div>
        <RuleLines lines={lines} />
      </> : <span role="status" className="text-xs text-[var(--warning)]">未能读取规则，请检查网络或文件格式。</span>}
    </div>}
  </>;
}
